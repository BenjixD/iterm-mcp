#!/bin/bash
# Compares the screen and A2A modes of an eval scenario.
#
# Runs evals/run.sh N times in each mode (alternating, so slow drift in the
# model or the machine hits both the same), grades every run, and prints a
# markdown table with the pass rate and the median of each metric. The table
# is also written to evals/runs/compare-<timestamp>.md.
#
# Run it from an iTerm2 pane, after `npm run build`; like run.sh it takes over
# the pane while the orchestrator runs.
#
# Usage: evals/compare.sh [--repeat 3] [run.sh options]
#        evals/compare.sh --from <run folder>...
# Options other than --repeat and --from are passed to run.sh as they are
# (--players, --max, --model, --time-limit, --scenario), except --a2a, which
# compare.sh sets itself. --from compares run folders that already exist,
# without running anything.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
repeat=3
from=()
passthrough=()

die() { echo "error: $*" >&2; exit 2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --repeat) [ $# -ge 2 ] || die "--repeat needs a number"; repeat="$2"; shift 2 ;;
    --from)
      shift
      while [ $# -gt 0 ] && [ "${1#-}" = "$1" ]; do from+=("$1"); shift; done
      [ ${#from[@]} -gt 0 ] || die "--from needs at least one run folder" ;;
    --a2a) die "--a2a is set by compare.sh: it runs both modes" ;;
    -h|--help) awk 'NR > 1 && /^#/ { print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) passthrough+=("$1"); shift ;;
  esac
done

[[ "$repeat" =~ ^[1-9][0-9]*$ ]] || die "--repeat must be a positive number"
if [ ${#from[@]} -gt 0 ] && [ ${#passthrough[@]} -gt 0 ]; then
  die "--from compares existing runs and takes no run options (got ${passthrough[*]})"
fi
[ -f "$ROOT/build/eval/compare-cli.js" ] || die "run 'npm run build' first"

runs=()
if [ ${#from[@]} -gt 0 ]; then
  for dir in "${from[@]}"; do
    [ -d "$dir" ] || die "no run folder at $dir"
    runs+=("$dir")
  done
else
  list=$(mktemp)
  trap 'rm -f "$list"' EXIT
  for i in $(seq 1 "$repeat"); do
    for mode in screen a2a; do
      flags=("${passthrough[@]+"${passthrough[@]}"}" --repeat 1)
      [ "$mode" = a2a ] && flags+=(--a2a)
      echo "== compare: $mode run $i/$repeat"
      # A failed run is a result, not a reason to stop; but a mistake in the options is.
      status=0
      EVAL_RUN_LIST="$list" "$ROOT/evals/run.sh" "${flags[@]}" || status=$?
      [ "$status" -ne 2 ] || die "run.sh rejected its options"
    done
  done
  while IFS= read -r dir; do runs+=("$dir"); done < "$list"
  [ ${#runs[@]} -gt 0 ] || die "no runs were made"
fi

out="$ROOT/evals/runs/compare-$(date +%Y%m%d-%H%M%S).md"
mkdir -p "$ROOT/evals/runs"
node "$ROOT/build/eval/compare-cli.js" --out "$out" "${runs[@]}"
echo "table written to $out"
