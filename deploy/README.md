# Deploy runbook

One Ubuntu 24.04 VPS: Caddy (TLS) → `node dist/server.js` on `127.0.0.1:$PORT`, SQLite in
`/var/lib/payeecheck`, daily re-check (02:00) and backup (03:00) as systemd timers.
Times are in the server's timezone.

Steps marked **[server]** need the VPS; **[domain]** also need DNS pointing at it. Neither
exists yet.

| Path | What |
|---|---|
| `/opt/payeecheck` | git clone, owned by `payeecheck` |
| `/etc/payeecheck/env` | config and secrets, `root:root 600` |
| `/etc/payeecheck/caddy.env` | `PAYEECHECK_DOMAIN` + `PORT` only, written by `deploy.sh` |
| `/var/lib/payeecheck/payeecheck.db` | database |
| `/var/lib/payeecheck/backups/` | newest 7 daily backups |

## 1. Provision **[server]**

```sh
sudo git clone <repo-url> /opt/payeecheck
sudo /opt/payeecheck/deploy/provision.sh
```

Installs Node 24 (NodeSource), Caddy, sqlite3; creates the `payeecheck` user and dirs;
installs the units; enables the timers. Safe to re-run. For a private repo, put a read-only
deploy key in `/var/lib/payeecheck/.ssh/` so `payeecheck` can `git pull`.

## 2. Set env **[server]**

```sh
sudo editor /etc/payeecheck/env   # see env.example
```

- `SEP10_SIGNING_SECRET`: set here only. Keep the file `chmod 600`.
- `PAYEECHECK_DOMAIN`: leave `:80` to smoke-test over plain HTTP on the server IP.
  **[domain]** Set the real hostname once its A/AAAA record points at the server, then
  redeploy. Caddy gets the certificate on its own (ports 80 and 443 must be open).

## 3. Deploy **[server]**

```sh
sudo /opt/payeecheck/deploy/deploy.sh
```

Runs `git pull --ff-only`, `npm ci`, `npm run build`, reinstalls the units and Caddyfile,
restarts the service, and fails unless `GET http://127.0.0.1:$PORT/healthz` returns 200
within 20s.

On the first deploy, fill the directory (about two minutes; the daily re-check keeps it current
after that):

```sh
sudo -u payeecheck env PAYEECHECK_DB=/var/lib/payeecheck/payeecheck.db node /opt/payeecheck/dist/crawl.js
```

**[domain]** Done when these return 200:

```sh
curl -fsS "https://$DOMAIN/" -o /dev/null
curl -fsS "https://$DOMAIN/v1/check?recipient=G..."
```

## 4. Logs

```sh
journalctl -u payeecheck -f -o cat | npx pino-pretty   # app (JSON lines)
journalctl -u caddy -o cat                             # access log (JSON)
```

## 5. Check the re-check ran

```sh
systemctl list-timers 'payeecheck-*'
journalctl -u payeecheck-recheck -o cat    # expect one "event":"recheck.completed" line per run
sudo systemctl start payeecheck-recheck    # run it now
```

## 6. Backups and restore

Backups are `VACUUM INTO` snapshots, `payeecheck-YYYY-MM-DD.db`. Take one now with
`sudo systemctl start payeecheck-backup`.

Restore:

```sh
sudo systemctl stop payeecheck payeecheck-recheck.timer
sudo -u payeecheck cp /var/lib/payeecheck/backups/payeecheck-YYYY-MM-DD.db /var/lib/payeecheck/payeecheck.db
sudo rm -f /var/lib/payeecheck/payeecheck.db-wal /var/lib/payeecheck/payeecheck.db-shm
sudo systemctl start payeecheck payeecheck-recheck.timer
```

Backups live on the same disk. Copy one off the box (`scp`) before risky changes.

## 7. Check the deploy locally

```sh
deploy/docker-check.sh    # KEEP=1 keeps the container: docker exec -it payeecheck-deploy-check bash
```

Needs Docker and outbound internet; takes a few minutes. Behind a TLS-inspecting proxy, set
`NODE_EXTRA_CA_CERTS` to the path of the proxy's CA certificate; the script trusts it inside
the container.

It boots Ubuntu 24.04 with systemd as PID 1, clones the working tree (uncommitted changes
included) to `/opt/payeecheck`, and runs steps 1–3 (provision, set env, deploy) with
`PAYEECHECK_DOMAIN=:80` and a throwaway testnet signing key. Then it checks that:

- `/healthz`, `/v1/check` and `/docs` return 200 through Caddy
- the re-check and backup timers are listed
- after `node dist/crawl.js circle.com` writes circle.com to the database, a re-check run logs
  `recheck.completed`
- a backup run writes a snapshot that `sqlite3` can read
- `systemd-analyze verify` and `caddy validate` are clean

It prints PASS or FAIL per check and exits non-zero on any failure.

It can't prove TLS or certificate issuance (it serves plain HTTP on `:80`), real DNS, open
ports on the VPS, or that the timers fire at 02:00 and 03:00 (it starts both jobs by hand).
