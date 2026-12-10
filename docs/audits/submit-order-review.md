# Submit Order technical review

- **Date:** 2026-12-09
- **Reviewed state:** `main` at `648278a`, with a clean working tree. Submit Order commits: `6dbd460`, `7e44354` (plan), `a67756b`, `6c14338`, `9809c4c`, `295077f`, `0f47bb1`, `9036c10`, `0be5e14`, `ac93a3d`, `c889276` (units 1–9), `c745815`, `648278a` (unit 10).
- **Status:** Report approved. No blocking findings. SO-01, SO-02 and SO-03 resolved during Verify, with tests only (`65ae0f4`); SO-04 deferred to Phase 3 with PF-02. No confirmed defect in production code. Update of 2026-12-10: the Postman folder ran (`a0b7bd1`), and the feature is closed. Later update of 2026-12-10: SO-04 resolved with PF-02 in Phase 3 (`4df5c5d`), and SO-02 kept as the guard of an invalid stored close ([hardening plan](../specs/hardening/plan.md)).

This document is the single source of the review's findings. Other documents point here instead of repeating them. A finding's status is updated here when it is resolved.

## Scope and method

**In scope:** the order submission feature (`/engineering-review submit-order`), checked against [spec.md](../specs/submit-order/spec.md), [plan.md](../specs/submit-order/plan.md) (including section 17) and [implementation.md](../specs/submit-order/implementation.md):
- domain (order evaluation, account state), the `SubmitOrder` use case and result validation, ports, Drizzle repositories, the transaction runner and `TransactionLifecycle`, the HTTP schema, controller, route, presenter and media type check, the error handler, logging and the composition root;
- migrations 0003 to 0005 and their tests;
- their unit, integration and functional tests;
- the requirements, acceptance criteria, invariants and concurrency and failure scenarios of the feature; ADR 0002, 0004, 0005, 0006, 0007 and 0008;
- the earlier findings that apply to the feature ([foundation-review.md](foundation-review.md), [portfolio-review.md](portfolio-review.md));
- regressions in the portfolio and search features.

**Out of scope:** order cancellation, Phase 3 tasks, the approved exclusions (authentication) and the Neon database. Approved trade-offs (API-01, D45, instrument search under pool exhaustion) were not treated as defects; none showed a risk different from the one evaluated.

**Method:** reading the real code, then reproducing suspected behaviors with temporary tests, never added to the repository, on a disposable copy of `648278a`, against a temporary PostgreSQL 18 container (Testcontainers). The repository, the persistent volumes and the existing containers were left unchanged.

Severity scale: Critical, High, Medium, Low, Informational.

## Findings

| Id | Title | Category | Severity | Resolution | Status |
|---|---|---|---|---|---|
| SO-01 | No test asserts that `503` responses carry no `Retry-After` | Testing | Low | During Verify: tests only | Resolved in `65ae0f4` |
| SO-02 | No regression test for a MARKET order whose latest `close` is `NaN` | Testing | Low | During Verify: tests only, linked to PF-01 (`marketdata.close`); reevaluated when the Phase 3 constraint is added | Resolved in `65ae0f4` |
| SO-03 | Some acceptance criteria ids are missing from the test names | Testing, traceability | Informational | During Verify: test titles only | Resolved in `65ae0f4` |
| SO-04 | The scope of PF-02 now includes the order responses | Security (OWASP API8) | Informational | Phase 3, as an extension of PF-02 | Resolved with PF-02 in `4df5c5d` |

### SO-01 — No test asserts the absence of `Retry-After`

