import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createRegistry,
  Harness,
  watchEvents,
  type AgentEvent,
  type ConversationId,
  type EntryRecord,
  type MessageChange,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createGatewayModels, CHAT_MODEL } from "./gateway";
import { dropReaderClaims, guardQuotes } from "./quotes";
import { loadCorpusMap } from "./corpus-map";
import { RenderedDoc, setCorpusMap, Tafseer } from "./tools";

const PORT = Number(process.env.AGENT_SERVER_PORT ?? 3101);
const DB_FILE = process.env.AGENT_SQLITE ?? "./agent.sqlite";

// Main

async function main() {
  setCorpusMap(await loadCorpusMap());
  const registry = createRegistry();
  registry.install(Tafseer);

  const harness = await Harness.open(
    await openNodeSqliteStorage(DB_FILE),
    { models: createGatewayModels(), registry },
    BACKGROUND_CONTEXT,
  );
  harness.resume();
  console.log(`harness open over ${DB_FILE} (model: gateway/${CHAT_MODEL})`);

  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200).end("ok");
      return;
    }
    if (req.method === "POST" && req.url === "/ask") {
      handleAsk(harness, req, res).catch((err) => {
        console.error(err);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(PORT, () => console.log(`agent server on :${PORT}`));
}

async function handleAsk(
  harness: Harness,
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
) {
  const body = (await readBody(req)) as { conversationId?: string; query?: string };
  const query = (body.query ?? "").trim();
  if (!query) {
    res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "query required" }));
    return;
  }

  const ctx = BACKGROUND_CONTEXT;
  const conversation =
    (body.conversationId ? await findConversation(harness, body.conversationId, ctx) : undefined) ??
    (await harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "gateway", modelId: CHAT_MODEL } } },
      ctx,
    ));

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send("session", { conversationId: conversation.id });

  const stream = await watchEvents(harness, conversation.id, ctx);
  res.on("close", () => void stream.stop());

  const text = new TextRelay(send);
  const rendered = { value: false };
  let runEnded = false;
  stream.start(async (events) => {
    for (const event of events) {
      if (process.env.AGENT_DEBUG_EVENTS) appendFileSync(process.env.AGENT_DEBUG_EVENTS, JSON.stringify(event) + "\n");
      if (event.type === "run_end") runEnded = true;
      await mapEvent(event, harness, conversation.id, send, text, rendered, ctx);
    }
  });
  const submission = await conversation.submit({ type: "input", content: query }, ctx);

  // The settle commit carries the final events; wait for the run to end so the
  // last batch reaches the client before the stream closes.
  const settled = await submission.wait(ctx);
  if (settled.status === "unanswered") {
    send("error", { message: settled.reason ?? "The agent could not answer." });
  }
  for (let waited = 0; !runEnded && waited < 3000; waited += 50) await sleep(50);
  // Streamed deltas are best effort (the watch can drop a coalesced change);
  // the final text comes from the committed messages and replaces them.
  const answer = rendered.value ? text.finalText() : dropReaderClaims(text.finalText());
  send("final", { text: await guardQuotes(answer) });
  send("done", {});
  res.end();
}

// Helpers

/** Client ids are strings; durable conversation ids are branded numbers. */
async function findConversation(harness: Harness, id: string, ctx: Context) {
  const numeric = Number(id);
  if (!Number.isInteger(numeric)) return undefined;
  return harness.conversation(numeric as ConversationId, ctx);
}

async function mapEvent(
  event: AgentEvent,
  harness: Harness,
  conversationId: ConversationId,
  send: (event: string, data: unknown) => void,
  text: TextRelay,
  rendered: { value: boolean },
  ctx: Context,
): Promise<void> {
  switch (event.type) {
    case "message_start":
      text.startMessage();
      return;
    case "message_update":
      for (const change of event.changes) text.apply(change);
      return;
    case "message_end":
      text.endMessage(event.entry);
      return;
    case "snapshot":
      text.snapshot(event);
      return;
    case "tool_execution_start":
      send("tool", { name: event.toolName, args: event.args });
      return;
    case "tool_execution_end":
      if (event.toolName === "render_results") {
        const state = await harness.documentState(RenderedDoc, conversationId, ctx);
        const doc = state?.value?.doc ?? null;
        if (doc) {
          rendered.value = true;
          send("doc", { doc, refine: false });
        }
      }
      return;
    case "task_failed":
      send("error", { message: event.message });
      return;
  }
}

/**
 * Relays assistant text to the client exactly once. The watch may coalesce a
 * batch, so text arrives as deltas, inside a block start, or only in the
 * finished block/message. The relay keeps the authoritative text of each
 * content block, rebuilds the message text after every change, and sends only
 * the part not sent yet. Separate assistant messages get a paragraph break.
 */
const NARRATION_MAX = 300;

class TextRelay {
  private blocks = new Map<number, string>();
  private sent = "";
  private anyText = false;
  private finished: string[] = [];

  constructor(private send: (event: string, data: unknown) => void) {}

  startMessage() {
    this.blocks.clear();
    this.sent = "";
  }

  apply(change: MessageChange) {
    if (change.type === "text_delta") {
      this.blocks.set(change.contentIndex, (this.blocks.get(change.contentIndex) ?? "") + change.delta);
    }
    if ((change.type === "text_start" || change.type === "block") && change.block.type === "text") {
      this.blocks.set(change.contentIndex, change.block.text);
    }
    if (change.type === "message") this.setAll(change.message.content);
    this.sync();
  }

  endMessage(entry: EntryRecord) {
    const message = (entry as { model?: { role: string; content: unknown }[] }).model?.[0];
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      this.setAll(message.content);
      this.sync();
      const text = this.joined();
      // Short text in a message that also calls tools is narration ("Let me look…"), not answer.
      const callsTools = message.content.some((b) => (b as { type?: string }).type === "toolCall");
      if (text && !(callsTools && text.length < NARRATION_MAX)) this.finished.push(text);
    }
    this.startMessage();
  }

  /**
   * The turn's complete answer, from committed messages only. A short closing
   * message about the reader after a full answer repeats that answer's own
   * closing, so it is left out.
   */
  finalText(): string {
    const last = this.finished[this.finished.length - 1] ?? "";
    const closingOnly = this.finished.length > 1 && last.length < 400 && /\breader\b|القارئ/i.test(last);
    return (closingOnly ? this.finished.slice(0, -1) : this.finished).join("\n\n");
  }

  /** An overflow snapshot carries the in-flight message in full. */
  snapshot(event: Extract<AgentEvent, { type: "snapshot" }>) {
    const content = event.generation?.message?.content;
    if (!content) return;
    this.setAll(content);
    this.sync();
  }

  private setAll(content: readonly unknown[]) {
    content.forEach((block, i) => {
      const b = block as { type?: string; text?: string };
      if (b.type === "text" && typeof b.text === "string") this.blocks.set(i, b.text);
    });
  }

  private joined(): string {
    return [...this.blocks.entries()].sort(([a], [b]) => a - b).map(([, t]) => t).join("");
  }

  private sync() {
    const full = this.joined();
    if (full.length <= this.sent.length || !full.startsWith(this.sent)) return;
    if (!this.sent && this.anyText) this.send("delta", { text: "\n\n" });
    this.send("delta", { text: full.slice(this.sent.length) });
    this.sent = full;
    this.anyText = true;
  }
}

function readBody(req: import("node:http").IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});