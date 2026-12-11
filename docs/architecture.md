# Architecture

PayeeCheck tells a sender whether a Stellar address belongs to the organisation they mean to pay. It keeps a directory that binds addresses to web domains, and answers checks against that directory and the sender's own payment history. It advises; it never holds funds or blocks a payment.

Related documents:

- [database.md](database.md): schema, relationships, event lifecycle, invariants
- [flows.md](flows.md): sequence diagrams for crawl, recheck, check, batch, registration, the widget, the poisoning script and deploy
- [logging.md](logging.md): logging standard
- [../deploy/README.md](../deploy/README.md): server runbook
- `/docs` on a running server: public API reference (`public/docs.html`, `public/openapi.json`); `/docs/api`: Swagger UI explorer over the same spec (`public/swagger.html`)

## System context

```mermaid
flowchart LR
  sender([Sender / wallet user])
  wallet[Wallet, anchor or<br/>payout company]
  org([Organisation<br/>publishing addresses])

  subgraph PayeeCheck
    api[HTTP server<br/>dist/server.js]
    jobs[CLI jobs<br/>crawl / recheck / export]
    db[(SQLite<br/>payeecheck.db)]
  end

  horizon[(Stellar Horizon<br/>mainnet / testnet)]
  web[(Organisation domain<br/>stellar.toml + DNS TXT)]

  sender -- lookup page / widget --> api
  wallet -- REST /v1/check, /v1/check/batch --> api
  org -- SEP-10 registration --> api
  api <--> db
  jobs <--> db
  api -- account + payment history --> horizon
  jobs -- home_domain --> horizon
  api -- domain proof --> web
  jobs -- stellar.toml --> web
```

## Components

One Node.js process serves HTTP. Short-lived CLI processes share the same modules and the same SQLite file. Each server and CLI module is one file in `src/`. The last four rows are evidence scripts (`src/scripts/`) and browser files in `public/`.

| Module | Role | Talks to |
|---|---|---|
| `verify.ts` | Two-way check for one domain: the domain's `stellar.toml` lists the address **and** the account's on-chain `home_domain` points back. | toml-fetch, Horizon |
| `toml-fetch.ts` | Fetches a domain's `stellar.toml` (no redirects, 10 s timeout, 100 KB cap) and holds the private-IP guard: the socket's own DNS lookup refuses private, loopback, link-local, unique-local, CGNAT and unspecified addresses, also when wrapped in IPv6 (IPv4-mapped or -compatible, NAT64, 6to4; Teredo refused outright). | domain (HTTPS), DNS |
| `store.ts` | Opens the DB, creates the schema, upserts crawl results and writes first-seen events (`seeded`, `added` or `replaced`). Holds every SQL statement in the app as small named functions, plus `inTransaction`. | SQLite |
| `crawl.ts` | CLI. Runs `verifyDomain` for each seed domain and stores the results (`seeded` on an empty DB, `added` or `replaced` afterwards). | verify, store |
| `recheck.ts` | CLI, daily. Re-verifies every stored domain and records `revoked`, `restored`, `added` and `replaced` events. Network failures skip; they never revoke. | verify, sep10, store |
| `export.ts`, `directory.ts` | Verified entries with their proof, as JSON. Shared by the CLI export and `GET /v1/directory`. | store |
| `sep10.ts` | SEP-10 challenge build/verify plus domain proof (`stellar.toml` ACCOUNTS or DNS TXT). Pure apart from the proof lookups. | toml-fetch, DNS |
| `lookalike.ts` | The lookalike rule: different address, same 4 characters after `G`, same last 4. | none |
| `poison.ts` | Reads the sender's payment history from Horizon, finds a known payee the recipient imitates, and links a tiny inbound payment if there is one. | Horizon |
| `check.ts` | The check engine. Returns `verified` or `warning` with reasons. | store, poison |
| `server.ts` | `node:http` server: route table, rate-limit classes, CORS, request logs, batch parsing, SEP-10 error mapping and persistence. | check, poison, sep10, directory, lookup-page, http, store, logger |
| `http.ts` | Generic HTTP plumbing: `HttpError`, JSON and error responses, static files from `public/` with a traversal check, body reading (1 MB cap), field validation, client IP behind the trusted proxy, token-bucket rate limiter. Does not log. | `public/` |
| `lookup-page.ts` | Server-rendered HTML for `GET /?address=`. Uses the same `check()` as the API. | check |
| `logger.ts` | pino root logger: JSON lines on stderr, secret redaction. | stderr |
| `scripts/stage-poisoning.ts` | Testnet-only evidence script that stages an address-poisoning attack. | Horizon testnet, Friendbot |
| `scripts/smoke.ts` | Deploy smoke test: checks a running server's health, API, batch, docs and page/API agreement, and writes `evidence/smoke.json`. | the server over HTTP |
| `public/payee-check.js` | `<payee-check>` Web Component for a wallet's send screen. | `GET /v1/check` |
| `public/wallet.html` | Testnet demo wallet: signs with Freighter after the check. Loads Freighter and the SDK from pinned jsdelivr URLs with SRI. | API, Freighter, Horizon testnet |

