# AI search evals

Measures the chat agent and retrieval against a copy of the corpus database.

| file | what it does |
| --- | --- |
| `golden.json` | 30 retrieval queries with the ayat each should find |
| `scenarios.json` | 20 user personas, each with a goal and an opening message |
| `retrieval.mts` | hit@12, MRR and response-document precision for `retrieve()` / `search()` |
| `conversations.mts` | a simulated user talks to the agent (up to 3 turns); automatic checks; LLM judge |
| `judge.mts` | the judge prompt (accuracy, helpfulness, ease, 1-10) and the run summary |
| `rejudge.mts` | re-scores a saved run with another judge model, or repairs one judgement |
| `compare.mts` | one table row per run, over the scenarios all listed runs completed |
| `run.sh` | one round: starts a fresh agent server, runs both evals, records the credit cost |

## Run a round

```bash
# a copy of the corpus DB, never the production one
export EVAL_DATABASE_URL=postgresql://tafseer:tafseer@localhost:5433/tafseer_v2
evals/run.sh r09-my-change                      # ~15-20 min, ~$0.9
EVAL_CHAT_MODEL=anthropic/claude-haiku-5.5 evals/run.sh r09-haiku   # try another agent model
agent-server/node_modules/.bin/tsx evals/compare.mts evals/runs/r05-overview evals/runs/r09-my-change
```

The LLM key comes from `app/.env.local`. It is shared with production, so `run.sh` refuses to start
when fewer than `EVAL_MIN_CREDITS` (default $2.50) are left on the account.

Models: judge `anthropic/claude-sonnet-5.5` (`EVAL_JUDGE_MODEL`), simulated user
`anthropic/claude-haiku-5.5` (`EVAL_USER_MODEL`). Judge scores move by about ±0.2 between identical
runs, so read small differences as noise.

## What the checks mean

- **quotes ok** — share of quoted spans (20+ chars) in the shown answer that are verbatim corpus text.
- **unsup cites** — cited ayat that no tool returned in the conversation.
- **lost text** — turns where the user got less text than the agent wrote.
- **false reader** — turns where the agent (before the server guard) said it put ayat in the reader
  but rendered nothing.
