// Retrieval eval over evals/golden.json: rank of the first expected ayah in
// retrieve(), and precision of the search() response document.
//
// Usage: tsx evals/retrieval.mts <run-dir>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { retrieve, search } from "../app/src/lib/search.ts";
import { mean } from "./lib.mts";

type Case = { q: string; type: string; expect: string[] };

const runDir = process.argv[2] ?? "evals/runs/latest";
mkdirSync(runDir, { recursive: true });
const cases: Case[] = JSON.parse(readFileSync(new URL("./golden.json", import.meta.url), "utf8"));

const rows = [];
for (const c of cases) {
  const t0 = Date.now();
  const hits = await retrieve(c.q, {}, 30);
  const ms = Date.now() - t0;
  const doc = await search(c.q);
  const refs = hits.map((h) => (h.ayah_number === null ? `${h.surah_number}:-` : `${h.surah_number}:${h.ayah_number}`));
  const rank = refs.slice(0, 12).findIndex((r) => matches(r, c.expect)) + 1 || null;
  const docRefs = doc.groups.flatMap((g) => g.ayat.map((a) => `${g.surah}:${a.number}`));
  rows.push({
    q: c.q, type: c.type, ms, rank,
    docAyat: docRefs.length,
    docRelevant: docRefs.filter((r) => matches(r, c.expect)).length,
    shortInTop12: hits.slice(0, 12).filter((h) => h.content.length < 60).length,
    top5: refs.slice(0, 5),
  });
}

const scored = rows.filter((r) => r.type !== "out_of_corpus");
const outOfCorpus = rows.filter((r) => r.type === "out_of_corpus");
const summary = {
  hit12: `${scored.filter((r) => r.rank).length}/${scored.length}`,
  mrr12: Math.round(mean(scored.map((r) => (r.rank ? 1 / r.rank : 0))) * 1000) / 1000,
  doc_precision: Math.round(mean(scored.filter((r) => r.docAyat).map((r) => r.docRelevant / r.docAyat)) * 100) / 100,
  out_of_corpus_doc_ayat: outOfCorpus.map((r) => r.docAyat),
  short_in_top12: Math.round(mean(rows.map((r) => r.shortInTop12)) * 10) / 10,
  mean_ms: Math.round(mean(rows.map((r) => r.ms))),
  misses: scored.filter((r) => !r.rank).map((r) => r.q),
};
writeFileSync(`${runDir}/retrieval.json`, JSON.stringify({ summary, rows }, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(0);

// Helpers

function matches(ref: string, expect: string[]): boolean {
  const [s, a] = ref.split(":");
  return expect.some((e) => {
    const [es, range] = e.split(":");
    if (es !== s || a === "-") return false;
    const [from, to] = range.split("-").map(Number);
    return Number(a) >= from && Number(a) <= (to ?? from);
  });
}
