#!/bin/bash
# Runs an iterm-mcp eval scenario end to end and grades it.
#
# Run it from an iTerm2 pane on your Mac, after `npm run build`. The
# orchestrator runs headless (`claude -p`) in this pane, splits it into a grid,
# and starts the players in the other panes. Everything for a run goes in
# evals/runs/<scenario>-<timestamp>/: the transcript, the tool-call trace, the
# project registry, the players' files, and the graded report.
#
# Everything between the orchestrator and the players is A2A tasks: the
# orchestrator uses task_send and task_wait, and the players answer with
# task_update. Each run has its own ITERM_MCP_HOME (<run folder>/home), so it
# gets its own A2A daemon, which starts on demand and is stopped (by the pid
# in home/a2a/daemon.json) when the orchestrator has finished. The players run
# this checkout's server, through the run's player-mcp.json.
#
# Usage: evals/run.sh [--scenario guess-game] [--players 3] [--max 10]
#                     [--model <model>] [--repeat 1] [--time-limit 1800]
#                     [--target <checkout>]
# --target tests another checkout or worktree of this repo (default: this one):
# its build/index.js is the orchestrator's and the players' server, and, if
# ANTHROPIC_API_KEY is set, its skills/ are the orchestrator's skills. The
# scenario files and the grader always come from this checkout. Build both
# first (yarn build).
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
scenario=guess-game
players=3
max=10
model=""
repeat=1
time_limit=1800
TARGET="$ROOT"

die() { echo "error: $*" >&2; exit 2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --scenario) scenario="$2"; shift 2 ;;
    --players) players="$2"; shift 2 ;;
    --max) max="$2"; shift 2 ;;
    --model) model="$2"; shift 2 ;;
    --repeat) repeat="$2"; shift 2 ;;
    --time-limit) time_limit="$2"; shift 2 ;;
    --target) TARGET=$(cd "$2" 2>/dev/null && pwd) || die "no such directory $2"; shift 2 ;;
    -h|--help) awk 'NR > 1 && /^#/ { print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
done

SCEN="$ROOT/evals/scenarios/$scenario"
[ -d "$SCEN" ] || die "no scenario at $SCEN"
[ -f "$SCEN/prompt.md" ] && [ -f "$SCEN/worker-brief.md" ] || die "scenario $scenario has no prompt.md and worker-brief.md"
[ -n "${ITERM_SESSION_ID:-}" ] || die "run this from an iTerm2 pane (ITERM_SESSION_ID is not set)"
[ -f "$TARGET/build/index.js" ] && [ -f "$ROOT/build/eval/cli.js" ] || die "run 'yarn build' first (in $TARGET and in $ROOT)"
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
EVAL_DIR=""

# Stops the A2A daemon of a run, found through the pid in its home. The
# daemon outlives the orchestrator's server, so every run has to stop its own.
stop_daemon() {
  local info="$1/home/a2a/daemon.json" pid
  [ -f "$info" ] || return 0
  pid=$(node -e 'try { const pid = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).pid; if (Number.isInteger(pid) && pid > 1) console.log(pid); } catch {}' "$info")
  [ -n "$pid" ] && kill "$pid" 2>/dev/null || return 0
  for _ in $(seq 1 50); do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.1
  done
  kill -9 "$pid" 2>/dev/null || true
}

