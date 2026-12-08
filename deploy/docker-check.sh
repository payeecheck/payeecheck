#!/usr/bin/env bash
# Runs provision.sh and deploy.sh on Ubuntu 24.04 with systemd as PID 1 in Docker, the way the
# runbook does on the VPS, then checks Caddy, the service, the timers, recheck and backup.
# Deploys the working tree as it is on disk, uncommitted changes included.
# Usage: deploy/docker-check.sh     KEEP=1 keeps the container for `docker exec -it NAME bash`.
set -euo pipefail

repo=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
name=payeecheck-deploy-check
image=payeecheck-deploy-check:ubuntu-24.04
tmp=$(mktemp -d)
fail=0

cleanup() {
  rm -rf "$tmp"
  if [[ ${KEEP:-} == 1 ]]; then echo "kept: docker exec -it $name bash"; else docker rm -f "$name" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

run() { docker exec -i "$name" bash -euo pipefail -c "$1"; }
check() { # check DESCRIPTION SCRIPT: runs SCRIPT in the container, prints PASS/FAIL
  local out
  if out=$(run "$2" 2>&1); then echo "PASS  $1"; else
    echo "FAIL  $1"; printf '%s\n' "$out" | tail -n 30 | sed 's/^/      /'; fail=1
  fi
}
step() { check "$@"; [[ $fail == 0 ]] || exit 1; } # setup: the steps after it depend on it

# The docker base image ships policy-rc.d (exit 101), which stops packages from starting their
# services. A VPS has none, so remove it: Caddy then starts on install, as it will there.
docker build -q -t "$image" - >/dev/null <<'EOF'
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y systemd systemd-sysv \
 && rm -rf /var/lib/apt/lists/* /usr/sbin/policy-rc.d
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
EOF

# The working tree as one commit, pushed to a throwaway bare repo that stands in for GitHub.
# A temporary index leaves the real index, HEAD and refs untouched.
export GIT_INDEX_FILE=$tmp/index
git -C "$repo" read-tree HEAD
git -C "$repo" add -A
snapshot=$(git -C "$repo" commit-tree -p HEAD -m 'docker-check snapshot' "$(git -C "$repo" write-tree)")
unset GIT_INDEX_FILE
git init -q --bare -b main "$tmp/payeecheck.git"
git -C "$repo" push -q "$tmp/payeecheck.git" "$snapshot:refs/heads/main"

# Container only: behind a TLS-inspecting proxy (its CA in NODE_EXTRA_CA_CERTS on the host), the
# container's traffic is inspected too, so apt, curl and node must trust that CA. `docker exec`
# gets the variable from `docker run -e`; systemd units get it from the manager environment.
ca=/usr/local/share/ca-certificates/host-proxy.crt
docker rm -f "$name" >/dev/null 2>&1 || true
docker run -d --name "$name" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
  --tmpfs /run --tmpfs /run/lock -e "NODE_EXTRA_CA_CERTS=${NODE_EXTRA_CA_CERTS:+$ca}" "$image" >/dev/null
run 'systemctl is-system-running --wait >/dev/null || true'
if [[ -n ${NODE_EXTRA_CA_CERTS:-} ]]; then
  run "mkdir -p ${ca%/*} && systemctl set-environment NODE_EXTRA_CA_CERTS=$ca"
  docker cp -q "$NODE_EXTRA_CA_CERTS" "$name:$ca"
fi
docker cp -q "$tmp/payeecheck.git" "$name:/srv/payeecheck.git"

# Container only: Ubuntu server images ship git and ca-certificates; the docker base image does
# not. The bare repo stands in for GitHub and keeps the host UID from docker cp; git refuses to
# fetch from a repo another user owns unless it is marked safe.
step 'git clone to /opt/payeecheck' '
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ca-certificates git >/dev/null
  update-ca-certificates >/dev/null
  git config --system safe.directory /srv/payeecheck.git
  git clone -q /srv/payeecheck.git /opt/payeecheck'
step 'provision.sh' '/opt/payeecheck/deploy/provision.sh'
step 'write /etc/payeecheck/env (PAYEECHECK_DOMAIN=:80)' '
  sed "s/^PAYEECHECK_DOMAIN=.*/PAYEECHECK_DOMAIN=:80/" /opt/payeecheck/deploy/env.example > /etc/payeecheck/env'
step 'deploy.sh (no signing secret yet), reports the deployed commit' '
  /opt/payeecheck/deploy/deploy.sh 2>&1 | tee /tmp/deploy.log
  grep -q "^deploy ok: [0-9a-f]\{7,\} healthy" /tmp/deploy.log'
# The SDK is only on disk after the first deploy, so the testnet key is generated now and the
# second deploy picks it up. The key lives in the container only.
step 'deploy.sh again with a testnet SEP10_SIGNING_SECRET' '
  cd /opt/payeecheck
  secret=$(runuser -u payeecheck -- node --input-type=module \
    -e "import { Keypair } from \"@stellar/stellar-sdk\"; console.log(Keypair.random().secret())")
  sed -i "s/^SEP10_SIGNING_SECRET=.*/SEP10_SIGNING_SECRET=$secret/" /etc/payeecheck/env
  /opt/payeecheck/deploy/deploy.sh
  journalctl -u payeecheck -o cat | grep "\"event\":\"server.started\"" | tail -n1 | grep -q "\"registration_enabled\":true"'

check 'GET /healthz through Caddy is 200' 'curl -fsS http://127.0.0.1/healthz'
check 'GET /v1/check?recipient=GABC warns invalid' '
  curl -fsS "http://127.0.0.1/v1/check?recipient=GABC" | grep -q "\"status\":\"warning\".*\"reasons\":\[{\"code\":\"invalid\"}\]"'
check 'GET /docs through Caddy is 200' 'curl -fsS -o /dev/null http://127.0.0.1/docs'
check 'list-timers shows recheck and backup' '
  t=$(systemctl list-timers --all "payeecheck-*")
  grep -q payeecheck-recheck.timer <<<"$t" && grep -q payeecheck-backup.timer <<<"$t"'
check 'crawl circle.com into the server DB' '
  cd /opt/payeecheck
  runuser -u payeecheck -- env PAYEECHECK_DB=/var/lib/payeecheck/payeecheck.db node dist/crawl.js circle.com 2>&1 \
    | grep "\"event\":\"crawl.completed\"" | grep -qv "\"listed\":0"'
check 'payeecheck-recheck logs recheck.completed' '
  systemctl start payeecheck-recheck
  journalctl -u payeecheck-recheck -o cat | grep "\"event\":\"recheck.completed\"" >/dev/null'
check 'payeecheck-backup writes a readable snapshot' '
  systemctl start payeecheck-backup
  sqlite3 "/var/lib/payeecheck/backups/payeecheck-$(date +%F).db" "SELECT count(*) FROM payees" | grep -qv "^0$"'
check 'systemd-analyze verify deploy/ units' '
  out=$(systemd-analyze verify /opt/payeecheck/deploy/*.service /opt/payeecheck/deploy/*.timer 2>&1)
  echo "$out"; [[ -z $out ]]'
check 'caddy validate installed Caddyfile' '
  caddy validate --config /etc/caddy/Caddyfile --envfile /etc/payeecheck/caddy.env'

[[ $fail == 0 ]] && echo "ALL PASS" || { echo "SOME FAILED"; exit 1; }
