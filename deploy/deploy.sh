#!/usr/bin/env bash
# Pull, build, install configs, restart, health-check. Run as root on the server.
set -euo pipefail

APP_DIR=/opt/payeecheck
ETC_DIR=/etc/payeecheck

[[ $EUID -eq 0 ]] || { echo "run as root: sudo $0" >&2; exit 1; }
cd "$APP_DIR"

as_app() { runuser -u payeecheck -- "$@"; }
as_app git pull --ff-only
as_app npm ci
as_app npm run build

# Caddy only needs the domain and port, not the secrets.
grep -E '^(PAYEECHECK_DOMAIN|PORT)=' "$ETC_DIR/env" > "$ETC_DIR/caddy.env" || true
grep -q '^PAYEECHECK_DOMAIN=.' "$ETC_DIR/caddy.env" \
  || { echo "PAYEECHECK_DOMAIN is empty in $ETC_DIR/env" >&2; exit 1; }
port=$(sed -n 's/^PORT=//p' "$ETC_DIR/caddy.env" | tail -n1)
port=${port:-8080}

install -m 644 deploy/*.service deploy/*.timer /etc/systemd/system/
install -m 644 deploy/Caddyfile /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl reload-or-restart caddy
systemctl restart payeecheck

code=000
for _ in $(seq 1 20); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/healthz" || true)
  [[ $code == 200 ]] && { echo "deploy ok: $(as_app git rev-parse --short HEAD) healthy on :$port"; exit 0; }
  sleep 1
done
echo "healthz returned $code" >&2
journalctl -u payeecheck -n 30 --no-pager -o cat >&2
exit 1
