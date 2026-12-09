// Shared eval helpers: LLM calls, the agent SSE client, transcript reads,
// and the automatic quote and citation checks.
import { DatabaseSync } from "node:sqlite";
import { query } from "../app/src/lib/db.ts";

export const LLM_BASE = process.env.TAFSEER_LLM_BASE ?? "https://openrouter.ai/api/v1";
export const JUDGE_MODEL = process.env.EVAL_JUDGE_MODEL ?? "anthropic/claude-sonnet-5.5";
export const USER_MODEL = process.env.EVAL_USER_MODEL ?? "anthropic/claude-haiku-5.5";

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export async function llm(model: string, messages: ChatMessage[], maxTokens = 1500): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${LLM_BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.TAFSEER_LLM_KEY}` },
      body: JSON.stringify({ model, messages, temperature: 0, max_tokens: maxTokens }),
    });
    const body = await res.json().catch(() => ({}));
    const text = body?.choices?.[0]?.message?.content;
    if (res.ok && typeof text === "string") return text;
    if (attempt >= 3) throw new Error(`llm ${model} failed: ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
}

export type AgentReply = {
  conversationId?: string;
  /** What the user ends with: the final text, or the streamed deltas when no final came. */
  answer: string;
  streamed: string;
  tools: { name: string; args: Record<string, unknown> }[];
  docs: { title: string; refs: string[] }[];
  error?: string;
  ms: number;
};

/** One turn against the agent server's /ask SSE endpoint. */
export async function ask(agentUrl: string, text: string, conversationId?: string): Promise<AgentReply> {
  const t0 = Date.now();
  const res = await fetch(`${agentUrl}/ask`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: text, conversationId }),
  });
  const body = await res.text();
  const reply: AgentReply = { answer: "", streamed: "", tools: [], docs: [], ms: 0 };
  for (const block of body.split("\n\n")) {
    const event = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    if (!event || !data) continue;
    const d = JSON.parse(data);
    if (event === "session") reply.conversationId = String(d.conversationId);
    if (event === "delta") reply.streamed += d.text;
    if (event === "final") reply.answer = d.text;
    if (event === "tool") reply.tools.push({ name: d.name, args: d.args ?? {} });
    if (event === "doc") reply.docs.push({ title: d.doc.query, refs: docRefs(d.doc) });
    if (event === "error") reply.error = d.message;
  }
  if (!reply.answer) reply.answer = reply.streamed;
  reply.ms = Date.now() - t0;
  return reply;
}

export type TranscriptTurn = { user: string; answer: string; toolText: string };

