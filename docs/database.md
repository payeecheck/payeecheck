# Database

One SQLite file, opened through Node's built-in `node:sqlite` (`DatabaseSync`). The path comes from `PAYEECHECK_DB` (default `./payeecheck.db`; on the server `/var/lib/payeecheck/payeecheck.db`). `openStore()` in `src/store.ts` creates the schema on open with `CREATE ... IF NOT EXISTS`. There is no migration tool yet; see [Changing the schema](#changing-the-schema).

## Entity relationship

```mermaid
erDiagram
  payees ||--o{ events : "address (logical, no FK)"
  payees {
    TEXT address PK "Stellar G... account"
    TEXT domain "organisation domain, lower-case"
    TEXT org_name "from stellar.toml ORG_NAME, nullable"
    TEXT source "'toml' or 'sep10'"
    TEXT proof "JSON, shape depends on source"
    INTEGER verified "1 or 0"
    TEXT checked_at "ISO-8601 UTC, last check"
  }
  events {
    INTEGER id PK "rowid, insertion order"
    TEXT address "payees.address"
    TEXT domain "domain at the time of the event"
    TEXT kind "seeded | added | replaced | revoked | restored"
    TEXT at "ISO-8601 UTC"
  }
```

- **payees** holds the current state: one row per address.
- **events** is an append-only history. Rows are never updated or deleted.
- A payee has zero or more events. A payee that was never verified (listed in a toml but its `home_domain` does not match) has no events.
- The relationship is by `address` and is **not enforced** with a foreign key. Every code path that writes an event writes or updates the payee row in the same transaction.
- There is no `domains` table. A domain is an attribute of its payees: "the domain's addresses" means `SELECT ... FROM payees WHERE domain = ?`.

## DDL

```sql
CREATE TABLE IF NOT EXISTS payees (
  address    TEXT PRIMARY KEY,
  domain     TEXT NOT NULL,
  org_name   TEXT,
  source     TEXT NOT NULL,     -- 'toml' | 'sep10'
  proof      TEXT NOT NULL,     -- JSON, see below
  verified   INTEGER NOT NULL,  -- 1 | 0
  checked_at TEXT NOT NULL      -- ISO-8601
);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY,
  address TEXT NOT NULL,
  domain  TEXT NOT NULL,
  kind    TEXT NOT NULL,        -- seeded | added | replaced | revoked | restored
  at      TEXT NOT NULL         -- ISO-8601
);

CREATE INDEX IF NOT EXISTS events_address_at ON events (address, at);
```

Timestamps are ISO-8601 UTC strings (`new Date().toISOString()`), so they sort and compare correctly as text.

## `proof` JSON

The shape depends on `source`. It records how the binding was proven so a reviewer can re-check it.

`source = 'toml'` (written by crawl and recheck):

```json
{
  "toml_url": "https://circle.com/.well-known/stellar.toml",
  "home_domain": "circle.com",
  "checked_at": "2026-12-06T17:15:58.993Z"
}
```

`home_domain` is the value read from Horizon. It is `null` for an unfunded account, and can be another domain, in which case the row has `verified = 0`.

`source = 'sep10'` (written by `POST /v1/register/verify`):

```json
{
  "method": "dns_txt",
  "challenge_tx_hash": "3f1c…",
  "checked_at": "2026-12-06T17:20:00.000Z"
}
```

`method` is `toml` (the domain's `stellar.toml` ACCOUNTS lists the address) or `dns_txt` (TXT record `payeecheck-verification=<address>` at the domain).

## Event kinds

| Kind | Meaning | Written by |
|---|---|---|
| `seeded` | Address verified during the first crawl into an empty DB. Never counts as a change. | `crawl` via `upsertEntries` |
| `added` | Address verified for the first time, and its domain had no other verified address (crawl and recheck: no other verified address with an event). | crawl (later runs), recheck, register |
| `replaced` | Address verified for the first time, and its domain already had another verified address (crawl and recheck: one with an event). The "recently changed" check matches `added` and `replaced` alike (query 2 below). | crawl (later runs), recheck, register |
| `revoked` | A verified address lost its proof: dropped from the toml, `home_domain` points elsewhere, or the SEP-10 domain proof is gone. Sets `verified = 0`. | recheck, crawl (re-run) |
| `restored` | A revoked address proves again (register: for the same domain). Sets `verified = 1`. | recheck, register, crawl (re-run) |

### Lifecycle of one address

```mermaid
stateDiagram-v2
  [*] --> Unverified: listed, home_domain does not match<br/>(row stored, no event)
  [*] --> Verified: first verified<br/>seeded / added / replaced
  Unverified --> Verified: first verified<br/>added / replaced
  Verified --> Revoked: proof lost (definite)<br/>revoked
  Revoked --> Verified: proof back<br/>restored
  Verified --> Verified: still proven<br/>(proof + checked_at refreshed, no event)
```

`Revoked` and `Unverified` are both `verified = 0`. The difference is that a revoked address has at least one earlier event.

Rules that keep the history correct:

1. **First-seen, plus flips.** `upsertEntries` writes `seeded`/`added`/`replaced` only if the address has no event at all, so re-running crawl adds no first-seen events. If a re-run flips a recorded address's `verified` on the same domain (a definite answer: rows Horizon could not check are skipped), it records `revoked` or `restored`, like recheck.
2. **Network errors never revoke.** If a toml cannot be fetched (including a domain that resolves to a private address), recheck skips the domain's toml rows. If Horizon fails for one address (`checkError`), recheck and crawl leave that row alone. For a sep10 row, `checkDomainProof` reports `tomlUnreachable` and `dnsUnreachable`. Recheck skips the row on any DNS error other than `ENOTFOUND`/`ENODATA`, and skips a toml-proven row while its toml is unreachable. Only a definite negative from the lookup that proved the entry revokes it.
3. **A verified row is not overwritten by another domain's unverified listing.** Some domains list addresses that belong to others (for example `centre.io` lists Circle's USDC issuer). The upsert keeps the verified owner.
4. **One transaction per domain** in recheck, and one per `upsertEntries` call (crawl calls it once per domain). A failure rolls back that unit.
5. **Re-registering** an address that is already verified for the same domain refreshes the row without adding an event. Registering a revoked address for the same domain records `restored`; for a different domain it records `added` or `replaced`, so the change is still flagged.

