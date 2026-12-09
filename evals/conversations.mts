// Conversation eval: a simulated user talks to the agent for up to MAX_TURNS
// turns per scenario; automatic checks and an LLM judge then score each
// conversation on accuracy, helpfulness and ease.
//
// Usage: tsx evals/conversations.mts <run-dir>   (agent server must be running)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { ask, checkCitations, checkQuotes, llm, readTranscript, USER_MODEL, type ChatMessage } from "./lib.mts";
import { judge, summarise, type Scenario, type TurnResult } from "./judge.mts";

const AGENT_URL = process.env.EVAL_AGENT_URL ?? "http://127.0.0.1:3199";
const AGENT_SQLITE = process.env.EVAL_AGENT_SQLITE ?? "/tmp/tafseer-eval/agent.sqlite";
const MAX_TURNS = Number(process.env.EVAL_MAX_TURNS ?? 3);
const CONCURRENCY = Number(process.env.EVAL_CONCURRENCY ?? 4);
const ONLY = process.env.EVAL_ONLY?.split(",");

const runDir = process.argv[2] ?? `evals/runs/${new Date().toISOString().replace(/[:.]/g, "-")}`;
mkdirSync(runDir, { recursive: true });
const scenarios: Scenario[] = JSON.parse(readFileSync(new URL("./scenarios.json", import.meta.url), "utf8"))
  .filter((s: Scenario) => !ONLY || ONLY.includes(s.id));

const results = (await pool(scenarios, CONCURRENCY, runScenario)).filter(Boolean);
writeFileSync(`${runDir}/conversations.json`, JSON.stringify(results, null, 2));
const summary = summarise(results);
writeFileSync(`${runDir}/conversations-summary.json`, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(0);

// Helpers

async function runScenario(s: Scenario) {
  const turns: TurnResult[] = [];
  let conversationId: string | undefined;
  let user = s.opening;
  for (let i = 0; i < MAX_TURNS; i++) {
    const reply = await ask(AGENT_URL, user, conversationId);
    conversationId = reply.conversationId ?? conversationId;
    const transcript = conversationId ? readTranscript(AGENT_SQLITE, conversationId) : [];
    const t = transcript.at(-1) ?? { answer: reply.answer, toolText: "" };
    turns.push({
      ...reply, user,
      fullAnswer: t.answer, toolText: t.toolText,
      // Checks run on what the user saw; transcriptQuotes tracks the model before the server guards.
      quotes: await checkQuotes(reply.answer),
      transcriptQuotes: await checkQuotes(t.answer),
      cites: checkCitations(reply.answer, transcript.map((x) => x.toolText).join("\n")),
      streamLoss: Math.max(0, t.answer.replace(/\s/g, "").length - reply.answer.replace(/\s/g, "").length),
    });
    if (i === MAX_TURNS - 1) break;
    const next = (await llm(USER_MODEL, simulatorPrompt(s, turns), 1500)).trim();
    if (!next || next.includes("[DONE]")) break;
    user = next;
  }
  const judgement = await judge(s, turns);
  process.stderr.write(`${s.id}: acc=${judgement.accuracy} help=${judgement.helpfulness} ease=${judgement.ease} goal=${judgement.goal_met}\n`);
  return { scenario: s, turns, judgement };
}

function simulatorPrompt(s: Scenario, turns: TurnResult[]): ChatMessage[] {
  const history = turns.map((t) => `USER: ${t.user}\nASSISTANT: ${t.answer || "(no answer)"}`).join("\n\n");
  return [
    {
      role: "system",
      content:
        `You role-play a user of a Quran tafseer study app.\nPersona: ${s.persona}\nGoal: ${s.goal}\n\n` +
        "Write ONLY the next message this user would send. Keep it short and natural, in the persona's language and style. " +
        "Ask a follow-up that moves toward the goal: go deeper, ask about a part that was missing or unclear, or narrow the request. " +
        "If the goal is fully met, or the assistant clearly cannot help, reply exactly [DONE].",
    },
    { role: "user", content: history },
  ];
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]);
      } catch (err) {
        process.stderr.write(`scenario ${(items[i] as any).id} failed: ${err}\n`);
      }
    }
  }));
  return out;
}
