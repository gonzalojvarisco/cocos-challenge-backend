# Portfolio technical review

- **Date:** 2026-12-08
- **Reviewed state:** `main` at `69a92d5`, with a clean working tree. Portfolio commits: `dfe3607`, `d37f45b`, `09534b5`, `09ebbfd`, `69a92d5`.
- **Status:** Report approved. No blocking findings. PF-01 and PF-02 deferred, PF-03 and PF-04 resolved at the close of the feature, PF-05 accepted. Update of 2026-12-09: PF-01 resolved for `orders.price` by order submission (`6c14338`); its `marketdata.close` part stays deferred to Phase 3. Update of 2026-12-10: the scope of PF-02 includes the order cancellation responses ([cancel-order-review.md](cancel-order-review.md)); it stays deferred to Phase 3. Later update of 2026-12-10: PF-02 resolved in Phase 3 (`4df5c5d`), and the `marketdata.close` part of PF-01 accepted as a limitation ([hardening plan](../specs/hardening/plan.md)).

This document is the single source of the review's findings. Other documents point here instead of repeating them. A deferred finding is checked in the step its "Resolution" names, and its status is updated here when it is resolved.

## Scope and method

**In scope:** the portfolio feature (`/engineering-review portfolio`), checked against [spec.md](../specs/portfolio/spec.md) and [plan.md](../specs/portfolio/plan.md):
- domain (`shared`, `order`, `instrument`, `account`, `portfolio`), use case, ports, Drizzle repositories, read transaction runner, HTTP schema, presenters, controller, route and composition root;
- their unit, integration and functional tests;
- FR-1.1 to FR-1.9, NFR-4, NFR-9, the INV-P invariants, ADR 0002, ADR 0004, ADR 0005 §4, ADR 0006 and ADR 0008;
- the Foundation findings that apply to the feature ([foundation-review.md](foundation-review.md)).

**Out of scope:** features not implemented yet (search, order submission and cancellation), the approved exclusions (authentication) and the Neon database.

**Method:** reading the real code, then reproducing every suspected defect on a disposable copy of the repository, against a temporary PostgreSQL 18 container (Testcontainers):
- `npm run verify` on the copy of `69a92d5`;
- a temporary test, never added to the repository, that writes `NaN` and `Infinity` through the migrated schema and reads the portfolio, and inspects the response headers and a conditional GET.

Severity scale: Critical, High, Medium, Low, Informational.

## Findings

| Id | Title | Category | Severity | Resolution | Status |
|---|---|---|---|---|---|
| PF-01 | `CHECK (price > 0)` admits `NaN`; such an order makes the user's portfolio fail with 500 permanently | Persistence, data integrity | Low | Order submission: its migrations, with TEST-02 and the update of ADR 0006. The `marketdata.close` constraint: Phase 3, with D38 | `orders.price`: resolved in `6c14338`. `marketdata.close`: accepted limitation |
| PF-02 | Responses with financial data carry no `Cache-Control`, and carry a weak `ETag` | Security (OWASP API8) | Low | Phase 3, as a cross-cutting HTTP security decision; its scope includes the order submission responses (SO-04) and the order cancellation responses | Resolved in `4df5c5d` |
| PF-03 | Stale status lines in the spec and the plan | Documentation | Low | Close of the portfolio feature | Resolved |
| PF-04 | The functional test of AC-PF-27 reaches the 500 through `cashBalance`, not `marketValue` | Testing | Informational | Close of the portfolio feature: test names or comments only | Resolved |
| PF-05 | Residual risk in the price lookup of `GetPortfolio` | Code | Informational | None | Accepted |

### PF-01 — `CHECK (price > 0)` admits `NaN`