## How the check engine reads the data

`check()` in `src/check.ts` makes at most three queries per recipient (the events lookup only for a `verified = 0` row). Like every query, they live in `src/store.ts` (`getPayee`, `hasEvents`, `recentChangeSince`).

```sql
-- 1. current state
SELECT domain, org_name, verified FROM payees WHERE address = ?;

-- 1b. verified = 0 only: was it ever verified?
SELECT 1 FROM events WHERE address = ? LIMIT 1;

-- 2. "recently changed": a first-time verification in the last 30 days
--    on a domain that already had another address before it,
--    or of an address that was bound to another domain before (it moved)
SELECT e.at FROM events e
WHERE e.address = ? AND e.kind IN ('added', 'replaced') AND e.at >= ?   -- now - 30 days
  AND EXISTS (SELECT 1 FROM events p WHERE p.at < e.at
              AND ((p.domain = e.domain AND p.address != e.address)
                OR (p.address = e.address AND p.domain != e.domain)))
ORDER BY e.at DESC LIMIT 1;
```

| Row state | Reason codes |
|---|---|
| no row | `unknown` |
| `verified = 0` with events | `revoked` (org and domain still returned). |
| `verified = 0` without events (never verified) | `unknown` (org and domain not returned: the binding was never proven). |
| `verified = 1` | No reason by default. Adds `recently_changed` if query 2 matches and `domain_mismatch` if `expected_domain` differs. |

The `lookalike` reason does not come from the database. It comes from the sender's Horizon payment history (see [flows.md](flows.md#check)).

## Other queries

| Query | Where | Index used |
|---|---|---|
| `SELECT ... FROM payees WHERE verified = 1 ORDER BY domain, address` | `listVerified`, via `listDirectory` (`/v1/directory`, export) | full scan (small table) |
| `SELECT DISTINCT domain FROM payees` | `listDomains` (recheck) | full scan |
| `SELECT address, source, verified FROM payees WHERE domain = ?` | `rowsForDomain` (recheck) | full scan |
| `SELECT 1 FROM events WHERE address = ? LIMIT 1` | `hasEvents` (recheck, register, check); `upsertEntries` | `events_address_at` |
| `SELECT 1 FROM payees LIMIT 1` | `isEmpty` (crawl: decides `seeded` or `added`) | PK |
| `SELECT 1` | `ping` (`/healthz`) | none |

The directory has 69 verified rows from 33 domains (`evidence/directory.json`), so the full scans are cheap. Add `CREATE INDEX payees_domain ON payees (domain)` once there are thousands of domains.

## Backups and restore

- `payeecheck-backup.timer` runs `deploy/backup.sh` daily at 03:00, after the 02:00 recheck. It runs `VACUUM INTO` to a temp file and renames it to `backups/payeecheck-YYYY-MM-DD.db`, keeping the newest 7.
- To restore, stop `payeecheck`, copy a backup over `PAYEECHECK_DB`, then start it again (see `deploy/README.md`).
- `node dist/crawl.js` rebuilds the toml entries from public data. SEP-10 entries and the event history cannot be rebuilt, which is why backups matter.

## Changing the schema

- `openStore()` uses `CREATE ... IF NOT EXISTS`, which can add a new table or index but cannot change an existing table.
- For a column change, add an idempotent step in `openStore()` guarded by `PRAGMA user_version`: read the version, apply `ALTER TABLE ...`, then bump the version, all inside one transaction.
- Keep `events` append-only. Store new facts as new kinds rather than rewriting old rows.
- If the relationship needs to be enforced, add `REFERENCES payees(address)` on `events.address` and run `PRAGMA foreign_keys = ON` per connection. Do it through a table rebuild, because SQLite cannot add a constraint with `ALTER TABLE`.
