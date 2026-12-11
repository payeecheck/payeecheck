# Flows

Sequence diagrams for each workflow, drawn from the code. Table and event names are defined in [database.md](database.md); components are described in [architecture.md](architecture.md).

1. [Seed the directory (crawl)](#crawl)
2. [Daily re-check](#recheck)
3. [Check one recipient](#check)
4. [Batch check](#batch)
5. [SEP-10 self-registration](#register)
6. [Wallet send with the widget](#widget)
7. [Address-poisoning evidence on testnet](#poisoning)
8. [Deploy and scheduled jobs](#deploy)

<a id="crawl"></a>
## 1. Seed the directory (crawl)

`node dist/crawl.js [--dry-run] [domain ...]`. Domains come from the arguments, or from `seed-domains.txt` when none are given.

```mermaid
sequenceDiagram
  autonumber
  participant CLI as crawl.ts
  participant V as verify.ts
  participant Web as domain (HTTPS)
  participant H as Horizon mainnet
  participant DB as SQLite

  CLI->>DB: SELECT 1 FROM payees LIMIT 1
  Note over CLI: empty → kind = seeded<br/>else kind = added
  loop each domain
    CLI->>V: verifyDomain(domain)
    V->>Web: GET /.well-known/stellar.toml (private IPs refused at connect)
    alt toml unreachable, private IP or invalid
      V-->>CLI: throws
      Note over CLI: log warn crawl.domain_skipped, next domain
    else toml ok
      loop each valid address in ACCOUNTS
        V->>H: loadAccount(address)
        alt 200
          H-->>V: home_domain
        else 404 (unfunded)
          H-->>V: home_domain = null
        else other error
          H-->>V: checkError set
        end
      end
      V-->>CLI: entries (verified = home_domain matches domain)
      CLI->>DB: upsertEntries(entries, kind) in one transaction
      Note over DB: skip checkError entries<br/>keep a verified row against another domain's unverified listing<br/>event only for an address's first verification<br/>(kind added → replaced if the domain already had a verified address with an event)
    end
  end
  CLI->>CLI: log info crawl.completed {listed, verified, verified_domain_count}
```

With `--dry-run`, nothing is written; the entries are printed to stdout as JSON.

<a id="recheck"></a>
## 2. Daily re-check

`node dist/recheck.js`, started by `payeecheck-recheck.timer` at 02:00. The goal is to revoke bindings that lost their proof without ever revoking because of a network failure.

```mermaid
sequenceDiagram
  autonumber
  participant R as recheck.ts
  participant DB as SQLite
  participant V as verify.ts
  participant P as sep10.checkDomainProof
  participant Net as domain / Horizon / DNS

  R->>DB: SELECT DISTINCT domain FROM payees
  loop each domain
    R->>DB: rows for domain (split by source)
    opt has toml rows
      R->>V: verifyDomain(domain)
      V->>Net: toml + home_domain per address
      alt toml unreachable
        Note over R: skipped++, log warn recheck.domain_skipped<br/>no writes for toml rows
      end
    end
    loop each sep10 row
      R->>P: checkDomainProof(domain, address)
      P->>Net: stellar.toml ACCOUNTS, then DNS TXT
      alt throws, DNS error other than ENOTFOUND/ENODATA, or toml-proven row with toml unreachable or on a private IP
        Note over R: log warn recheck.address_skipped, no change
      end
    end
    R->>DB: BEGIN
    Note over R,DB: per address, compare stored verified with fresh result:<br/>1 → 0 = revoked<br/>0 → 1 with earlier event = restored<br/>0 → 1 first time, or new address = replaced if domain had a verified address, else added<br/>checkError = untouched, still verified = refresh proof
    R->>DB: COMMIT (ROLLBACK on error)
  end
  R->>R: log info recheck.completed {domains, skipped, added, replaced, revoked, restored, duration_ms}
```

The `recheck.completed` line in `journalctl -u payeecheck-recheck` is the evidence that the job ran on the server.

<a id="check"></a>
## 3. Check one recipient

`GET /v1/check?recipient=&sender=&expected_domain=`, the lookup page `GET /?address=&sender=`, and the widget all go through `check()`.

```mermaid
sequenceDiagram
  autonumber
  participant C as Client (wallet, widget, browser)
  participant S as server.ts
  participant E as check.ts
  participant DB as SQLite
  participant P as poison.ts
  participant H as Horizon

  C->>S: GET /v1/check?recipient=…&sender=…
  S->>S: rate limit 60/min per IP, req_id
  S->>E: check(db, input)
  E->>E: trim, decode M… to base G…
  alt StrKey checksum invalid
    E-->>S: warning [invalid]
  else valid
    E->>DB: SELECT domain, org_name, verified FROM payees WHERE address = ?
    Note over E: no row → unknown<br/>verified = 0, no events → unknown<br/>verified = 0 with events → revoked<br/>verified = 1 → recently_changed query, domain_mismatch
    opt sender is a valid G address
      E->>P: poisoning(sender, recipient)
      P->>H: payments for sender, newest first, ≤1000 records / 90 days
      H-->>P: history
      P->>P: known = addresses the sender paid<br/>recipient not known but lookalike of one known?<br/>tiny inbound (< 0.01) from recipient?
      P-->>E: lookalike finding or null (Horizon error → null)
    end
    E-->>S: {status, org_name, domain, reasons, checked_at}
  end
  S-->>C: 200 JSON (or HTML for the lookup page)
  S->>S: log info http.request {req_id, route, status, duration_ms}
```

`status` is `verified` only when there are no reasons. The lookup page renders the same result, with `data-status` and `data-reasons` on the result element, so page and API cannot disagree.

<a id="batch"></a>
## 4. Batch check

`POST /v1/check/batch`, for payout files.

```mermaid
sequenceDiagram
  autonumber
  participant C as Payout system
  participant S as server.ts
  participant P as poison.ts
  participant H as Horizon
  participant E as check.ts

  C->>S: POST JSON {sender, recipients[]}<br/>or text/csv (recipient[,expected_domain]), ?sender=
  S->>S: body ≤ 1 MB and ≤ 1000 rows, else 413
  opt sender given
    S->>P: paymentHistory(sender), once
    P->>H: payments
    H-->>P: history
  end
  loop each row (same order)
    S->>E: check(row) scored against the cached history
  end
  S-->>C: 200 [result per row]
```

<a id="register"></a>
## 5. SEP-10 self-registration

An organisation proves it controls an account (SEP-10) and owns a domain (toml or DNS TXT). This is disabled (503) until `SEP10_SIGNING_SECRET` is set.

```mermaid
sequenceDiagram
  autonumber
  participant O as Organisation (wallet)
  participant S as server.ts
  participant X as sep10.ts
  participant DNS as DNS
  participant Web as org domain
  participant DB as SQLite

  O->>S: POST /v1/register/challenge {account, domain}
  S->>X: normalizeDomain (no ports, IPs or single-label hosts)
  S->>X: createChallenge (server key, 5-min timeout)
  S->>S: remember tx hash → domain, expires in 5 min (in memory)
  S-->>O: {transaction, network_passphrase}
  O->>O: sign with the account's master key
  O->>S: POST /v1/register/verify {transaction, domain}
  alt challenge not issued here, issued for another domain, expired, or already used
    S-->>O: 401 bad_signature
  end
  S->>X: verifyChallenge
  alt bad signature
    S-->>O: 401
  end
  S->>X: register → checkDomainProof
  X->>DNS: lookup A/AAAA inside the toml fetch's socket
  X->>Web: GET stellar.toml (ACCOUNTS lists account?), only if every address is public
  X->>DNS: TXT payeecheck-verification=<account>
  alt any private, loopback, link-local, unique-local or CGNAT address
    S-->>O: 422 private_address
  else neither proof
    S-->>O: 422 missing_proof (names both)
  else proof ok
    S->>S: forget the challenge (single-use; kept after a 422 so the client can fix its proof and retry)
    S->>DB: one transaction: upsert payees (source sep10, verified 1)<br/>plus event added, replaced, or restored if revoked for this domain (none if already verified here)
    S-->>O: 200 {address, domain, proof, event}
  end
```

The daily re-check re-runs `checkDomainProof` for sep10 rows and revokes when the proof is gone.

<a id="widget"></a>
## 6. Wallet send with the widget

`public/wallet.html` (testnet demo) embeds `<payee-check>` from `/static/payee-check.js`.

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant W as wallet.html
  participant PC as payee-check widget
  participant API as PayeeCheck API
  participant F as Freighter
  participant H as Horizon testnet

  U->>W: Connect
  W->>F: isConnected, requestAccess, getNetwork (must be testnet)
  F-->>W: account (set as widget sender)
  U->>W: type recipient, amount
  W->>PC: recipient attribute
  PC->>PC: debounce 300 ms, abort the previous fetch
  PC->>API: GET /v1/check?recipient&sender
  API-->>PC: result
  PC-->>W: payeecheck:result event
  alt verified
    W->>W: enable Sign & send
  else warning or check failed
    W->>W: show "I understand the risk", button disabled until ticked
  end
  U->>W: Sign & send
  W->>H: loadAccount, build payment
  W->>F: signTransaction(xdr, testnet)
  F-->>W: signed xdr
  W->>H: submit
  H-->>W: tx hash (stellar.expert link)
```

PayeeCheck never blocks: on a warning the user can still send after acknowledging the risk.

<a id="poisoning"></a>
## 7. Address-poisoning evidence on testnet

`node dist/scripts/stage-poisoning.js` writes `evidence/poisoning.json`.

```mermaid
sequenceDiagram
  autonumber
  participant S as stage-poisoning.ts
  participant FB as Friendbot
  participant H as Horizon testnet
  participant P as poison.ts

  S->>S: birthday search: random keypairs until two share the 4 characters after G and the last 4<br/>(about 480k keys, under a minute)
  S->>FB: fund victim, payee, attacker
  S->>H: victim pays payee 1 XLM
  S->>H: attacker sends victim 0.0000001 XLM
  S->>P: checkPoisoning(victim, attacker)
  P-->>S: {code: lookalike, similar_to: payee, tiny_inbound_tx}
  S->>S: write evidence/poisoning.json (no secret keys)
```

<a id="deploy"></a>
## 8. Deploy and scheduled jobs

```mermaid
sequenceDiagram
  autonumber
  actor Op as Operator
  participant D as deploy.sh (root)
  participant Git as git / npm
  participant SD as systemd
  participant App as payeecheck.service

  Op->>D: sudo deploy/deploy.sh
  D->>Git: git pull --ff-only, npm ci, npm run build (as payeecheck user)
  D->>D: write caddy.env (domain + port only)
  D->>SD: install units + Caddyfile, daemon-reload
  D->>SD: reload caddy, restart payeecheck
  loop up to 20 s
    D->>App: GET 127.0.0.1:PORT/healthz
  end
  alt 200
    D-->>Op: deploy ok <sha>
  else
    D-->>Op: fail + last 30 log lines
  end
  Note over SD: 02:00 recheck.timer → dist/recheck.js<br/>03:00 backup.timer → backup.sh (VACUUM INTO, keep 7)
```
