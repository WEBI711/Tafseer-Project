// Re-scores a saved run with another judge model, to check judge bias.
//
// Usage: tsx evals/rejudge.mts <run-dir> <judge-model>
import { readFileSync, writeFileSync } from "node:fs";
import { judge, summarise, type ScenarioResult } from "./judge.mts";

const [runDir, model] = process.argv.slice(2);
if (!runDir || !model) throw new Error("usage: rejudge.mts <run-dir> <judge-model>");
const results: ScenarioResult[] = JSON.parse(readFileSync(`${runDir}/conversations.json`, "utf8"));
const rejudged = await Promise.all(results.map(async (r) => ({ ...r, judgement: await judge(r.scenario, r.turns, model) })));
const tag = model.replace(/[^a-z0-9.-]+/gi, "_");
writeFileSync(`${runDir}/conversations-${tag}.json`, JSON.stringify(rejudged, null, 2));
const summary = summarise(rejudged);
writeFileSync(`${runDir}/conversations-summary-${tag}.json`, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(0);
