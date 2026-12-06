# Backend logging standard

All backend code logs through the root logger in `src/logger.ts` (pino). Do not use `console.*` in `src/`; `npm run lint:no-console` enforces this.

## Output

- One JSON object per line, written to **stderr**. Stdout is reserved for program data, so `node dist/export.js > file.json` stays clean.
- Every line carries `level`, ISO `time`, `service: "payeecheck"`, `component` and `msg`.
- Level comes from `LOG_LEVEL` (default `info`).
- Local pretty view, no dev dependency: `node dist/x.js 2>&1 | npx pino-pretty`.

## Levels

| Level | Use for |
|---|---|
| `fatal` / `error` | Needs a human. Something failed and was not recovered. |
| `warn` | Abnormal but self-recovered (retry succeeded, domain skipped, fallback used). |
| `info` | Business milestones: run started/finished, entry verified or revoked, request served. |
| `debug` | Diagnostic detail for local work or short investigations. |

No `trace` in production.

## Message and fields

- `msg` is a static, human-readable string. Variable data goes in fields, never interpolated into `msg`.
- Add an `event` field named `<area>.<what_happened>`, e.g. `recheck.completed`, `crawl.domain_skipped`. Dashboards and alerts key on `event`, not on `msg`.
- Errors always go under `err` so the serializer emits `type`, `message` and `stack`.
- Use snake_case for field names you add (`duration_ms`, `req_id`, `domain_count`).

## Child loggers

Each module creates one child at the top of the file:

```ts
import { logger } from './logger.js';
const log = logger.child({ component: 'recheck' });
```

## Who logs

Library and pure functions (`verifyDomain`, `isLookalike`, store helpers) return results or throw; they do not log. The caller (CLI entry point, job, HTTP handler) decides what is worth logging and at which level.

## Request logging (HTTP server)

- Generate `req_id` per request with `crypto.randomUUID()` and bind it on a child: `log.child({ req_id })`.
- Exactly one line per request when the response finishes, with `method`, `route` (the route pattern, not the raw URL), `status`, `duration_ms`.
- Level: `info` for status < 500, `error` for 5xx (with `err` when there is one).

## Never log

- Secrets, signing keys, seeds, tokens.
- Signed XDR (`signed_xdr`) and SEP-10 challenge responses.
- `Authorization` and `Cookie` headers.
- Full batch request bodies. Log counts and sizes instead.

Redaction in `src/logger.ts` is a safety net for `secret`, `signingKey`, `signed_xdr` (top level and one level deep) and `req.headers.authorization` / `req.headers.cookie`. It is not a licence to pass sensitive objects to the logger.

Stellar public addresses (`G...`) are public data and may be logged.

## Tests

`npm test` runs with `LOG_LEVEL=silent`. A test that asserts on log output builds its own logger with `createLogger(destination)` from `src/logger.ts`.

## Examples

Static message, structured fields:

```ts
// Don't
log.info(`recheck done: ${n} domains, ${revoked} revoked`);
// Do
log.info({ event: 'recheck.completed', domain_count: n, revoked, duration_ms }, 'recheck completed');
```

Errors under `err`:

```ts
// Don't
log.error(`skip ${domain}: ${e.message}`);
// Do
log.warn({ event: 'crawl.domain_skipped', domain, err: e }, 'domain skipped');
```

Libraries return, callers log:

```ts
// Don't: logging inside verifyDomain()
// Do
const entries = await verifyDomain(domain, opts);
log.info({ event: 'verify.domain_checked', domain, verified: entries.filter((e) => e.verified).length }, 'domain checked');
```

Log facts, not payloads:

```ts
// Don't
log.info({ body: req.body }, 'batch check');
// Do
log.info({ event: 'check.batch_received', address_count: body.addresses.length }, 'batch check received');
```
