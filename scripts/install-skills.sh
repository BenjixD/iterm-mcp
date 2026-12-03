#!/usr/bin/env bash
# Symlinks this repo's Claude Code skills into your personal skills folder,
# so `git pull` keeps them up to date.
# Usage: scripts/install-skills.sh [target-dir]   (default: ~/.claude/skills)
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target="${1:-$HOME/.claude/skills}"
mkdir -p "$target"

for dir in "$repo_root"/skills/*/; do
  name="$(basename "$dir")"
  dest="$target/$name"
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    echo "skip $name: $dest exists and is not a symlink" >&2
    continue
  fi
  ln -sfn "${dir%/}" "$dest"
  echo "linked $name -> $dest"
done
