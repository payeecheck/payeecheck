#!/usr/bin/env bash
# Set a card's status on the shared board (github.com/xnoname79/payee-board) and push it.
# The board is a Donezo board shared through git (one cards/<uid>.json per card, newest updated_at wins),
# so Donezo imports these edits on its next board_sync.
# Usage: scripts/board.sh <CARD> <todo|in_progress|done|dropped>    e.g. scripts/board.sh D1a done
#        scripts/board.sh list
set -euo pipefail

BOARD_DIR="$(cd "$(dirname "$0")/.." && pwd)/.board"   # gitignored; inside the repo so commits use payee-dev
BOARD_REMOTE="git@github-payee:xnoname79/payee-board.git"

if [ -d "$BOARD_DIR/.git" ]; then
  git -C "$BOARD_DIR" pull -q --ff-only
else
  git clone -q "$BOARD_REMOTE" "$BOARD_DIR"
fi

if [ "${1:-}" = list ]; then
  for f in "$BOARD_DIR"/cards/*.json; do
    node -e 'const c=require(process.argv[1]); if(!c.deleted_at) console.log(c.status.padEnd(12), c.title)' "$f"
  done | sort -k2
  exit 0
fi

card="${1:?card key, e.g. D1a}"
status="${2:?status: todo, in_progress, done or dropped}"
case "$status" in todo|in_progress|done|dropped) ;; *) echo "bad status: $status" >&2; exit 2 ;; esac

file="$(grep -l "\"title\": \"\[$card\]" "$BOARD_DIR"/cards/*.json || true)"
[ -n "$file" ] && [ "$(printf '%s\n' "$file" | wc -l)" -eq 1 ] || { echo "no single card titled [$card]" >&2; exit 1; }

node -e '
  const fs = require("fs"); const [f, status] = process.argv.slice(1);
  const c = JSON.parse(fs.readFileSync(f, "utf8"));
  if (c.status === status) { console.error(`already ${status}`); process.exit(3); }
  // Same rules as Donezo (board.py update): the claim is cleared; an empty claim on an in_progress card
  // lets any director on the board take it over. updated_at in the Donezo format (microseconds): newest wins.
  c.status = status; c.claimed_by = ""; c.claimed_agent = "";
  c.updated_at = new Date().toISOString().replace("Z", "000Z");
  fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n");
' "$file" "$status" || { [ $? -eq 3 ] && exit 0; exit 1; }

git -C "$BOARD_DIR" add "$file"
git -C "$BOARD_DIR" commit -q -m "Board: [$card] $status"
git -C "$BOARD_DIR" push -q
echo "[$card] -> $status"
