# Engineering standard

The standard for our backend services (PayeeCheck, eSIM and later projects). It applies to people and AI agents alike. Each rule is short and has a reason; the evidence behind the rules is in [engineering-research.md](engineering-research.md).

A project may override a rule in its own `CLAUDE.md`, and must give the reason there. Inside an existing codebase, match the local pattern unless it breaks a rule marked **MUST**.

## 0. Principles

1. **Simple first.** Write the least code that works and is correct. Build no abstraction until a second real use exists, and no shared helper until the third copy (rule of three).
2. **Deep modules.** A module has a small interface and hides a lot behind it. Ten thin classes that each wrap one call are worse than one function.
3. **Pure core, thin shell.** Business decisions are pure functions over data. I/O (HTTP, DB, network, clock, randomness) lives at the edges and is passed in.
4. **Machines enforce style.** If a tool can check a rule, the rule lives in CI, not in this document.
5. **Evidence over claims.** A change is done when a test or a real run proves it, not when it compiles.

## 1. Default stack

| Concern | Default | Change it when |
|---|---|---|
| Runtime | Node.js LTS, TypeScript `strict`, ESM | Never per module. Only per project, with a reason in `CLAUDE.md`. |
| HTTP | `node:http` for under ~15 routes. Fastify above that. | Routing or middleware code grows past a page. |
| DB | SQLite (`node:sqlite`) for a single writer. Postgres once several processes write. | More than one app instance, or several writers. |
| Tests | `node:test` + `node:assert/strict` | Never per module. Only per project, with a reason in `CLAUDE.md`. |
| Logging | pino, JSON lines to stderr | Never per module. Only per project, with a reason in `CLAUDE.md`. |
| Lint/format | `tsc --noEmit` plus targeted CI greps today. Add a linter and formatter (oxlint/oxfmt or eslint/prettier) once there is more than one contributor. | The project's second contributor joins. |

**MUST:** add a runtime dependency only when the platform or an existing dependency cannot do the job in a few lines, and say why in the PR.

## 2. Structure

```
src/
  <feature>.ts          core logic for one feature (pure where possible)
  <feature>.test.ts     its tests, next to it
  server.ts             HTTP adapter: parse, call core, map result to HTTP
  store.ts              persistence: the only module that writes SQL
  logger.ts             logging setup
  <job>.ts              CLI entry points (crawl, recheck…): thin shells
docs/                   architecture, database, flows, logging, ADRs
deploy/                 infra as code
```