- **Location:** ADR 0006 (`orders_price_check`); the comment on `InvalidStoredDataError` in `src/infrastructure/persistence/repositories/drizzle-order-repository.ts`, which says "The ADR 0006 constraints prevent it".
- **Evidence (reproduced on PostgreSQL 18 with the migrated schema):**
  - the constraint is `CHECK ((price > (0)::numeric))`, and `INSERT INTO orders (…, price, …) VALUES (…, 'NaN', …)` is accepted: PostgreSQL orders `NaN` above every number, so `NaN > 0` is true;
  - after that insert, `GET /users/{userId}/portfolio` answers `500 internal-error`: `Money.parse` rejects `NaN`, as plan section 7 requires;
  - `marketdata.close = 'NaN'` is accepted as well; `'Infinity'::numeric(10,2)` is rejected (`22003`).
- **Affected:** INV-O1, ADR 0006; the `CHECK (close > 0)` planned for Phase 3 (D38) would have the same gap.
- **Impact:** the portfolio never produces a wrong figure; it fails closed. But a stored `NaN` makes that user's portfolio unavailable permanently, and the database does not prevent it, although the ADR and the comment say it does. Today only a direct write to the database can store it; order submission will receive JSON numbers, which cannot be `NaN`.
- **Recommended correction:** a migration that excludes `NaN`, for example `CHECK (price > 0 AND price <> 'NaN')` (PostgreSQL treats every `NaN` as equal); the same criterion for the future `close` constraint; correct the repository comment and record the limitation in ADR 0006.
- **Regression test:** in `test/integration/persistence/migrations.test.ts`, an insert with a `NaN` price fails with `23514`.
- **Decision:** Deferred. Resolved during order submission, with the migrations of that feature, TEST-02 and the update of ADR 0006. The `marketdata.close` constraint is evaluated in Phase 3, with D38.
- **Resolution (`orders.price`, order submission unit 2, `6c14338`):** migration `0003_orders_price_not_nan` redefines `orders_price_check` as `price > 0 AND price <> 'NaN'::numeric`, under the same name; the repository comment is corrected; ADR 0006 records the change. Tests: a `NaN` price, also spelled in lowercase and through an update, fails with `23514`; a database at `0002` holding a `NaN` price refuses `0003` and is left unchanged; one without it migrates with its data intact. The inspection script counts `NaN` prices before a migration. Reviewed again in the Verify step of order submission ([submit-order-review.md](submit-order-review.md)): the `orders.price` part stays resolved, and the `marketdata.close` part stays deferred to Phase 3. Not applied to Neon yet (Phase 3).
- **Decision on `marketdata.close` (Phase 3, 2026-12-10, [hardening plan](../specs/hardening/plan.md), section 2):** Accepted limitation. No constraint on `close` and no migration `0006`.
  - The code already fails closed: a `NaN` close is invalid stored data (`500`, never "no price"), and a NULL, zero or negative close means no price (D38). The test of SO-02 keeps that behavior ([submit-order-review.md](submit-order-review.md)).
  - `marketdata` is reference data written outside the API: a constraint could reject future loads. It would also need a new migration and a wider inspection of the provided database.
  - D38 and ADR 0006 carry the same note; the implemented behavior does not change.

### PF-02 — No `Cache-Control` on financial responses