/** Turns of one conversation as the durable transcript stored them. */
export function readTranscript(sqlitePath: string, conversationId: string): TranscriptTurn[] {
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  const rows = db
    .prepare("SELECT record FROM entries WHERE conversation_id = ? ORDER BY id")
    .all(Number(conversationId)) as { record: string }[];
  db.close();
  const turns: TranscriptTurn[] = [];
  for (const row of rows) {
    for (const m of JSON.parse(row.record).model ?? []) {
      if (m.role === "user") turns.push({ user: String(m.content), answer: "", toolText: "" });
      const turn = turns.at(-1);
      if (!turn) continue;
      if (m.role === "assistant") {
        const text = (m.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("");
        if (text) turn.answer += (turn.answer ? "\n\n" : "") + text;
      }
      if (m.role === "toolResult") {
        for (const p of m.content ?? []) if (p.type === "text") turn.toolText += `\n[${m.toolName}]\n${p.text}\n`;
      }
    }
  }
  return turns;
}

let corpusText: string | null = null;

/** Normalised text of everything a quote may come from. */
async function corpus(): Promise<string> {
  if (corpusText) return corpusText;
  const rows = await query<{ t: string }>(
    `SELECT content AS t FROM commentary
     UNION ALL SELECT translation FROM ayah WHERE translation IS NOT NULL
     UNION ALL SELECT translation->>'text' FROM ayah_unit WHERE translation IS NOT NULL
     UNION ALL SELECT text FROM commentary_item
     UNION ALL SELECT arabic_lines::text FROM ayah_unit`,
  );
  corpusText = normalise(rows.map((r) => r.t).join("\n"));
  return corpusText;
}

export type QuoteCheck = { total: number; verbatim: number; bad: string[] };

export async function checkQuotes(answer: string): Promise<QuoteCheck> {
  const text = await corpus();
  const quotes = [...answer.matchAll(/(?:^|[\s(\[—–:*])["“]([^"“”\n]{20,600}?)["”](?=[\s.,;:!?)\]—–*]|$)/g)].map((m) => m[1]);
  const bad: string[] = [];
  for (const q of quotes) {
    const segments = q.split(/\.\.\.|…/).map((s) => normalise(s).replace(/^[\s,.;:—–-]+|[\s,.;:—–-]+$/g, "")).filter((s) => s.length >= 12);
    if (segments.some((s) => !text.includes(s))) bad.push(q.slice(0, 120));
  }
  return { total: quotes.length, verbatim: quotes.length - bad.length, bad };
}

export type CiteCheck = { cited: number; malformed: number; invalid: string[]; unsupported: string[] };

export function checkCitations(answer: string, toolText: string): CiteCheck {
  const malformed = [...answer.matchAll(/\(\s*[A-Za-z]\s*:\s*\d+\s*\)/g)].length;
  const refs = new Set<string>();
  for (const m of answer.matchAll(/(?<![\d.:])(\d{1,3})\s*:\s*(\d{1,3})(?![\d:])/g)) refs.add(`${Number(m[1])}:${Number(m[2])}`);
  const invalid: string[] = [];
  const unsupported: string[] = [];
  for (const ref of refs) {
    const [s, a] = ref.split(":").map(Number);
    if (s < 1 || s > 114 || a < 1 || a > AYAH_COUNTS[s - 1]) invalid.push(ref);
    else if (!mentions(toolText, s, a)) unsupported.push(ref);
  }
  return { cited: refs.size, malformed, invalid, unsupported };
}

export function docRefs(doc: { groups: { surah: number; ayat: { number: number }[] }[] }): string[] {
  return doc.groups.flatMap((g) => g.ayat.map((a) => `${g.surah}:${a.number}`));
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0;
}

// Helpers

function normalise(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[˹˺]/g, "")
    .replace(/[‘’`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/** Whether tool output mentions ayah s:a, as a ref, inside a range, or as an ayah number of that surah. */
function mentions(toolText: string, s: number, a: number): boolean {
  if (new RegExp(`(?<![\\d])${s}\\s*:\\s*${a}(?![\\d])`).test(toolText)) return true;
  for (const m of toolText.matchAll(new RegExp(`(?<![\\d])${s}\\s*:\\s*(\\d+)\\s*[-–]\\s*(\\d+)`, "g"))) {
    if (a >= Number(m[1]) && a <= Number(m[2])) return true;
  }
  return false;
}

const AYAH_COUNTS = [
  7, 286, 200, 176, 120, 165, 206, 75, 129, 109, 123, 111, 43, 52, 99, 128, 111, 110, 98, 135,
  112, 78, 118, 64, 77, 227, 93, 88, 69, 60, 34, 30, 73, 54, 45, 83, 182, 88, 75, 85,
  54, 53, 89, 59, 37, 35, 38, 29, 18, 45, 60, 49, 62, 55, 78, 96, 29, 22, 24, 13,
  14, 11, 11, 18, 12, 12, 30, 52, 52, 44, 28, 28, 20, 56, 40, 31, 50, 40, 46, 42,
  29, 19, 36, 25, 22, 17, 19, 26, 30, 20, 15, 21, 11, 8, 8, 19, 5, 8, 8, 11,
  11, 8, 3, 9, 5, 4, 7, 3, 6, 3, 5, 4, 5, 6,
];
