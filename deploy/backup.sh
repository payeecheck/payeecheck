#!/usr/bin/env bash
set -euo pipefail

: "${PAYEECHECK_DB:?PAYEECHECK_DB is not set}"
dir=${BACKUP_DIR:-/var/lib/payeecheck/backups}
keep=7

mkdir -p "$dir"
out="$dir/payeecheck-$(date +%F).db"
rm -f "$out.tmp"
sqlite3 "$PAYEECHECK_DB" "VACUUM INTO '$out.tmp'"
mv -f "$out.tmp" "$out"

printf '%s\n' "$dir"/payeecheck-*.db | sort -r | tail -n +$((keep + 1)) | while read -r old; do
  rm -f -- "$old"
done
echo "backup: $out"
