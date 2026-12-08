# payeecheck
Payee verification layer for stablecoin payments on Stellar

## Stack

Node.js 24 and TypeScript, compiled with `tsc`. The directory lives in a single SQLite file through the built-in `node:sqlite`, and tests use `node:test`. Runtime dependencies are `@stellar/stellar-sdk` and `pino` for logging (see [docs/logging.md](docs/logging.md)).

## Documentation

- [Setup guide](docs/setup.md): from clone to a running server
- [Architecture](docs/architecture.md): components, HTTP surface, deployment, key decisions
- [Database](docs/database.md): schema, relationships, event lifecycle, invariants
- [Flows](docs/flows.md): sequence diagrams for crawl, re-check, check, batch, registration, widget, deploy
- [Logging](docs/logging.md): logging standard
- [Engineering standard](docs/engineering-standard.md): how we write code here
- [Demo script](docs/demo-script.md) and [final report draft](docs/final-report.md): Chapter demo and SOW evidence

## Development

Requires Node.js 24 or later.

Install and build:

```sh
npm ci && npm run build
```

Test:

```sh
npm test
```

Crawl the domains in `seed-domains.txt` (or the ones given as arguments) against mainnet Horizon and store them in the SQLite file at `PAYEECHECK_DB` (default `./payeecheck.db`). `--dry-run` prints the entries as JSON instead of writing them:

```sh
node dist/crawl.js [--dry-run] [domain ...]
```

Export the verified entries with their proof:

```sh
node dist/export.js > evidence/directory.json
```

## API

Run the HTTP server (REST API, lookup page at `/`, static files at `/static/*`). It listens on `HOST:PORT` (default `127.0.0.1:8080`) and reads `PAYEECHECK_DB`, `HORIZON_URL`, `NETWORK_PASSPHRASE`, `PAYEECHECK_DOMAIN` and `SEP10_SIGNING_SECRET` (without it, `/v1/register/*` returns 503):

```sh
npm start
curl 'http://127.0.0.1:8080/v1/check?recipient=G...'
curl -X POST -H 'content-type: text/csv' --data-binary @evidence/payout-3rows.csv http://127.0.0.1:8080/v1/check/batch
```

Every endpoint, with curl examples and the reason codes, is documented at `/docs` ([public/docs.html](public/docs.html)). The OpenAPI spec is at `/openapi.json`.
