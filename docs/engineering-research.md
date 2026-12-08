# Research: how large engineering organisations define code standards

Collected 2026-12-08 as input to [engineering-standard.md](engineering-standard.md). Every item links to the page it came from. Items marked **[unverified]** come from secondary sources only.

## 1. Defining and enforcing a standard

| Practice | Why | Source |
|---|---|---|
| Approve a change once it clearly improves code health, even if it is not perfect. Prefix optional polish with "Nit:". | Reviews aim at continuous improvement. Perfectionism stalls delivery. | [Google eng-practices: the standard of code review](https://google.github.io/eng-practices/review/reviewer/standard.html) |
| The style guide decides style. Anything it does not cover follows the surrounding code. | Ends style arguments in review. | same |
| Small changes: about 100 lines is reasonable, 1000 is usually too large. Keep a refactor separate from a behaviour change, and put tests in the same change. | Reviewed faster and better, and easier to roll back. | [Google: small CLs](https://google.github.io/eng-practices/review/developer/small-cls.html) |
| Enforce a rule with a tool when one can check it. Every file must pass type checking. | "If it's possible to implement your rule as an automated check that is often a good sign." | [Google TypeScript style guide](https://google.github.io/styleguide/tsguide.html) |
| TypeScript: no default exports, no `namespace`, no `const enum`, throw only `Error` objects, `unknown` instead of `any`. | Each rule removes a choice and a class of bugs. | same |
| Use `unknown` rather than `any`. Prefer unions and optional parameters over overloads. | `any` turns type checking off. | [TS handbook: do's and don'ts](https://www.typescriptlang.org/docs/handbook/declaration-files/do-s-and-don-ts.html) |
| Ship each guideline as a lint rule (the guide and `eslint-config-airbnb` are one artefact). | A rule that only exists as prose drifts. | [Airbnb JavaScript style guide](https://github.com/airbnb/javascript) |
| At least one reviewer who is not the author, plus a green build, before merge. An approval resets if the code changes after it. | Peer review and green build are policy, not habit. | [Atlassian engineering handbook](https://www.atlassian.com/blog/atlassian-engineering/handbook) |
| Keep review guidelines in the repo next to the code they cover. An AI reviewer loads only the guidelines that match the changed files. "Write the guidelines before the prompts." | Vague guidelines produce review comments people learn to ignore. Directly relevant to AI coding agents. | [Atlassian: two-agent code review in a monorepo](https://www.atlassian.com/blog/bitbucket/how-we-accelerated-code-review-in-a-large-monorepo-with-two-agents-in-agentic-pipelines) |

## 2. Architecture and abstraction

| Practice | Why | Source |
|---|---|---|
| Ports and adapters: the core talks to the outside world only through ports. "Create your application to work without either a UI or a database." | Tests drive the app the same way real callers do. | [Cockburn: hexagonal architecture](https://alistair.cockburn.us/hexagonal-architecture/) |
| Dependency rule: "source code dependencies can only point inwards". From the inside out: entities, use cases, adapters, frameworks. | Business rules survive a change of database or framework. | [Martin: the clean architecture](https://blog.cleancoder.com/uncle-bob/2012/08/13/the-clean-architecture.html) |
| Functional core, imperative shell: put branching logic in pure functions with no I/O, and keep the I/O in a thin shell with few branches. **[unverified]** | The core is unit tested without mocks. | [Bernhardt](https://www.destroyallsoftware.com/screencasts/catalog/functional-core-imperative-shell) |
| Modular monolith: one deployable app, organised by business domain. Each component has a public API and owns its data, and CI flags calls that go around it. Avoid heavy architecture up front. | Microservices cost infrastructure, network latency and painful cross-service refactors. | [Shopify engineering](https://shopify.engineering/deconstructing-monolith-designing-software-maximizes-developer-productivity) |
| Deep modules: "simple APIs are more important than a simple implementation". Avoid "classitis", many thin classes that hide nothing. | Each interface is a cost every caller pays. | [Ousterhout, A Philosophy of Software Design](https://web.stanford.edu/~ouster/cgi-bin/cs190-spring16/lecture.php?topic=modularDesign) |
| Rule of three: copy once, abstract on the third occurrence. | By then you know which abstraction is right. | [Rule of three](https://en.wikipedia.org/wiki/Rule_of_three_(computer_programming)) |
| API errors: a stable machine-readable `code` that clients branch on, a human `message`, and the bad `param`. Conventional 4xx/5xx statuses, 409 for conflicts, 429 with backoff. | Clients never parse message text. | [Stripe errors](https://docs.stripe.com/api/errors), [Google AIP-193](https://google.aip.dev/193) |
| A significant design goes through a written RFC. Principles include "keep it simple", "design for failure", "make trade-offs explicit" and "there are no safe networks". | Decisions are recorded before code exists. | [Atlassian engineering handbook](https://www.atlassian.com/blog/atlassian-engineering/handbook) |

## 3. Reliability and operations

| Practice | Why | Source |
|---|---|---|
| Structured logs with a stable schema, carrying trace and span IDs. | Logs can be validated and joined to traces. | [OpenTelemetry: logs](https://opentelemetry.io/docs/concepts/signals/logs/) |
| Logs are an event stream on stdout or stderr. The app never routes or stores them. | The platform owns log routing. | [12-factor: logs](https://12factor.net/logs) |
| Configuration lives in environment variables, separate from code. | Test: the repo could be open-sourced without leaking a credential. | [12-factor: config](https://12factor.net/config) |
| Every remote call has a timeout. Retry at one layer only, capped, with exponential backoff and jitter. | Three retries at each of five layers multiplies load on a failing database 243 times. | [AWS: timeouts, retries and backoff](https://builder.aws.com/content/3EumjoZascWd1oZiEgL8ORlv3qE/timeouts-retries-and-backoff-with-jitter) |
| A write API accepts a client idempotency key, stores the first response and replays it. The same key with different parameters is an error. | Retries become safe. | [Stripe idempotent requests](https://docs.stripe.com/api/idempotent_requests), [AWS builders' library](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/) |
| Test sizes: a small test runs in one process with no network, disk or sleep. A medium test may use localhost. A large test can span machines. Rough split 80 / 15 / 5. | Fast and deterministic tests get run. | [Software Engineering at Google, ch. 11](https://abseil.io/resources/swe-book/html/ch11.html) |
| Separate deploy from release with feature flags. Delete a flag once the feature is at 100%. Check a flag in as few places as possible. | A kill switch with no rollback, and no flag debt. | [Atlassian: feature flagging tips](https://www.atlassian.com/blog/development/tips-for-feature-flagging), [Fowler: feature toggles](https://martinfowler.com/articles/feature-toggles.html) |
| Trunk-based development: branches live hours, not days. Merge to trunk at least daily, with no code freezes. | DORA links these practices to better delivery and operational performance. | [DORA](https://dora.dev/capabilities/trunk-based-development/), [trunkbaseddevelopment.com](https://trunkbaseddevelopment.com/) |
| Progressive rollout (canary or blue/green). Keep a schema compatible with both the old and the new code during a change. | Reduces the blast radius. | [Atlassian engineering handbook](https://www.atlassian.com/blog/atlassian-engineering/handbook) |

## 4. Patterns from a production TypeScript backend team (hipages)

Generalised from a mature in-house NestJS backend standard. Only the principles are given here, not internal names or code.

- **Queries read, commands act.** A read has no side effects. A handler never dispatches another command or query; shared logic goes into a plain service.
- **Handlers orchestrate, models decide.** Load the model, call its methods, save it, then publish the result. The rules live in the model, not in the handler or the controller.
- **Expected failures are values.** A use case returns a `Result` (ok / error) with a typed error that carries an HTTP status and a `retriable` flag. Exceptions are only for the unexpected, such as infrastructure down or programmer error. HTTP errors are created only at the controller boundary.
- **Repositories speak domain models.** Database rows never leave the persistence layer.
- **Every schema change is a migration.** No automatic schema sync outside a throwaway local DB.
- **Only config files read `process.env`.** Everything else receives typed config.
- **Outbound HTTP goes through one client module per API.** It maps external types to the service's own types.
- **Consumers are idempotent.** A redelivered message gives the same result.
- **Log the key steps of a flow, not every step.** Traces show the rest.
- **One integration test per use case through its real entry point,** plus unit tests for models and pure logic. Handler unit tests only for branches the integration test cannot reach cheaply.
- **File names are `<name>.<kind>.ts`** in kebab-case (`close-job.handler.ts`, `job-not-found.error.ts`).
- **Tooling is fixed by the team** (linter, formatter, test runner). Nobody adds a second toolchain.
- **Agent context files** (`CLAUDE.md`): short (under 200–300 lines) and in the order WHAT / WHY / HOW. Exact commands come first. Non-negotiables are prefixed `IMPORTANT:`. Deep material goes in `docs/` behind "read X when Y" triggers. Lint and format rules belong in config, not prose.

## Consensus

1. Automate style and formatting. Prose covers only what a tool cannot check.
2. Small changes, with their tests in the same change.
3. A reviewer who is not the author, plus a green build, before merge.
4. No `any`. Throw only `Error`.
5. Stable machine-readable error codes, separate from the message.
6. Idempotent writes, timeouts on every remote call, and retries at one layer with backoff.
7. Short-lived branches, and deploy separated from release.
8. Keep the core free of I/O so it can be tested without mocks.

## Where sources disagree, and the choice made here

| Question | Positions | Choice for a 2–5 person team |
|---|---|---|
| How many layers | Clean Architecture prescribes four. Ousterhout and Shopify warn against thin layers and heavy up-front architecture. | Two: a pure core and an I/O shell. Add layers when a real second adapter appears. |
| `null` or `undefined` | The TS compiler team says never `null`. Google allows `null`. | `undefined` for "absent". `null` only where an external format requires it (JSON, SQL). |
| Error shape | Stripe: flat `type`/`code`. Google: canonical code plus `reason`. | `{ "error": { "code", "message" } }`, extended with `param` when useful. |
| Result type or exceptions | The in-house standard uses `Result` everywhere. Most public guides are silent. | A discriminated union for expected outcomes in the core. No library until three modules need one. |