- **Location:** the lock timeout `503` tests of `test/functional/orders/submit-order-concurrency.test.ts` (`SO-C1, SO-C3: a retry beyond the lock timeout is 503…`, two cases, and `AC-OR-29: a lock held beyond the lock timeout is 503…`), and the pool exhaustion test of `test/functional/orders/submit-order-failures.test.ts` (`with the only connection held, another user is 503…`). The first version of this report placed the lock timeout tests in `submit-order-idempotency.test.ts`; corrected when the finding was resolved.
- **Evidence:**
  - the contract states that `503` carries no `Retry-After` (spec, section 4, line 224; ADR 0005 §5; plan T5);
  - the `503` tests assert the status, the body, the logs and that nothing was persisted, but no header;
  - API-01 records the decision as "verified by inspection only" ([foundation-review.md](foundation-review.md), line 72; implementation.md, line 64);
  - **reproduced in this review (P2):** a real lock timeout `503` carries no `Retry-After`. Its headers are `connection`, `content-length`, `content-type`, `date`, `etag` and `x-request-id`.
- **Affected:** API-01 (ADR 0005 §5, plan T5).
- **Impact:** low. The current behavior is correct, but a later change (a middleware or a library) could add the header unnoticed. It is a retry hint and does not affect data integrity.
- **Recommended correction:** in the existing lock timeout and pool exhaustion tests, assert `expect(response.headers['retry-after']).toBeUndefined()`. No new helper.
- **Verification:** a disposable mutation that sets the header in the error handler must make the tests fail.
- **Decision:** Resolve during Verify.
- **Resolution:** Resolved. The three tests assert `expect(response.headers['retry-after']).toBeUndefined()` right after the body, covering the four `503` cases: `submit-order-concurrency.test.ts`, lines 692 (both `SO-C1, SO-C3` cases) and 727 (`AC-OR-29`); `submit-order-failures.test.ts`, line 256. The portfolio and Foundation `503` tests are out of scope and unchanged. Mutation M-SO-01, on a disposable copy, added `if (known.status === 503) res.set('Retry-After', '1');` in the error handler. The control run passed 33/33. The mutant failed exactly the four cases, each on the new assertion (`expected '1' to be undefined`), and the other 29 tests passed.

### SO-02 — No regression test for a `NaN` latest close

- **Location:** `src/infrastructure/persistence/repositories/drizzle-market-data-repository.ts`, line 30 (`Money.parse(row.close)` throws on `NaN`); `src/application/use-cases/submit-order.ts`, lines 180–188 (`executionPrice`); [ADR 0006](../adr/0006-baseline-schema-changes.md), line 124.
- **Evidence:**
  - ADR 0006 states that the order flows treat a `NaN` close as invalid stored data (`500`, never "no price");
  - no unit, integration or functional test seeds a `NaN` close. The `NaN` cases of `test/unit/application/submit-order.test.ts` (lines 936–985) cover ids and dates only;
  - **reproduced in this review (P1):** a MARKET order on an instrument whose latest close is `NaN` answers `500 internal-error` and persists nothing, while a LIMIT order on the same instrument answers `201` with status `NEW`.
- **Affected:** ADR 0006 (`marketdata.close`); the separation between financial rejections and technical failures.
- **Impact:** low. The database admits a `NaN` close until the Phase 3 constraint (D38). A refactoring that read an invalid close as `null` would turn the `500` into `422 price-unavailable`, or the reverse, and no test would fail.
- **Recommended correction:** a functional test that seeds a `NaN` close and asserts that the MARKET order answers `500 internal-error` and persists neither an order nor an identity, and that a LIMIT order on the same instrument answers `201`. It reproduces P1 with no new mechanism.
- **Verification:** a disposable mutation that maps a `NaN` close to `null` in the repository must make the test fail.
- **Decision:** Resolve during Verify, linked to PF-01 (`marketdata.close`, [portfolio-review.md](portfolio-review.md)). Once the Phase 3 constraint excludes `NaN` from `close`, the test can no longer seed one: reevaluate it then (remove it, or move the guarantee to the migration tests).
- **Resolution:** Resolved. A functional test in `test/functional/orders/submit-order-values.test.ts`, line 531, block `invalid stored data (ADR 0006; PF-01, SO-02)`, against PostgreSQL 18 with the existing helpers. The account has 1000 pesos of cash, and the instrument's latest close is `NaN`.
  - The MARKET order answers `500` with the exact generic body.
  - Read from an independent connection, the order and identity counts and the user's stored orders are unchanged.
  - The whole portfolio body is unchanged.
  - A LIMIT BUY of 1 at 10 with the same idempotency key answers `201 NEW`, which shows the failed attempt consumed no identity. It adds exactly one order and one identity, and the portfolio shows `reservedCash` 10 and `availableCash` 990.

  A comment links the test to PF-01 and its Phase 3 reevaluation. Mutation M-SO-02, on a disposable copy, mapped a `'NaN'` close to `null` in `findLatestCloses`. The control run passed 28/28. The mutant failed only the new test, on `expected 422 to be 500`, and the other 27 tests passed.