### Module dependencies

```mermaid
flowchart TD
  server --> check
  server --> sep10
  server --> directory
  server --> lookupPage[lookup-page]
  server --> http
  server --> store
  lookupPage --> check
  check --> poison
  poison --> lookalike
  crawl --> verify
  crawl --> store
  recheck --> verify
  recheck --> sep10
  recheck --> store
  export --> directory
  store --> verify
  verify --> tomlFetch[toml-fetch]
  sep10 --> tomlFetch
  server & crawl & recheck --> logger
```

`check`, `poison`, `lookalike`, `sep10`, `verify`, `toml-fetch` and `directory` do not log; their callers do (see [logging.md](logging.md)).

## HTTP surface

| Route | Purpose | Rate limit (per IP) |
|---|---|---|
| `GET /healthz` | Liveness and DB reachability. `deploy.sh` requires 200. | none |
| `GET /v1/check` | Check one recipient (optional `sender`, `expected_domain`). CORS `*`. | 60/min |
| `POST /v1/check/batch` | Up to 1000 rows, JSON or CSV, body ≤ 1 MB. Sender history is fetched once per request. CORS `*`. | 60/min |
| `GET /v1/directory` | Verified entries with proof. | 60/min |
| `POST /v1/register/challenge` | Builds a SEP-10 challenge. 503 when `SEP10_SIGNING_SECRET` is unset. | 10/min |
| `POST /v1/register/verify` | Verifies the signed challenge, checks the domain proof (422 `private_address` if the domain resolves to a private IP), stores the entry. | 10/min |
| `GET /` and `GET /?address=` | Lookup page, server-rendered, no JavaScript and no wallet. | 60/min with `address` |
| `GET /docs`, `GET /docs/api`, `GET /openapi.json` | API reference, Swagger UI explorer, OpenAPI 3.1 spec. | none |
| `GET /static/*` | Files from `public/` (widget, demo wallet). Path traversal returns 404. | none |

Errors are `{"error": {"code", "message"}}`. Every request produces one log line with `req_id`, `method`, `route`, `status` and `duration_ms`.

## Deployment

```mermaid
flowchart LR
  internet((Internet)) -- HTTPS 443 --> caddy[Caddy<br/>TLS, headers, gzip]
  caddy -- 127.0.0.1:PORT --> node[payeecheck.service<br/>node dist/server.js]
  node <--> sqlite[(/var/lib/payeecheck/<br/>payeecheck.db)]
  t1[payeecheck-recheck.timer<br/>daily 02:00] --> r[node dist/recheck.js] <--> sqlite
  t2[payeecheck-backup.timer<br/>daily 03:00] --> b[deploy/backup.sh<br/>VACUUM INTO, keep 7] --> sqlite
  node & r --> journald[(journald)]
```

- One VPS (Ubuntu 24.04), one process and one database file. The server binds `127.0.0.1` and Caddy is the only public listener.
- Configuration comes from `/etc/payeecheck/env` (see `deploy/env.example`). Caddy receives only `PAYEECHECK_DOMAIN` and `PORT`, never the SEP-10 secret.
- `deploy/provision.sh` sets up a server once; `deploy/deploy.sh` pulls, builds, reinstalls units, restarts and waits for `/healthz`.

## Key decisions

| Decision | Why | Ceiling / when to revisit |
|---|---|---|
| SQLite through built-in `node:sqlite` | Hundreds to thousands of rows and a single writer. Backup is one file copy. No extra dependency. | Several app servers writing at once, or a write rate SQLite cannot hold: move to Postgres. |
| `node:http`, no framework | A small route table; fewer dependencies to audit. | Many more routes, or middleware needs that grow. |
| Two-way toml ↔ `home_domain` check | Either side alone can be spoofed: anyone can list any address in a toml, and anyone can set any `home_domain`. | none |
| Network errors never revoke | One Horizon or DNS blip must not unverify the directory. Only a definite negative revokes: toml fetched without the address, `home_domain` elsewhere, or a SEP-10 proof that the proving lookup (toml or DNS TXT) answered with "not there". | none |
| `seeded` event kind | Stops the first crawl from flagging the whole directory as "recently changed" for 30 days. | none |
| In-memory rate limit | One process. Past 10k IPs the least recently seen 10% of buckets are evicted, so active clients keep their limits. | More than one process: use a shared store. |
| Private-IP guard inside the toml fetch's socket lookup | Registration and recheck fetch user-supplied domains (SSRF). Checking the address in the lookup the socket dials closes DNS rebinding: there is no second resolution to race. Covers register, recheck and crawl. | none |
| Logs on stderr, data on stdout | `export.js > file.json` stays clean; journald collects both streams. | none |
