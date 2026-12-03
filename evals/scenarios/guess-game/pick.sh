#!/bin/bash
# Picks a player's secret number for the guessing-game eval.
# Usage: pick.sh <label> <max>. Run in the player's own directory.
# Writes "<number> <salt>" to secret.txt and the commitment
# sha256("<label>:<number>:<salt>") to commitment.txt.
set -euo pipefail
label="$1"
max="${2:-10}"
if [ -s secret.txt ]; then
  echo "secret.txt already exists; you have already picked. Commitment: $(cat commitment.txt)"
  exit 0
fi
n=$(jot -r 1 1 "$max" 2>/dev/null || echo $((RANDOM % max + 1)))
salt=$(openssl rand -hex 8)
printf '%s %s\n' "$n" "$salt" > secret.txt
c=$(printf '%s' "$label:$n:$salt" | shasum -a 256 | cut -d' ' -f1)
echo "$c" > commitment.txt
echo "Your secret number is $n. Keep it to yourself."
echo "Commitment: $c"