- **Reevaluation (Phase 3, 2026-12-10):** no constraint on `close` is added: the `marketdata.close` part of PF-01 is an accepted limitation ([portfolio-review.md](portfolio-review.md)). The test stays, as the guard that an invalid stored close answers `500`.

### SO-03 — Acceptance criteria ids missing from test names

- **Location:** `test/functional/orders/submit-order-concurrency.test.ts`, lines 244 (CS-01), 274 (CS-02) and 498 (CS-17); `test/functional/orders/submit-order-failures.test.ts`, line 160 (CS-10); implementation.md, lines 182–199.
- **Evidence:**
  - CLAUDE.md asks to reference the acceptance criteria ids in test names;
  - AC-NF-01, AC-NF-02, AC-NF-04 and AC-OR-36 are covered by the CS-01, CS-02, CS-10 and CS-17 tests, but those ids appear only in the mapping of implementation.md, not in `test/`;
  - AC-NF-06 ([requirements.md](../requirements.md), line 233) is an aggregate criterion (every `CS-*` passes); no single test needs to name it.
- **Impact:** none on behavior. Tracing a criterion to its test requires going through implementation.md.
- **Recommended correction:** add the ids to the existing titles: `CS-01 / AC-NF-01`, `CS-02 / AC-NF-02`, the CS-10 `describe` with `AC-NF-04`, and `CS-17 / AC-OR-36`. Titles only; no assertion, fixture or logic changes.
- **Verification:** each id is found in `test/`; the suites pass with the same number of tests.
- **Decision:** Resolve during Verify, with the proposed renames.
- **Resolution:** Resolved. The four titles now read `CS-01, AC-NF-01: …`, `CS-02, AC-NF-02: …`, `CS-17, AC-OR-36: …` and `atomicity: … (CS-10, AC-OR-37, AC-NF-04)`. The separator is a comma, the style of the existing titles, instead of the slash first proposed. Titles only: data, fixtures, assertions and logic are unchanged, and AC-NF-06 is not added. Each id is found once in `test/`.

### SO-04 — PF-02 extends to the order responses

- **Location:** `src/http/app.ts` (Express defaults), as in PF-02.
- **Evidence:**
  - **reproduced in this review (P2):** a `503` order response carries a weak `ETag` and no `Cache-Control`;
  - **by inspection, not reproduced:** Express generates the `ETag` in `res.send` for any method, so the `201`, `409` and `422` order responses carry it as well. Conditional requests (`304`) apply to `GET` and `HEAD` only.
- **Content of each response:**
  - `201`: financial content. The submitted order: ids, side, type, status, quantity, price and datetime (`src/http/presenters/order-presenter.ts`);
  - `409`, `422` and `503`: RFC 9457 Problem Details with `type`, `title`, `status`, a stable `code` and, for client errors, a static `detail` (`src/http/problem-details.ts`, `src/http/middlewares/error-handler.ts`). They carry no financial values; for them the open question is the header contract, not data exposure.
- **Affected:** PF-02; ADR 0008 in a broad sense.
- **Impact:** low. Responses to `POST` are not stored by shared caches by default, there is no authentication, and the service is published on `127.0.0.1` only. Not a new finding: it widens the scope of the PF-02 decision.
- **Recommended correction:** the PF-02 decision (`Cache-Control: no-store` and whether to keep `etag`) covers the order responses too.
- **Decision:** Deferred to Phase 3, as an extension of the scope of PF-02, recorded in [portfolio-review.md](portfolio-review.md).
- **Resolution (Phase 3, `4df5c5d`):** resolved with PF-02; the order submission responses carry `Cache-Control: no-store` and no `ETag`, whatever their status. Recorded in [portfolio-review.md](portfolio-review.md), PF-02.