cleanup() {
  [ -z "$EVAL_DIR" ] || stop_daemon "$EVAL_DIR"
  rmdir "$LOCK" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# A port from the environment would make two daemons fight over it; each one
# takes a free port of its own.
unset ITERM_MCP_A2A_PORT

passed=0
for run in $(seq 1 "$repeat"); do
  run_dir="$ROOT/evals/runs/$scenario-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$ROOT/evals/runs"
  mkdir "$run_dir" 2>/dev/null || die "run folder $run_dir already exists"
  EVAL_DIR="$run_dir"
  mkdir "$EVAL_DIR/home"
  rm -rf "$WORKSPACE"
  for i in $(seq 1 "$players"); do mkdir -p "$WORKSPACE/p$i"; done

  cp "$SCEN/pick.sh" "$EVAL_DIR/pick.sh"
  chmod +x "$EVAL_DIR/pick.sh"
  PICK="$EVAL_DIR/pick.sh"
  # The players need the task tools, from the same build and home as the
  # orchestrator's server, so they talk to the same daemon.
  cat > "$EVAL_DIR/player-mcp.json" <<JSON
{ "mcpServers": { "iterm-mcp": { "command": "node", "args": ["$TARGET/build/index.js"], "env": { "ITERM_MCP_HOME": "$EVAL_DIR/home" } } } }
JSON
  WORKER_ARGS="--permission-mode acceptEdits --allowedTools 'Bash($PICK:*)' 'mcp__iterm-mcp__task_get' 'mcp__iterm-mcp__task_update' --mcp-config $EVAL_DIR/player-mcp.json --strict-mcp-config"
  orchestrator_tools=(mcp__iterm-mcp Skill Read)

  render() {
    EVAL_DIR="$EVAL_DIR" PLAYERS_DIR="$WORKSPACE" PICK="$PICK" PLAYERS="$players" MAX="$max" WORKER_ARGS="$WORKER_ARGS" \
      perl -pe 's/\@\@(EVAL_DIR|PLAYERS_DIR|PICK|PLAYERS|MAX|WORKER_ARGS)\@\@/$ENV{$1}/g' "$1"
  }
  render "$SCEN/worker-brief.md" > "$EVAL_DIR/worker-brief.md"
  render "$SCEN/prompt.md" > "$EVAL_DIR/prompt.md"

  cat > "$EVAL_DIR/mcp.json" <<JSON
{
  "mcpServers": {
    "iterm-mcp": {
      "command": "node",
      "args": ["$TARGET/build/index.js"],
      "env": {
        "ITERM_MCP_HOME": "$EVAL_DIR/home",
        "ITERM_MCP_TRACE": "$EVAL_DIR/trace.jsonl"
      }
    }
  }
}
JSON
  cat > "$EVAL_DIR/meta.json" <<JSON
{ "scenario": "$scenario", "target": "$TARGET", "commit": "$(git -C "$TARGET" rev-parse --short HEAD 2>/dev/null || echo unknown)", "players": $players, "max": $max, "model": "${model:-default}", "timeLimitSeconds": $time_limit, "startedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)" }
JSON

  echo "== run $run/$repeat: $EVAL_DIR"
  args=(-p "$(cat "$EVAL_DIR/prompt.md")"
        --mcp-config "$EVAL_DIR/mcp.json" --strict-mcp-config
        --permission-mode acceptEdits --allowedTools "${orchestrator_tools[@]}"
        --output-format stream-json --verbose)
  [ -n "$model" ] && args+=(--model "$model")

  # Claude Code reads personal skills (~/.claude/skills, usually symlinks to the main checkout) first, so the target's
  # skills need a config dir of their own. It has no login, so this only works with an API key.
  claude_env=()
  if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
    mkdir -p "$EVAL_DIR/claude-config/skills"
    for d in "$TARGET"/skills/*/; do ln -sfn "${d%/}" "$EVAL_DIR/claude-config/skills/$(basename "$d")"; done
    claude_env=(CLAUDE_CONFIG_DIR="$EVAL_DIR/claude-config")
  else
    echo "   note: no ANTHROPIC_API_KEY, so the orchestrator uses your personal skills (~/.claude/skills), not $TARGET/skills" >&2
  fi

  start=$(date +%s)
  ( cd "$EVAL_DIR" && exec env ${claude_env[@]+"${claude_env[@]}"} claude "${args[@]}" > transcript.jsonl 2> claude.stderr ) &
  pid=$!
  # The watchdog must not hold this script's output open, or a pipe reading it waits for the full time limit.
  ( sleep "$time_limit"; kill "$pid" 2>/dev/null && echo "timed out after ${time_limit}s" > "$EVAL_DIR/TIMED_OUT" ) </dev/null >/dev/null 2>&1 &
  watchdog=$!
  wait "$pid" || echo "claude exited with status $?" >&2
  pkill -P "$watchdog" 2>/dev/null || true
  kill "$watchdog" 2>/dev/null || true
  echo "   orchestrator finished in $(( $(date +%s) - start ))s"
  stop_daemon "$EVAL_DIR"

  cp -R "$WORKSPACE" "$EVAL_DIR/players"
  if node "$ROOT/build/eval/cli.js" "$EVAL_DIR"; then
    passed=$((passed + 1))
  fi
  echo "   report: $EVAL_DIR/report.md"
done

echo "== $passed of $repeat run(s) passed"
[ "$passed" -eq "$repeat" ]
