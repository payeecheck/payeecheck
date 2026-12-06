#!/usr/bin/env bash
# First-time server setup on Ubuntu 24.04. Idempotent. Run as root from a clone at /opt/payeecheck.
set -euo pipefail

APP_DIR=/opt/payeecheck
DATA_DIR=/var/lib/payeecheck
ETC_DIR=/etc/payeecheck

[[ $EUID -eq 0 ]] || { echo "run as root: sudo $0" >&2; exit 1; }
[[ -f $APP_DIR/package.json ]] || { echo "clone the repo to $APP_DIR first" >&2; exit 1; }

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl gnupg git sqlite3

node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if (( node_major < 24 )); then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
fi

if ! command -v caddy >/dev/null; then
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
    | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update
  apt-get install -y caddy
fi

id payeecheck >/dev/null 2>&1 \
  || useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin payeecheck

install -d -o payeecheck -g payeecheck -m 750 "$DATA_DIR" "$DATA_DIR/backups"
install -d -o root -g root -m 755 "$ETC_DIR"
[[ -f $ETC_DIR/env ]] || install -o root -g root -m 600 "$APP_DIR/deploy/env.example" "$ETC_DIR/env"
chown -R payeecheck:payeecheck "$APP_DIR"

install -d /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironmentFile=-%s/caddy.env\n' "$ETC_DIR" \
  > /etc/systemd/system/caddy.service.d/payeecheck.conf

install -m 644 "$APP_DIR"/deploy/*.service "$APP_DIR"/deploy/*.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable payeecheck.service
systemctl enable --now payeecheck-recheck.timer payeecheck-backup.timer

echo "Provisioned. Next: edit $ETC_DIR/env, then run: sudo $APP_DIR/deploy/deploy.sh"
