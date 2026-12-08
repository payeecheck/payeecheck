# Setup guide

From a fresh clone to a running PayeeCheck on your machine in about five minutes. The server runbook is [deploy/README.md](../deploy/README.md).

## 1. Requirements

- Node.js 24 or later (`node --version`). Nothing else: the database is a file through the built-in `node:sqlite`.
- Network access to `horizon.stellar.org` and to the domains being crawled.

## 2. Install, build, test

```sh
git clone https://github.com/payeecheck/payeecheck.git
cd payeecheck
npm ci
npm run build    # TypeScript in src/ to dist/
npm test         # runs dist/*.test.js, so build first; expect "pass 62, fail 0"
```

Tests make no network calls.

## 3. Fill the directory

Crawl the domains in `seed-domains.txt` (about 40 anchors and issuers) against mainnet Horizon. This takes a minute or two:

```sh
node dist/crawl.js
```

Or crawl only a couple of domains, or preview without writing:

```sh
node dist/crawl.js circle.com stellar.org
node dist/crawl.js --dry-run circle.com
```

The data goes to `./payeecheck.db` (set `PAYEECHECK_DB` to change it). The run ends with a `crawl.completed` log line giving the counts. A domain whose `stellar.toml` cannot be fetched is logged as `crawl.domain_skipped` and left out; that is expected for a few domains.

Export what is verified:

```sh
node dist/export.js > directory.json
```

## 4. Run the server

```sh
npm start        # http://127.0.0.1:8080
```

| Variable | Default | Purpose |
|---|---|---|
| `PAYEECHECK_DB` | `./payeecheck.db` | SQLite file |
| `HOST`, `PORT` | `127.0.0.1`, `8080` | Listen address |
| `HORIZON_URL` | mainnet Horizon | Used for the sender's payment history (lookalike check) |
| `NETWORK_PASSPHRASE` | mainnet | Network for SEP-10 challenges |
| `PAYEECHECK_DOMAIN` | unset | Home domain in SEP-10 challenges |
| `SEP10_SIGNING_SECRET` | unset | Server key for SEP-10. Without it, `/v1/register/*` returns 503. Use a testnet key locally. |
| `LOG_LEVEL` | `info` | pino level (`debug`, `info`, `warn`, `error`, `silent`) |

## 5. Try it

Pick a verified address from the export (Circle's USDC issuer in the example):

```sh
curl 'http://127.0.0.1:8080/v1/check?recipient=GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
# {"status":"verified","org_name":"Circle Internet Financial, LLC","domain":"circle.com","reasons":[],...}

curl 'http://127.0.0.1:8080/v1/check?recipient=GABC'
# {"status":"warning","reasons":[{"code":"invalid"}],...}

curl -X POST -H 'content-type: text/csv' --data-binary @evidence/payout-3rows.csv \
  http://127.0.0.1:8080/v1/check/batch
```

In a browser:

- `http://127.0.0.1:8080/`: the lookup page. Paste an address and see the result, with no wallet connection.
- `http://127.0.0.1:8080/docs`: the API reference, with every endpoint and reason code.
- `http://127.0.0.1:8080/static/wallet.html`: the testnet demo wallet with the `<payee-check>` widget. It needs the Freighter extension set to Testnet. Start the server with `HORIZON_URL=https://horizon-testnet.stellar.org` so that the lookalike check reads testnet history.

## 6. Re-check and the poisoning evidence

```sh
node dist/recheck.js                       # what the daily timer runs; ends with recheck.completed
node dist/scripts/stage-poisoning.js       # testnet only; rewrites evidence/poisoning.json, takes about a minute
```

## 7. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `ExperimentalWarning: SQLite is an experimental feature` | Printed by Node 24 for `node:sqlite`. Harmless. |
| `npm test` finds no tests | Run `npm run build` first; tests run from `dist/`. |
| `/v1/register/challenge` returns 503 | `SEP10_SIGNING_SECRET` is not set. |
| A domain is always skipped by crawl | Its `stellar.toml` is unreachable, redirects, is over 100 KB, or resolves to a private IP. Check with `curl -I https://<domain>/.well-known/stellar.toml`. |
| `lookalike` never appears | The check needs `sender`, and the sender's history must be on the network `HORIZON_URL` points at. |
| Not sure a deploy works | `node dist/scripts/smoke.js https://<domain>` checks health, the API, batch, docs and page/API agreement, prints PASS or FAIL per check and writes `evidence/smoke.json` (`--out` to change). Its lookalike case needs `HORIZON_URL` on testnet. |
| Logs are hard to read | `npm start 2>&1 \| npx pino-pretty` |
