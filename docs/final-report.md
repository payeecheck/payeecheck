# PayeeCheck: end-of-sprint report (SOW 1), DRAFT

> Draft. Fill every `TODO` before sending to the Chapter Lead. Links to the repo point at `main`.

**Project:** PayeeCheck, payee verification for stablecoin payments on Stellar
**Repository:** https://github.com/payeecheck/payeecheck
**Production:** TODO `https://<domain>`
**Demo video:** TODO link
**Period:** TODO start date to TODO end date

## Summary

PayeeCheck tells a sender whether a Stellar address belongs to the organisation they mean to pay. Everything planned in SOW 1 is built and tested: 62 automated tests run in CI on every push. These parts are built:

- a verified directory seeded from anchors' and issuers' `stellar.toml` files;
- SEP-10 self-registration;
- a daily re-check that revokes lost proofs;
- a check engine with address-poisoning detection;
- a public REST API with a batch endpoint;
- a wallet widget, with a demo wallet;
- a public lookup page.

TODO: add one sentence on the Chapter demo and feedback.

## Deliverables and evidence

| # | Deliverable | Acceptance criterion | Evidence | Status |
|---|---|---|---|---|
| W1 | Repository and stack | Public repo; one build and one test command | [Repo](https://github.com/payeecheck/payeecheck), [README](https://github.com/payeecheck/payeecheck/blob/main/README.md), [CI runs](https://github.com/payeecheck/payeecheck/actions) | Done |
| D1a | Verified directory from `stellar.toml` with a two-way `home_domain` check | ≥20 verified addresses from ≥10 domains, each with a stored proof | [directory.json](https://github.com/payeecheck/payeecheck/blob/main/evidence/directory.json): 69 addresses from 33 domains. Production copy: TODO `https://<domain>/v1/directory` | Done |
| D1b | SEP-10 self-registration with domain proof (toml or DNS TXT) | A test business registers and shows as verified; a bad signature and a missing proof are rejected | Tests in [sep10.test.ts](https://github.com/payeecheck/payeecheck/blob/main/src/sep10.test.ts) and [server.test.ts](https://github.com/payeecheck/payeecheck/blob/main/src/server.test.ts). Live demo on `demo-biz.<domain>`: TODO video timestamp | TODO |
| D1c | Change history and daily re-check | An address removed from a toml loses verified status; history shows timestamps | Tests in [recheck.test.ts](https://github.com/payeecheck/payeecheck/blob/main/src/recheck.test.ts). Server log `recheck.completed`: TODO paste the line | TODO |
| D2a | Check engine | One passing test each for verified, recently changed, unknown and invalid | [check.test.ts](https://github.com/payeecheck/payeecheck/blob/main/src/check.test.ts) | Done |
| D2b | Address-poisoning detection | A lookalike test passes; a staged testnet attack triggers the warning | [poisoning.json](https://github.com/payeecheck/payeecheck/blob/main/evidence/poisoning.json). Testnet transactions: [victim pays payee](https://stellar.expert/explorer/testnet/tx/80c0a0ca621f78452a1e458493fc3c889cc73c0614e3cdfc084a4ac86965073e), [tiny payment from the lookalike](https://stellar.expert/explorer/testnet/tx/b95200a261d109629d29598cc8814fe9b01aba2d035270f56eef7330c38a8f31) | Done |
| D3a | Public REST API, docs and batch endpoint | On a public URL, the single check returns org and domain; a 3-row batch returns 3 results; docs published | TODO `https://<domain>/docs` and [smoke.json](https://github.com/payeecheck/payeecheck/blob/main/evidence/smoke.json) (see below). Batch input: [payout-3rows.csv](https://github.com/payeecheck/payeecheck/blob/main/evidence/payout-3rows.csv) | TODO |
| D3b | Embeddable widget and demo wallet (Freighter signing) | A verified address shows org and domain; a lookalike shows the warning before signing; screen-recorded | Screenshots: [verified](https://github.com/payeecheck/payeecheck/blob/main/evidence/d3b-widget-verified.png), [warning](https://github.com/payeecheck/payeecheck/blob/main/evidence/d3b-widget-warning.png). Video: TODO timestamp | TODO |
| D3c | Public lookup page | Live URL; the page and the API agree for verified, lookalike and unknown | TODO `https://<domain>/?address=...` and [smoke.json](https://github.com/payeecheck/payeecheck/blob/main/evidence/smoke.json) (see below) | TODO |
| Infra | Hosting, database, domain, deploy | API and lookup page on the domain; the re-check has run once on the server | [deploy/](https://github.com/payeecheck/payeecheck/tree/main/deploy). TODO domain, [smoke.json](https://github.com/payeecheck/payeecheck/blob/main/evidence/smoke.json) (see below) and log line | TODO |
| Evidence | Demo, feedback, setup guide, video, report | Feedback from ≥3 users; this report sent to the Chapter Lead | [Setup guide](https://github.com/payeecheck/payeecheck/blob/main/docs/setup.md), [demo script](https://github.com/payeecheck/payeecheck/blob/main/docs/demo-script.md), this report | TODO |

D3a, D3c and Infra: after deploy, run `npm run build && node dist/scripts/smoke.js https://<domain>` from the repo root. It checks each criterion, prints PASS or FAIL with what it saw, and writes `evidence/smoke.json`; commit that file once every check passes.

## Documentation

- [Architecture](https://github.com/payeecheck/payeecheck/blob/main/docs/architecture.md), [database](https://github.com/payeecheck/payeecheck/blob/main/docs/database.md), [flows](https://github.com/payeecheck/payeecheck/blob/main/docs/flows.md), [logging](https://github.com/payeecheck/payeecheck/blob/main/docs/logging.md)
- API reference: TODO `https://<domain>/docs` (source: [public/docs.html](https://github.com/payeecheck/payeecheck/blob/main/public/docs.html), [openapi.json](https://github.com/payeecheck/payeecheck/blob/main/public/openapi.json))

## Chapter demo and feedback

- **Session:** TODO date, Vietnam Chapter (lead: Tiffany Hoang), TODO number of attendees.
- **Respondents:** TODO (≥3; name, company, role).
- **Usefulness (1 to 5):** TODO average, with quotes.
- **Most valued warning:** TODO.
- **Blockers to adoption:** TODO.

## Budget

| Line | Planned | Spent |
|---|---|---|
| Infrastructure, docs and demo | $500 | TODO (domain, VPS) |

## Known limits and next steps

- The directory covers anchors and issuers that publish `stellar.toml`. Other businesses join through SEP-10 registration.
- The lookalike check uses the sender's last 90 days of payment history, up to 1,000 records.
- TODO: next steps agreed after the feedback (month-1 GTM: public lookup tool; months 2–3: invite SCF-funded teams to verify).
