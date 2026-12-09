// Re-scores a saved run with a judge model, to check judge bias or to repair
// a failed judgement. EVAL_ONLY=id,id re-judges only those scenarios and
// writes them back into the run's own conversations.json.
//
// Usage: tsx evals/rejudge.mts <run-dir> [judge-model]
import { readFileSync, writeFileSync } from "node:fs";
import { JUDGE_MODEL } from "./lib.mts";
import { judge, summarise, type ScenarioResult } from "./judge.mts";

const [runDir, model = JUDGE_MODEL] = process.argv.slice(2);
if (!runDir) throw new Error("usage: rejudge.mts <run-dir> [judge-model]");
const only = process.env.EVAL_ONLY?.split(",");
const results: ScenarioResult[] = JSON.parse(readFileSync(`${runDir}/conversations.json`, "utf8"));
const rejudged = await Promise.all(results.map(async (r) =>
  only && !only.includes(r.scenario.id) ? r : { ...r, judgement: await judge(r.scenario, r.turns, model) }));
const tag = only ? "" : `-${model.replace(/[^a-z0-9.-]+/gi, "_")}`;
writeFileSync(`${runDir}/conversations${tag}.json`, JSON.stringify(rejudged, null, 2));
const summary = summarise(rejudged);
writeFileSync(`${runDir}/conversations-summary${tag}.json`, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(0);
