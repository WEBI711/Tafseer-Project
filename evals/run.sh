#!/usr/bin/env bash
# Runs one full eval round: starts a fresh agent server, then the retrieval
# and conversation evals. Results go to evals/runs/<name>/.
#
# Usage: evals/run.sh <name>
# Needs app/.env.local (LLM key) and EVAL_DATABASE_URL (a copy of the corpus DB).
set -euo pipefail
cd "$(dirname "$0")/.."

NAME="${1:?usage: evals/run.sh <name>}"
RUN_DIR="evals/runs/$NAME"
PORT="${EVAL_PORT:-3199}"
TSX="agent-server/node_modules/.bin/tsx"
mkdir -p "$RUN_DIR"

set -a
source app/.env.local
set +a
# EVAL_CHAT_MODEL tries another agent model without editing .env.local.
export TAFSEER_CHAT_MODEL="${EVAL_CHAT_MODEL:-$TAFSEER_CHAT_MODEL}"
export DATABASE_URL="${EVAL_DATABASE_URL:?set EVAL_DATABASE_URL}"

# The key is shared with production: never let an eval spend the last credits.
MIN_CREDITS="${EVAL_MIN_CREDITS:-2.5}"
credits() {
  curl -s https://openrouter.ai/api/v1/credits -H "Authorization: Bearer $TAFSEER_LLM_KEY" \
    | jq -r '.data.total_credits - .data.total_usage'
}
BEFORE=$(credits)
if (( $(echo "$BEFORE < $MIN_CREDITS" | bc -l) )); then
  echo "stop: only \$$BEFORE credits left (minimum \$$MIN_CREDITS)"
  exit 1
fi
export EVAL_AGENT_URL="http://127.0.0.1:$PORT"
export EVAL_AGENT_SQLITE="$PWD/$RUN_DIR/agent.sqlite"
rm -f "$EVAL_AGENT_SQLITE"*

AGENT_SERVER_PORT="$PORT" AGENT_SQLITE="$EVAL_AGENT_SQLITE" "$TSX" agent-server/src/index.ts > "$RUN_DIR/agent-server.log" 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null || true' EXIT
for _ in $(seq 1 30); do
  curl -sf "$EVAL_AGENT_URL/health" > /dev/null && break
  sleep 1
done

"$TSX" evals/retrieval.mts "$RUN_DIR" > "$RUN_DIR/retrieval.log" 2>&1
"$TSX" evals/conversations.mts "$RUN_DIR" > "$RUN_DIR/conversations.log" 2>&1
AFTER=$(credits)
echo "{\"credits_before\": $BEFORE, \"credits_after\": $AFTER, \"cost\": $(echo "$BEFORE - $AFTER" | bc -l)}" > "$RUN_DIR/cost.json"
echo "done: $RUN_DIR (cost \$$(echo "$BEFORE - $AFTER" | bc -l))"
