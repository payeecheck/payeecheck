# PayeeCheck

Tells a sender whether a Stellar address belongs to the organisation they mean to pay, by keeping a directory that binds addresses to web domains and checking the sender's payment history for lookalike addresses. It advises; it never holds funds and never blocks a payment.

Engineering standard: [docs/engineering-standard.md](docs/engineering-standard.md). This file lists only this project's commands, non-negotiables and overrides.

## Commands

```sh
npm ci
npm run build              # tsc, src/ to dist/
npm test                   # node:test on dist/*.test.js, so build first
npm run lint:no-console    # CI fails on any console.* in src/
npm start                  # dist/server.js on 127.0.0.1:8080
node dist/crawl.js [--dry-run] [domain ...]   # seed from seed-domains.txt
node dist/recheck.js       # daily job
```

The server reads `PAYEECHECK_DB`, `HORIZON_URL`, `NETWORK_PASSPHRASE`, `PAYEECHECK_DOMAIN`, `SEP10_SIGNING_SECRET`, `HOST`, `PORT` and `LOG_LEVEL` (see `deploy/env.example`).

## Stack

Node.js 24, TypeScript (strict, ESM), `node:http` with no framework, `node:sqlite`, `node:test`, pino, `@stellar/stellar-sdk`, smol-toml. Deployed with Caddy and systemd on one VPS (`deploy/`).

## Non-negotiables

IMPORTANT: Fetch every `stellar.toml` through `fetchToml` in `src/toml-fetch.ts`. It blocks private addresses inside the socket lookup; a second fetch path reopens SSRF and DNS rebinding.
IMPORTANT: A network failure never revokes an entry. Only a definite negative from the lookup that proved it may revoke (see `isOutage` in `src/recheck.ts`).
IMPORTANT: An address is verified only when both checks hold: the domain's toml lists it AND its on-chain `home_domain` points back. Never relax this to one side.
IMPORTANT: `events` is append-only. The `seeded` kind never counts as a change; the 30-day "recently changed" warning depends on it.
IMPORTANT: Use testnet keys only in tests, scripts and demos. Never commit a secret key; `evidence/` holds public data only.
IMPORTANT: Core modules (`check`, `poison`, `lookalike`, `sep10`, `verify`, `toml-fetch`, `directory`) do not log and take their I/O via `deps`. Their callers log.

## Git identity and merging

IMPORTANT: Every commit on this repo has author and committer `payee-dev` (set by `~/.gitconfig-payee`). Never add a `Co-authored-by` trailer, for Claude or anyone else, and never commit under a personal name or account.
IMPORTANT: Never merge a PR with GitHub's merge button or `gh pr merge`: GitHub makes the merging account the commit author. Merge locally instead: rebase the branch on `main`, then `git merge --ff-only <branch>`, then push `main`. GitHub marks the PR merged when its commits reach `main`.
IMPORTANT: Don't push. Give the user the push command. The one exception is the board, below.

## Board

The task board is a Donezo board (the client's AI orchestrator) shared through the GitHub repo `xnoname79/payee-board`: one JSON file per card (`cards/<uid>.json`, titles start with `[D1a]`, `[Infra]` …), and the newest `updated_at` wins on every sync. The client reads it to follow progress.

IMPORTANT: Keep the board current. Whenever a card's state changes, update it in the same turn, and push the board yourself (this push is allowed):
- work on a card starts → `in_progress`
- a PR for the card is merged to `main` and the card's "Done when" is fully met → `done`
- merged, but "Done when" still needs something outside the code (deploy, demo, video) → leave it `in_progress`, and say what is missing when you report

Update with `scripts/board.sh <CARD> <todo|in_progress|done>` (`scripts/board.sh list` shows the board). It keeps a clone in `.board/` (gitignored), so the commit is `payee-dev`. If Donezo is running (its `signal` MCP server is connected), use `board_update` and then `board_sync` instead. Statuses are `todo`, `in_progress`, `done` and `dropped`. Never edit a card's title or body; they belong to the client.

## Read before you change

| When you are… | Read |
|---|---|
| changing the schema, an event kind or a query | docs/database.md |
| changing crawl, recheck, check, batch or registration | docs/flows.md |
| adding a module or a route | docs/architecture.md |
| adding a log line | docs/logging.md |
| changing a route's request or response | public/openapi.json and public/docs.html (same PR) |
| deploying or touching `deploy/` | deploy/README.md |

## Overrides of the standard

- Lint is `tsc` plus the `lint:no-console` grep. No linter or formatter yet; add one when a second contributor joins.
- Commits use the board card ID when there is one: `feat(check): [D2a] ...`.