## Earlier findings that apply

Tracked in [foundation-review.md](foundation-review.md) and [portfolio-review.md](portfolio-review.md), not repeated here. Reviewed again in this step; their statuses do not change:

| Id | Status after this review | Evidence |
|---|---|---|
| SEC-01 | Stays resolved | By inspection: the error serializer keeps only an allowlist (type, code, constraint, the `ApplicationError` message, stack frames and the cause chain). The functional test `a 23505 on the identity is a 500 that logs code and constraint, never the key or the detail` (`test/functional/orders/submit-order-logging.test.ts`, line 154) runs on the real logger and asserts that the code and constraint are logged, and that the idempotency key, the price and the database detail are not. |
| VAL-01 | Resolved for order submission; stays Deferred for the cancellation endpoint | By inspection: the request schema uses `strictObject`; unknown fields, `__proto__` and `constructor` are refused by tests, with a static error that never echoes them. |
| VAL-02 | Stays resolved | By inspection: `formatSubmitOrderPath` maps error paths through an allowlist, with `body` as the root marker; the access log records the route pattern only. |
| PERS-02 | Stays resolved for application transactions | By inspection: `connectionTimeoutMillis`, `idle_in_transaction_session_timeout`, the pool `error` listener and `TransactionLifecycle`; covered by the pool exhaustion and lifecycle tests. Instrument search still answers `500` under pool exhaustion: **reproduced in this review (P3)**, the documented Phase 3 limitation, unchanged. |
| PERS-03 | Stays resolved | Direct evidence: the regression test `PERS-03: datetime under a non-UTC process time zone` (`test/integration/persistence/order-submission-repository.test.ts`, lines 359–392) runs under `TZ=America/Argentina/Buenos_Aires`, checks that the zone is in effect, and asserts that the inserted order, the recorded submission and the stored `datetime::text` hold the same UTC instant. By inspection: `datetime` is written with `returning` and read only through Drizzle; the history query never selects it. |
| PERS-04 | Stays resolved | By inspection: `set_config('lock_timeout', $1, true)` with a bind parameter; a test shows the timeout does not outlive the transaction on a reused connection. |
| TEST-02 | Stays resolved | Two kinds of tests in `test/integration/persistence/migrations.test.ts`. **Structural** (lines 306–324): for every table of `schema.ts`, the constraints by name and kind, and the indexes that back no constraint by name. They detect drift between `schema.ts` and the migrations, but not a changed definition under the same name. **Behavioral**, which verify that definition: a `NaN` price, also in lowercase and through an `UPDATE`, fails with `23514` (lines 378–395); migration 0003 changes the check definition, keeps the data of a clean database, and refuses a database holding a `NaN` price, changing nothing (lines 482–536); a `NaN` amount in `order_submissions` fails with `23514` on `order_submissions_amount_check` (lines 716–727). |
| PF-01 | `orders.price`: stays resolved (`6c14338`). `marketdata.close`: stays Deferred to Phase 3 | The behavioral tests above. P1 shows that the order flow fails closed on a `NaN` close; the SO-02 resolution adds its regression test. |
| API-01 | Stays resolved (decision) | P2 confirms the behavior; the SO-01 resolution adds the missing assertion. |

## Reviewed without findings

