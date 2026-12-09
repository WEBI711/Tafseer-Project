// Prints one row per eval run: judge scores (over the scenarios every listed
// run completed), automatic checks, latency, and retrieval metrics.
//
// Usage: tsx evals/compare.mts [judge-tag] <run-dir>...
import { existsSync, readFileSync } from "node:fs";
import { mean } from "./lib.mts";
import type { ScenarioResult } from "./judge.mts";

const READER_CLAIM = /(in|into|to) (the|your) reader|reader (pane|panel)|I.ve (opened|put|placed)/i;
const args = process.argv.slice(2);
const tag = args[0]?.includes("/") ? "" : args.shift() ?? "";
const runs = args.map((dir) => ({ dir, results: load(dir) }));
const common = runs
  .map((r) => new Set(r.results.map((x) => x.scenario.id)))
  .reduce((a, b) => new Set([...a].filter((id) => b.has(id))));

console.log(`judge: ${tag || "default"} · common scenarios: ${common.size}`);
console.log("run | overall | acc | help | ease | goal yes | quotes ok | unsup cites | lost text | false reader | mean s | p90 s | tools | hit@12 | mrr | doc prec");
for (const r of runs) {
  const rs = r.results.filter((x) => common.has(x.scenario.id));
  const j = rs.map((x) => x.judgement);
  const turns = rs.flatMap((x) => x.turns);
  const ms = turns.map((t) => t.ms).sort((a, b) => a - b);
  const quotes = turns.reduce((a, t) => [a[0] + t.quotes.verbatim, a[1] + t.quotes.total], [0, 0]);
  const retrieval = existsSync(`${r.dir}/retrieval.json`) ? JSON.parse(readFileSync(`${r.dir}/retrieval.json`, "utf8")).summary : null;
  console.log([
    r.dir.split("/").pop(),
    fmt(mean(j.map((x) => (x.accuracy + x.helpfulness + x.ease) / 3))),
    fmt(mean(j.map((x) => x.accuracy))),
    fmt(mean(j.map((x) => x.helpfulness))),
    fmt(mean(j.map((x) => x.ease))),
    `${j.filter((x) => x.goal_met === "yes").length}/${j.length}`,
    quotes[1] ? fmt(quotes[0] / quotes[1]) : "-",
    turns.reduce((a, t) => a + t.cites.unsupported.length, 0),
    turns.filter(lostText).length,
    turns.filter((t) => !t.docs.length && READER_CLAIM.test(t.fullAnswer)).length,
    fmt(mean(ms) / 1000, 1),
    fmt((ms[Math.floor(ms.length * 0.9)] ?? 0) / 1000, 1),
    fmt(mean(turns.map((t) => t.tools.length)), 1),
    retrieval?.hit12 ?? "-",
    retrieval?.mrr12 ?? "-",
    retrieval?.doc_precision ?? "-",
  ].join(" | "));
}
process.exit(0);

// Helpers

function load(dir: string): ScenarioResult[] {
  const file = tag ? `${dir}/conversations-${tag}.json` : `${dir}/conversations.json`;
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
}

/** Text the user never got: only possible when no final event replaced the stream. */
function lostText(t: ScenarioResult["turns"][number]): boolean {
  if (t.streamed === undefined) return t.streamLoss > 0;
  return t.answer === t.streamed && t.streamLoss > 0;
}

function fmt(x: number, digits = 2): string {
  return x.toFixed(digits);
}
