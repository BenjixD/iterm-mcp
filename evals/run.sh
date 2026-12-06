#!/bin/bash
# Runs an iterm-mcp eval scenario end to end and grades it.
#
# Run it from an iTerm2 pane on your Mac, after `npm run build`. The
# orchestrator runs headless (`claude -p`) in this pane, splits it into a grid,
# and starts the players in the other panes. Everything for a run goes in
# evals/runs/<scenario>-<timestamp>/: the transcript, the tool-call trace, the
# project registry, the players' files, and the graded report.
#
# With --a2a the same scenario runs with A2A tasks instead of screen messages:
# the orchestrator's server gets ITERM_MCP_A2A=1 (the players inherit it), the
# orchestrator uses task_send and task_wait, and the players answer with
# task_update. Use evals/compare.sh to run both modes and compare them.
#
# Usage: evals/run.sh [--scenario guess-game] [--players 3] [--max 10]
#                     [--model <model>] [--repeat 1] [--time-limit 1800] [--a2a]
# Set EVAL_RUN_LIST to a file to have each run folder appended to it.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
scenario=guess-game
players=3
max=10
model=""
repeat=1
time_limit=1800
a2a=false

die() { echo "error: $*" >&2; exit 2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --scenario) scenario="$2"; shift 2 ;;
    --players) players="$2"; shift 2 ;;
    --max) max="$2"; shift 2 ;;
    --model) model="$2"; shift 2 ;;
    --repeat) repeat="$2"; shift 2 ;;
    --time-limit) time_limit="$2"; shift 2 ;;
    --a2a) a2a=true; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
done

SCEN="$ROOT/evals/scenarios/$scenario"
[ -d "$SCEN" ] || die "no scenario at $SCEN"
suffix=""
[ "$a2a" = true ] && suffix="-a2a"
[ -f "$SCEN/prompt$suffix.md" ] && [ -f "$SCEN/worker-brief$suffix.md" ] || die "scenario $scenario has no prompt$suffix.md and worker-brief$suffix.md"
[ -n "${ITERM_SESSION_ID:-}" ] || die "run this from an iTerm2 pane (ITERM_SESSION_ID is not set)"
[ -f "$ROOT/build/index.js" ] && [ -f "$ROOT/build/eval/cli.js" ] || die "run 'npm run build' first"
command -v claude >/dev/null || die "claude is not on PATH"
[ "$players" -ge 1 ] && [ "$players" -le 11 ] || die "--players must be 1 to 11 (12 panes per window, one is yours)"

# Players work in fixed folders inside the repo, so Claude Code's "trust this
# folder" prompt only appears on the first run (and not at all if you already
# trust the repo). They are reset before each run and copied into the run
# folder afterwards.
WORKSPACE="$ROOT/evals/workspace/$scenario"
LOCK="$ROOT/evals/workspace/.lock"
mkdir -p "$ROOT/evals/workspace"
if ! mkdir "$LOCK" 2>/dev/null; then
  die "another eval seems to be running (remove $LOCK if not)"
fi
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT

passed=0
for run in $(seq 1 "$repeat"); do
  EVAL_DIR="$ROOT/evals/runs/$scenario-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$EVAL_DIR/home"
  rm -rf "$WORKSPACE"
  for i in $(seq 1 "$players"); do mkdir -p "$WORKSPACE/p$i"; done

  cp "$SCEN/pick.sh" "$EVAL_DIR/pick.sh"
  chmod +x "$EVAL_DIR/pick.sh"
  PICK="$EVAL_DIR/pick.sh"
  WORKER_ARGS="--permission-mode acceptEdits --allowedTools 'Bash($PICK:*)'"
  a2a_env=""
  orchestrator_tools=(mcp__iterm-mcp Skill Read)
  if [ "$a2a" = true ]; then
    # Players need the task tools, from the same build as the orchestrator's server.
    cat > "$EVAL_DIR/player-mcp.json" <<JSON
{ "mcpServers": { "iterm-mcp": { "command": "node", "args": ["$ROOT/build/index.js"] } } }
JSON
    WORKER_ARGS="$WORKER_ARGS 'mcp__iterm-mcp__task_get' 'mcp__iterm-mcp__task_update' --mcp-config $EVAL_DIR/player-mcp.json --strict-mcp-config"
    a2a_env=',
        "ITERM_MCP_A2A": "1"'
    orchestrator_tools+=(mcp__iterm-mcp__task_send mcp__iterm-mcp__task_wait mcp__iterm-mcp__task_get mcp__iterm-mcp__task_list mcp__iterm-mcp__task_cancel)
  fi

  render() {
    EVAL_DIR="$EVAL_DIR" PLAYERS_DIR="$WORKSPACE" PICK="$PICK" PLAYERS="$players" MAX="$max" WORKER_ARGS="$WORKER_ARGS" \
      perl -pe 's/\@\@(EVAL_DIR|PLAYERS_DIR|PICK|PLAYERS|MAX|WORKER_ARGS)\@\@/$ENV{$1}/g' "$1"
  }
  render "$SCEN/worker-brief$suffix.md" > "$EVAL_DIR/worker-brief.md"
  render "$SCEN/prompt$suffix.md" > "$EVAL_DIR/prompt.md"

  cat > "$EVAL_DIR/mcp.json" <<JSON
{
  "mcpServers": {
    "iterm-mcp": {
      "command": "node",
      "args": ["$ROOT/build/index.js"],
      "env": {
        "ITERM_MCP_HOME": "$EVAL_DIR/home",
        "ITERM_MCP_TRACE": "$EVAL_DIR/trace.jsonl"$a2a_env
      }
    }
  }
}
JSON
  cat > "$EVAL_DIR/meta.json" <<JSON
{ "scenario": "$scenario", "players": $players, "max": $max, "model": "${model:-default}", "a2a": $a2a, "timeLimitSeconds": $time_limit, "startedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)" }
JSON

  echo "== run $run/$repeat ($([ "$a2a" = true ] && echo a2a || echo screen)): $EVAL_DIR"
  [ -z "${EVAL_RUN_LIST:-}" ] || echo "$EVAL_DIR" >> "$EVAL_RUN_LIST"
  args=(-p "$(cat "$EVAL_DIR/prompt.md")"
        --mcp-config "$EVAL_DIR/mcp.json" --strict-mcp-config
        --permission-mode acceptEdits --allowedTools "${orchestrator_tools[@]}"
        --output-format stream-json --verbose)
  [ -n "$model" ] && args+=(--model "$model")

  start=$(date +%s)
  ( cd "$EVAL_DIR" && exec claude "${args[@]}" > transcript.jsonl 2> claude.stderr ) &
  pid=$!
  # The watchdog must not hold this script's output open, or a pipe reading it waits for the full time limit.
  ( sleep "$time_limit"; kill "$pid" 2>/dev/null && echo "timed out after ${time_limit}s" > "$EVAL_DIR/TIMED_OUT" ) </dev/null >/dev/null 2>&1 &
  watchdog=$!
  wait "$pid" || echo "claude exited with status $?" >&2
  pkill -P "$watchdog" 2>/dev/null || true
  kill "$watchdog" 2>/dev/null || true
  echo "   orchestrator finished in $(( $(date +%s) - start ))s"

  cp -R "$WORKSPACE" "$EVAL_DIR/players"
  if node "$ROOT/build/eval/cli.js" "$EVAL_DIR"; then
    passed=$((passed + 1))
  fi
  echo "   report: $EVAL_DIR/report.md"
done

echo "== $passed of $repeat run(s) passed"
[ "$passed" -eq "$repeat" ]