- **Location:** `src/http/app.ts` (Express defaults).
- **Evidence (reproduced):** a portfolio response carries `ETag: W/"9e-…"` and no `Cache-Control`; a GET with `If-None-Match` set to that `ETag` answers `304`.
- **Affected:** ADR 0008 in a broad sense (financial data); read-after-write (D23, INV-P3) as the client sees it.
- **Impact:** RFC 9111 lets an intermediary cache a `200` response without directives heuristically, so it could store a portfolio, or serve it stale. The impact is low today: there is no authentication, and the service is published on `127.0.0.1` only. The `ETag` itself reveals no data.
- **Recommended correction:** a global middleware that sets `Cache-Control: no-store`, as OWASP recommends for sensitive responses, and a decision on whether to disable `etag`. It affects every endpoint and adds a header to the contracts, so it needs its own decision.
- **Regression test:** a functional test that requires `Cache-Control: no-store`.
- **Decision:** Deferred to Phase 3, as a cross-cutting HTTP security decision.
- **Scope extended by the order submission review (2026-12-09, SO-04 in [submit-order-review.md](submit-order-review.md)):** the decision also covers the responses of `POST /users/{userId}/orders`. The `201` carries financial content (the submitted order); the `409`, `422` and `503` are Problem Details with static content and no financial values. A `503` was reproduced with a weak `ETag` and no `Cache-Control`; by inspection, the other responses carry them too.
- **Scope extended by the order cancellation review (2026-12-10, [cancel-order-review.md](cancel-order-review.md)):** the decision also covers the responses of `POST /users/{userId}/orders/{orderId}/cancel`. The `200` carries financial content (the cancelled order, with its quantity and price); the `400`, `404`, `409` and `503` are Problem Details with static content and no financial values. By inspection, not reproduced: they are all sent through Express's `res.send` (the `200` through `res.json`), which adds the weak `ETag`, like the order submission responses.
- **Resolution (Phase 3, hardening plan, unit H1, 2026-12-10):** a global middleware, registered before the JSON parser, sets `Cache-Control: no-store` on every response, and `app.set('etag', false)` removes the `ETag`, so a request conditional on an entity tag (`If-None-Match`) is answered with the full response, not `304`. Only `If-None-Match: *` still gets a `304` with no body for an existing resource, as RFC 9110, section 13.1.2, prescribes; nothing is cached. The decision covers every endpoint, `/instruments` included, and every error, the JSON parser errors and the `404` of an unknown route included. Tests: `test/functional/http/response-caching.test.ts` (every kind of response, and the four endpoints on success and on error); in Postman, one assertion per folder. Commit `4df5c5d`; the evidence is in the [hardening plan](../specs/hardening/plan.md), section 9, H1.

### PF-03 — Stale status lines

- **Location:** `docs/specs/portfolio/spec.md`, line 3 ("Next step: Plan, which needs approval to start."); `docs/specs/portfolio/plan.md`, line 3 ("Next step: Implement, which needs approval to start.").
- **Evidence:** both were implemented and committed (`09ebbfd`); CLAUDE.md already names Verify as the next step.
- **Affected:** the CLAUDE.md rule that documents stay consistent with the code.
- **Impact:** misleading workflow status for a reader of those documents.
- **Recommended correction:** update only the status lines (for example, "Implemented (`09ebbfd`)"). No requirement changes.
- **Verification:** review of the diff.
- **Decision:** Approved for correction at the close of the portfolio feature.
- **Resolution:** Resolved. Both status lines now state that the feature is implemented (`09ebbfd`) and that Verify is completed, with a link to this report. No requirement, decision or acceptance criterion changed.

### PF-04 — AC-PF-27 end to end goes through `cashBalance`

- **Location:** the AC-PF-27 cases of `test/functional/portfolio/portfolio-precision.test.ts` and `test/functional/portfolio/portfolio-logging.test.ts`.
- **Evidence (by inspection, not executed):** with no `CASH_IN`, `totalValue` = cash balance + market value = −X + X = 0, which passes the check. The presenter checks `userId`, then `totalValue`, then `cashBalance`, which is −214748364678525163.53 and fails first. The test names attribute the 500 to the market value.
- **Impact:** the result the criterion requires (a generic 500) is verified end to end. The market-value path is covered by the presenter unit test, which uses a representable cash balance. Isolating it through the HTTP API does not seem feasible with `INT` sizes.
- **Recommended correction:** state it in the test names or comments, and point to the presenter unit test.
- **Decision:** Approved for correction, limited to test names or comments; no change to fixtures or logic.
- **Resolution:** Resolved. The precision test's name now attributes the 500 to an unrepresentable value, here the cash balance. Both tests explain in a comment why `cashBalance` is the first value refused, and point to the presenter unit test that verifies the market value. Fixtures, assertions and test logic are unchanged.