- **Financial correctness:** D30 as specified. A BUY needs `availableCash − size × price ≥ 0`, a SELL `availableShares − size ≥ 0`. MARKET orders end `FILLED` and LIMIT orders `NEW`, otherwise `REJECTED`. NEW BUYs reserve cash and NEW SELLs reserve shares (`deriveAccountState`). Amount mode truncates `amount / price` and refuses a zero quantity. Exact arithmetic in cents and fractions; the price is never rounded.
- **Concurrency and atomicity:** the user is locked first (`SELECT … FOR UPDATE`, READ COMMITTED, ADR 0005), and every read, validation and write shares that transaction. The lock timeout is set before the lock.
- **Idempotency:** the identity is read first, under the user lock. Same contents: a replay with `originalStatus`. Different contents: `409`. Mode, LIMIT price in cents, instrument, side and type are compared (ADR 0007).
- **Transaction lifecycle:** explicit `BEGIN`, `COMMIT` and `ROLLBACK`. `503` only when no connection was obtained, or for `55P03` and `40P01` after a confirmed rollback. A commit-phase failure is always `500` (ADR 0005 §6, D45).
- **HTTP contract and error precedence:** `415` → `400` → `404` user → `409` → `404` instrument → `422` cash instrument → `422` price unavailable → `422` quantity → `201`. RFC 9457 errors with stable codes and static messages.
- **Validation and security:** path, header and body are validated together. The idempotency key goes through `headersDistinct`, so exactly one value is accepted. A body limit of 10 kB with strict JSON. Every query is built with Drizzle and parameterized.
- **Architecture:** dependencies point inward (lint and the architecture test). Manual dependency injection. The test-only `decorateTransactionRunner` option of the composition root is not used by `src/main.ts`.
- **Regressions:** none found in portfolio (which shares `TransactionLifecycle` and whose availability tests cover the NEW reservations) or in search.
- **Coverage:** every edge case in spec section 8 and every concurrency and failure scenario of the feature has a test (implementation.md, section 6).

## Verification

**Reproduced in this review,** with temporary tests on a disposable copy of `648278a` against PostgreSQL 18:
- **P1:** a MARKET order whose latest close is `NaN` answers `500 internal-error` and persists nothing; a LIMIT order on the same instrument answers `201 NEW` (SO-02).
- **P2:** a real lock timeout `503` carries no `Retry-After`, and does carry a weak `ETag` (SO-01, SO-04).
- **P3:** instrument search, with the only pooled connection held, answers `500` after about 328 ms, logged as `DrizzleQueryError` with a cause and no code (the documented Phase 3 limitation).

**By inspection only:** everything under "Earlier findings that apply" and "Reviewed without findings" that is not P1–P3. Also the `ETag` on the `201`, `409` and `422` responses (SO-04).

**Historical runs (Implement, not repeated in this review):**
- `npm run verify` passed at the end of every unit, last with 1270 tests in Unit 10. When the review ran, no production code or test had changed since.
- The mutations, verifications V1–V9 and stability runs are recorded in [implementation.md](../specs/submit-order/implementation.md).

**Not executed during the review:**
- `npm run verify`, because nothing had changed since the last run.
- The Neon database (forbidden until Phase 3).
- The Postman collection, which requires its own approval.

**After the SO-01, SO-02 and SO-03 corrections** (tests and this document only, no production code):
- the three affected functional suites passed, 61 tests;
- mutations M-SO-01 and M-SO-02 ran on disposable copies inside temporary containers, each after a passing control run (see each resolution);
- `npm run verify` on the working tree passed: type check, lint, format check, 1271 tests in 63 files and build;
- `git diff --check` was clean;
- the leftover Testcontainers resources were removed, and the persistent volumes and existing containers were left unchanged.

## Limitations

- **Neon:** not exercised; the transaction lifecycle against its pooler is not verified (Phase 3).
- **Postman:** the "Submit Order" folder was added and run after the review (`a0b7bd1`): two Collection Runner runs of the whole collection, 65/65 tests each, against a disposable local stack (README, "Postman collection"). It does not exercise `503` or `500`.
- **Accepted risks and Phase 3 items, unchanged:**
  - instrument search under pool exhaustion (`500`, not `503`);
  - pool timeouts are logged without a code;
  - `statement_timeout`;
  - the `marketdata.close` constraint (PF-01, D38);
  - PF-02, now including SO-04;
  - the Foundation findings deferred to their own steps.
- **Implementation limitations:** recorded in implementation.md, section 7; not repeated here.

## Pending

- None for this review. SO-04 stays deferred to Phase 3 within PF-02, and the SO-02 test is reevaluated with the `marketdata.close` constraint (PF-01).