- **Organise by feature, not by technical type.** Don't create `controllers/`, `services/` or `utils/` folders. Split a file only when it passes ~400 lines or holds two unrelated features.
- **Dependencies point inwards.** Core modules import neither `server.ts` nor the logger. They take their I/O as parameters (a `deps` object with `fetch`, `now`, `db`, and so on).
- **MUST:** only `store.ts` (or the project's persistence module) writes SQL, and only config/entry files read `process.env`.
- **Exports are named, never default.** Don't use `namespace` or `const enum`.

## 3. TypeScript

- **MUST:** `strict: true`. Never `any`: use `unknown` and narrow it. Use `as` casts only on a value just validated at a trust boundary.
- Use `undefined` for "absent". Use `null` only where an external format has it (JSON field, SQL column).
- Model states as discriminated unions (`{ status: 'verified' } | { status: 'warning'; reasons: Reason[] }`), not as boolean flags.
- Use `readonly` and `as const` for data that is never mutated.
- Validate input at the boundary (HTTP body, CLI args, env, external API responses), and nowhere else.

## 4. Errors

- **Expected outcomes are values.** "Not found", "invalid address" and "proof missing" are return values (a union or a `{ ok: false, reason }`), not exceptions.
- **Exceptions are for the unexpected**, such as a bug, infrastructure down, or an invariant broken. Throw only `Error` or a subclass.
- **MUST:** turn an outcome into HTTP only in the HTTP adapter. The response body is `{ "error": { "code": "snake_case_code", "message": "human text" } }`. Clients branch on `code`, never on `message`. A `code`, once published, never changes meaning.
- **MUST:** a network failure never changes stored state as if it were a definite answer. Treat "could not reach" and "said no" as different results.
- Don't catch an error you cannot handle. Let it reach the top-level handler, which logs it once with `err`.

## 5. External calls

- **MUST:** every outbound call has a timeout (`AbortSignal.timeout`).
- Retry at one layer only, capped, with exponential backoff and jitter. Retry only idempotent calls.
- **MUST:** fetching a user-supplied URL or domain goes through the project's guarded fetch, which blocks private addresses (SSRF and DNS rebinding), follows no redirects and caps the response size.
- A write that a client may retry (payment, order, registration) accepts an idempotency key, or is naturally idempotent by its key.

## 6. Persistence

- Keep the schema in one place (the persistence module), with `CREATE … IF NOT EXISTS` for new tables. Change an existing table through a versioned migration (`PRAGMA user_version` or a migration tool).
- **MUST:** one transaction per unit of work. A failure rolls back the whole unit.
- Write history tables as append-only, and record a new fact as a new row.
- Timestamps are ISO-8601 UTC. Money is an integer in the smallest unit, or a decimal string, never a float.
- `docs/database.md` must change in the same PR as the schema.

## 7. Logging and observability

Full rules: the project's `docs/logging.md`. The essentials:

- **MUST:** no `console.*` in `src/`; CI checks this. Use the logger.
- One event per line, named `area.event` (`recheck.completed`), with fields rather than interpolated strings.
- Log the key steps of a flow and every failure. Don't log every step. Pure core modules do not log; their caller does.
- **MUST:** never log secrets, keys, tokens or full request bodies. The logger redacts known keys.
- Every HTTP request gets a `req_id`, and every log line in that request carries it.

## 8. Security

- **MUST:** read secrets only from env, and never commit them. `.env*` is gitignored, with `env.example` documenting each variable.
- **MUST:** escape all HTML output. Serve static files only from one root, with traversal blocked.
- Rate-limit public endpoints. Set CORS per route, never globally `*` on routes that write.
- Pin third-party browser scripts with SRI.
- Use test keys and testnets in tests and demos. **MUST:** never put mainnet keys or real funds in code, tests or fixtures.

## 9. Testing

- **MUST:** a change that alters behaviour ships with a test that fails without it.
- Small tests (most of them): pure functions, no network, no disk beyond `:memory:` DBs, no sleeps.
- Medium tests: start the server on `127.0.0.1:0` and drive it with real HTTP. Write one per endpoint or use case.
- Large tests (manual or scripted, not in CI): real external networks (Stellar testnet, real domains). Save their output to `evidence/` when a deliverable needs proof.
- Inject time, randomness and network through `deps`. Don't mock modules.
- A flaky test is a bug. Fix it or delete it; never retry it in CI.

## 10. Git and review

- Use trunk-based development on `main`. Branches are `feat/`, `fix/`, `chore/` or `hotfix/`, at most 20 characters, and live hours to days.
- Commits follow [Conventional Commits](https://www.conventionalcommits.org): `type(scope): [CARD-ID] imperative summary`.
- PRs stay around 400 changed lines or fewer. Keep refactors and behaviour changes in separate PRs, and say what changed, why, and how it was verified.
- **MUST:** merge only with a green CI and a review by someone other than the author. For AI-written code, the human tech lead reviews.
- **MUST:** never force-push to `main`, never skip hooks, never commit secrets.

## 11. Documentation

- `README.md`: what it is, how to run, build and test, and links.
- `docs/architecture.md`, `docs/database.md`, `docs/flows.md`: kept up to date in the same PR as the code they describe.
- Record a decision that is hard to reverse (datastore, framework, auth model) as a short ADR in `docs/adr/NNNN-title.md`: context, decision, consequences.
- Public API: an OpenAPI spec and a human docs page, changed together with the routes.

## 12. AI agents

- Each repo has a root `CLAUDE.md` (with `AGENTS.md` symlinked to it) under 150 lines, in this order: what the project is, commands, the project's non-negotiables (`IMPORTANT:`), and "read X when Y" pointers into `docs/`. Template: the root `CLAUDE.md` of this repo.
- `CLAUDE.md` does not restate this standard. It links to it and lists only the project's own rules and overrides.
- An agent searches for an existing helper before writing a new one, never disables a check to make it pass, and reports what it verified and how.
- Agent output gets the same review as human output: diff read, tests run, and behaviour exercised for real.