### PF-05 — Residual risk in the price lookup

- **Location:** `src/application/use-cases/get-portfolio.ts`, the `findLatestCloses` block.
- **Evidence:** the query and the completion of the `closes` map use the same variable, `listedIds`. If a future change edited only the query's argument, the omitted id would get `null` and the position would be reported as unpriced. During implementation, that mutation was detected by the functional tests with expected values (AC-PF-13, AC-PF-24, AC-PF-25, AC-PF-35).
- **Impact:** low: it needs an explicit code change, and the tests detect it.
- **Decision:** Accepted. The residual risk is covered by tests; no action.

## Foundation findings that apply

Tracked in [foundation-review.md](foundation-review.md), not repeated here, and not closed by this review:
- **PERS-02** (pool timeouts): stays Deferred. It affects the portfolio indirectly: when the pool is exhausted, a read waits without a limit.
- **PERS-03** (timestamps through raw `pool`): stays Deferred; the portfolio repositories avoid the risk.
- **VAL-01** (`z.object` drops unknown fields): decided for the portfolio endpoint only; open for the other endpoints.
- **ERR-02** (aborted requests not logged): unchanged.

## Reviewed without findings

- **Architecture:** dependencies point inward (enforced by lint and the architecture test); manual dependency injection in the composition root; ports expose only domain and application types; no speculative abstractions.
- **Transactions:** every query runs in one `REPEATABLE READ READ ONLY` snapshot, with no user lock (ADR 0005 §4); repositories exist only inside it, through a `TransactionBinding` that is closed when the transaction ends; the state is derived inside the snapshot and valued after it; at most four queries per read, none for an empty id list.
- **Financial correctness:** reconstruction in the order `datetime ASC, id ASC` (D35); A6, D2, D3, D5, D6, D31, D37, D38 and D39 as specified; exact arithmetic in cents and fractions; the return rounded once, HALF_UP to 2 decimals; every listed position needs an explicit price entry.
- **JSON numbers:** both conditions of the ADR 0002 implementation note; integers within `Number.MAX_SAFE_INTEGER`; never `-0`; all or nothing.
- **Validation and errors:** `userId` in canonical decimal from 1 to 2147483647 with a static message; the query string ignored; RFC 9457 errors with stable codes; unexpected errors answered with a generic 500.
- **Logging:** one access line with the route pattern only; unexpected errors logged with their type and stack frames, without messages or values (ADR 0008), verified on the real logger.
- **SQL injection:** every query is built with the Drizzle query builder and parameterized.

## Verification

- **`npm run verify`** on a disposable copy of `69a92d5`: type check, lint, format check, 554 tests in 34 files (unit, integration, functional) and build: all pass.
- **Reproductions:** PF-01 and PF-02, with the temporary test described in "Scope and method". The repository, the persistent volumes and the containers were left unchanged.
- **After the PF-03 and PF-04 corrections** (documentation and test comments only, no production code): `npm run verify` on the working tree, 554 tests in 34 files, and `git diff --check`: both pass. The references to PF-01 and PF-02 in `docs/architecture.md` (sections 14 and 16) point here.
- **Mutation testing, run during implementation (not repeated in this review),** on disposable copies with a control run first: 91 mutations, 90 detected. The one survivor, in the domain, is equivalent and was accepted. The detected ones include read committed isolation (AC-PF-36), a user lock in the read (AC-PF-37), valuation inside the transaction, empty-list queries, each condition of the JSON number check, the rounding of the return and amounts, and an omission in the price lookup.

## Limitations

- **Neon:** not exercised (forbidden until Phase 3); compatibility with its connection pooler is not verified.
- **Load and pool exhaustion:** not tested; see PERS-02.
- **Not executed:** `HEAD` requests; PF-04 was established by inspection.
- **Accepted risks:** the O(n) rebuild per read (ADR 0004) and the growth of fractions (ADR 0002).
