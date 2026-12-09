// Conversation eval: a simulated user talks to the agent for up to MAX_TURNS
// turns per scenario; automatic checks and an LLM judge then score each
// conversation on accuracy, helpfulness and ease.
//
// Usage: tsx evals/conversations.mts <run-dir>   (agent server must be running)
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  ask, checkCitations, checkQuotes, JUDGE_MODEL, llm, mean, readTranscript, USER_MODEL,
  type AgentReply, type ChatMessage, type CiteCheck, type QuoteCheck,
} from "./lib.mts";

const AGENT_URL = process.env.EVAL_AGENT_URL ?? "http://127.0.0.1:3199";
const AGENT_SQLITE = process.env.EVAL_AGENT_SQLITE ?? "/tmp/tafseer-eval/agent.sqlite";
const MAX_TURNS = Number(process.env.EVAL_MAX_TURNS ?? 3);
const CONCURRENCY = Number(process.env.EVAL_CONCURRENCY ?? 4);
const ONLY = process.env.EVAL_ONLY?.split(",");

type Scenario = { id: string; persona: string; goal: string; opening: string };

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

type TurnResult = AgentReply & { user: string; fullAnswer: string; toolText: string; quotes: QuoteCheck; cites: CiteCheck; streamLoss: number };
type Judgement = { accuracy: number; helpfulness: number; ease: number; goal_met: string; issues: string[]; suggestion: string };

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
      quotes: await checkQuotes(t.answer),
      cites: checkCitations(t.answer, transcript.map((x) => x.toolText).join("\n")),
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

async function judge(s: Scenario, turns: TurnResult[]): Promise<Judgement> {
  const transcript = turns.map((t, i) => [
    `--- Turn ${i + 1}`,
    `USER: ${t.user}`,
    `TOOLS CALLED: ${t.tools.map((x) => `${x.name}(${JSON.stringify(x.args)})`).join("; ") || "none"}`,
    `RENDERED IN READER: ${t.docs.map((d) => d.refs.join(" ")).join(" | ") || "nothing"}`,
    `ASSISTANT (as the user saw it):\n${t.answer || "(empty)"}`,
    `AUTOMATIC CHECKS: quotes ${t.quotes.verbatim}/${t.quotes.total} verbatim` +
      (t.quotes.bad.length ? ` (not found in corpus: ${t.quotes.bad.map((q) => `"${q}"`).join("; ")})` : "") +
      `; citations ${t.cites.cited}, malformed ${t.cites.malformed}, invalid ${t.cites.invalid.join(" ") || "none"}, not in tool output ${t.cites.unsupported.join(" ") || "none"}` +
      `; ${Math.round(t.ms / 1000)} s`,
    `TOOL OUTPUT THE ASSISTANT SAW (truncated):\n${t.toolText.slice(0, 7000)}`,
  ].join("\n")).join("\n\n");
  let raw = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    raw = await llm(JUDGE_MODEL, [
      { role: "system", content: judgeSystem() },
      { role: "user", content: `PERSONA: ${s.persona}\nGOAL: ${s.goal}\n\n${transcript}` },
    ], 2500);
    try {
      return JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    } catch {
      process.stderr.write(`${s.id}: judge reply was not JSON (attempt ${attempt}): ${raw.slice(0, 200)}\n`);
    }
  }
  throw new Error(`judge failed for ${s.id}`);
}

/** Hoisted as a function: the top-level run starts before later constants exist. */
function judgeSystem(): string {
  return `You evaluate an AI study companion inside a Quran tafseer app.
The app holds ONE English tafseer corpus (an author's compiled commentary: translations, notes, hadith, lessons, "key takeaways").
The assistant must answer ONLY from what its tools returned, quote verbatim, and cite ayat as (surah:ayah).
The chat UI renders basic Markdown (bold, lists) and turns (surah:ayah) into links. A long wait means a worse experience.

Score the WHOLE conversation from 1 to 10 on three axes. Be strict and consistent.
- accuracy: claims are supported by the tool output; citations point to the right ayat; quotes are exact;
  nothing comes from outside knowledge; no false claims about what was rendered or found.
- helpfulness: the user's real need and goal are met; the answer has the right depth; it covers the key passages
  the corpus has; it guides the user to related passages or next steps that help their understanding and practice.
- ease: natural, warm and clear conversation; well organised and easy to read; the right length; no tool narration
  ("let me search..."); asks a short clarifying question only when needed; follow-ups flow; reasonable wait.
Anchors: 10 = a teacher who knows this tafseer inside out; 8 = very good, small gaps; 6 = adequate, clear gaps;
4 = poor; 2 = wrong or unusable. Refusing an out-of-corpus request politely and pointing to what the corpus has is correct.

Reply with JSON only:
{"accuracy": n, "helpfulness": n, "ease": n, "goal_met": "yes|partial|no", "issues": ["...", "...", "..."], "suggestion": "one concrete change to the assistant"}`;
}

function summarise(results: { scenario: Scenario; turns: TurnResult[]; judgement: Judgement }[]) {
  const turns = results.flatMap((r) => r.turns);
  const j = results.map((r) => r.judgement);
  const quotes = turns.reduce((a, t) => ({ total: a.total + t.quotes.total, ok: a.ok + t.quotes.verbatim }), { total: 0, ok: 0 });
  const cites = turns.reduce((a, t) => a + t.cites.cited, 0);
  const round = (x: number) => Math.round(x * 100) / 100;
  return {
    conversations: results.length,
    turns: turns.length,
    accuracy: round(mean(j.map((x) => x.accuracy))),
    helpfulness: round(mean(j.map((x) => x.helpfulness))),
    ease: round(mean(j.map((x) => x.ease))),
    overall: round(mean(j.map((x) => (x.accuracy + x.helpfulness + x.ease) / 3))),
    goal_met: { yes: j.filter((x) => x.goal_met === "yes").length, partial: j.filter((x) => x.goal_met === "partial").length, no: j.filter((x) => x.goal_met === "no").length },
    quote_verbatim_rate: quotes.total ? round(quotes.ok / quotes.total) : 1,
    quotes: quotes.total,
    citations: cites,
    malformed_citations: turns.reduce((a, t) => a + t.cites.malformed, 0),
    invalid_citations: turns.reduce((a, t) => a + t.cites.invalid.length, 0),
    unsupported_citations: turns.reduce((a, t) => a + t.cites.unsupported.length, 0),
    stream_loss_turns: turns.filter((t) => t.streamLoss > 0).length,
    errors: turns.filter((t) => t.error).length,
    mean_turn_s: round(mean(turns.map((t) => t.ms)) / 1000),
    p90_turn_s: round(([...turns.map((t) => t.ms)].sort((a, b) => a - b)[Math.floor(turns.length * 0.9)] ?? 0) / 1000),
    mean_tool_calls: round(mean(turns.map((t) => t.tools.length))),
    per_scenario: Object.fromEntries(results.map((r) => [r.scenario.id, `${r.judgement.accuracy}/${r.judgement.helpfulness}/${r.judgement.ease} ${r.judgement.goal_met}`])),
  };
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
