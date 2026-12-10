# Cancel Order technical review

- **Date:** 2026-12-10
- **Reviewed state:** `main` at `435f981`, with a clean working tree. Cancel Order commits: `edc9d86` (specification), `1640eb3` (plan), `7d6c5f2`, `937509e`, `435f981` (units 1–3); `78d6c15` and `cd64e07` update `CLAUDE.md` only.
- **Status:** Report approved. No blocking findings. No Critical, High, Medium or Low findings. CN-01 (Informational) is accepted as a documented limitation, documented in the spec at the close of the feature. No defect in production code. Update of 2026-12-10: the Postman folder ran (`3c7a55b`), VAL-01 was closed in foundation-review.md, and the feature is closed. Later update of 2026-12-10: PF-02, including the cancellation responses, resolved in Phase 3 (`4df5c5d`, [portfolio-review.md](portfolio-review.md)); CN-01 stays an accepted limitation.

This document is the single source of the review's findings. Other documents point here instead of repeating them. A finding's status is updated here when it is resolved.

## Scope and method

**In scope:** the order cancellation feature (`/engineering-review cancel-order`), checked against [spec.md](../specs/cancel-order/spec.md), [plan.md](../specs/cancel-order/plan.md) (including its verification record, section 12) and FR-4.1 to FR-4.5 of [requirements.md](../requirements.md):
- the production changes since `428168a`: 11 files, 452 lines added and 10 removed. They comprise:
  - the domain function `cancellationOutcome`;
  - the `OrderCancellationRepository` port and its Drizzle implementation;
  - the `CancelOrder` use case and `assertValidCancelledOrder`;
  - the HTTP schema, controller, route and presenter;
  - the composition root;
- the parts of the transaction runner and the error handler that this route relies on, unchanged by the feature;
- the `orders` column constraints and Drizzle's `timestamp` mapping, against the ranges of `assertValidCancelledOrder`;
- the feature's unit, integration and functional tests;
- the earlier findings that apply ([foundation-review.md](foundation-review.md), [portfolio-review.md](portfolio-review.md), [submit-order-review.md](submit-order-review.md));
- regressions in order submission, portfolio and search.

**Out of scope:**
- the cross-cutting components that the feature did not change, whose full audit is not repeated: the runner, `TransactionLifecycle`, the global parser, the error serializer;
- Phase 3 tasks and the approved exclusions (authentication and authorization, D46);
- the Neon database and the Postman collection.

**Method:** read-only. The real code was read and checked against the documents and against the evidence recorded during Implement. No suspicion required a reproduction, so no temporary test, disposable copy or container was used. The repository, the persistent volumes and the existing containers were left unchanged.

Severity scale: Critical, High, Medium, Low, Informational.

## Findings

| Id | Title | Category | Severity | Resolution | Status |
|---|---|---|---|---|---|
| CN-01 | The response `datetime` has millisecond resolution; the stored `timestamp` has microsecond precision | Persistence, API contract | Informational | Accepted as a documented limitation; documented in the spec, section 4, at the close of the feature. No change to code, schema or serialization | Accepted |

### CN-01 — Millisecond resolution of the response `datetime`

- **Location:**
  - `src/infrastructure/persistence/schema.ts`, line 51: `timestamp('datetime')`, with no precision;
  - `database/database.sql`, line 33: `datetime TIMESTAMP`;
  - `node_modules/drizzle-orm/pg-core/columns/timestamp.js`, lines 30–31: the driver's string is mapped to a JavaScript `Date`.
- **Evidence (by inspection, not reproduced):**
  - **Stored value:** a PostgreSQL `timestamp` without precision stores microseconds.
  - **Representation:** a JavaScript `Date` has millisecond resolution. Drizzle maps the stored value to a `Date`, and the response serializes it with `toISOString()`, so any sub-millisecond part is truncated in the response only.
  - **Where such values come from:** orders created through the API carry milliseconds (they are written from a `Date`), and the challenge seed carries whole seconds (for example `database/database.sql`, line 272). A sub-millisecond value could come from a write outside the API.
  - **The update:** the `UPDATE` writes only `status` (`drizzle-order-repository.ts`, line 134), so a cancellation never changes the stored `datetime`, whatever its precision. Mutation M-CN-07 (the `UPDATE` also sets `datetime`) was killed. The integration test `keeps the datetime returned at creation and the submission identity untouched` (`test/integration/persistence/order-cancellation-repository.test.ts`, line 233) covers the millisecond case (V4).
  - **The result check:** `assertValidCancelledOrder` (P5) compares the `datetime` read with the one returned by the `UPDATE`, both mapped the same way, so it cannot see a sub-millisecond difference. No code path in order cancellation writes `datetime`, so this blind spot carries no practical risk.
- **Affected:** spec, section 4 (`datetime`: "the creation time, unchanged"). It holds for the stored value; the response represents it to the millisecond.
- **Impact:** none for orders created through the API or for the seed. For a manually inserted row with sub-millisecond precision, the response `datetime` differs from the stored one by less than 1 ms, and the stored value is unchanged.
- **Decision:** accepted as a documented limitation. No change to code, schema or serialization. The optional regression test (a stored `datetime` with microseconds, checked through `datetime::text` after the cancellation) is not added.
- **Resolution:** documented in the spec, section 4 ("Successful response"), at the formal close of the feature. The spec distinguishes the precision stored by PostgreSQL (microseconds) from its representation through a JavaScript `Date` (milliseconds), and states that the cancellation never writes `datetime`. The finding stays Informational and Accepted.

## Earlier findings that apply

Tracked in [foundation-review.md](foundation-review.md), [portfolio-review.md](portfolio-review.md) and [submit-order-review.md](submit-order-review.md), not repeated here. Reviewed again in this step:

| Id | Status after this review | Evidence |
|---|---|---|
| VAL-01 | Implemented and verified for order cancellation (`937509e`). Its entry in foundation-review.md was closed at the close of the feature | `hasRequestContent` (`src/http/schemas/cancel-order-schemas.ts`, line 25) judges the body from the framing headers alone (P1). AC-CN-12 is covered by `cancel-order-contract` with raw requests and by `cancel-order-schemas`. V1–V3 were verified. Mutations M-CN-05 and M-CN-06 were killed; under M-CN-06, bodies such as `{}` and `text/plain` cancelled the order. |
| VAL-02 | Stays resolved | By inspection: `formatCancelOrderPath` (line 48) maps error paths through an allowlist (`userId`, `orderId`, otherwise `body`). The access log records the route pattern only, covered by the logs test of `cancel-order-contract`. |
| SEC-01 | Stays resolved | By inspection: the error serializer is unchanged. The new error classes (`InvalidCancelledOrderError`, `InvalidStoredDataError`) carry static messages, and the `404` and `409` responses carry a static `detail`. No request value is echoed (AC-CN-06). |
| PERS-03 | Stays resolved | By inspection: `datetime` is read only through Drizzle, with `select` in `findOwned` and `returning` in `cancel`, through the same column map. V4 and the integration test at line 233 show that the instant is equal across creation, read and cancellation. |
| API-01 | Stays resolved (decision); verified for this route | The two `503` tests of `test/functional/orders/cancel-order-failures.test.ts` assert `expect(refused.headers['retry-after']).toBeUndefined()`: the lock timeout (line 290, AC-CN-13) and pool exhaustion (line 320). |
| PF-02 | Stays Deferred to Phase 3; its scope includes the cancellation responses | By inspection: the `200` response carries financial content (the cancelled order, with its quantity and price) and is sent through `res.json`, like the order submission responses of SO-04. The PF-02 decision (`Cache-Control: no-store`, and whether to keep the `ETag`) covers them too. |

## Reviewed without findings

| Area | Evidence | Result |
|---|---|---|
| Spec and plan | P1–P9 implemented as approved; tests per unit as in plan section 6; no deviation (plan, section 13) | Compliant |
| `NEW → CANCELLED` | `cancellationOutcome` tells the three outcomes apart. The order is read under the user's lock, then changed by `UPDATE … WHERE id AND userId AND status = 'NEW'` | Compliant (FR-4.1, FR-4.2, INV-O5) |
| Ownership and conditional update | `findOwned` (line 120) and `cancel` (line 134) filter by `userId`. The `404` is the same for an order of another user and an unknown one. M-CN-01, M-CN-02 and M-CN-03 killed. An `UPDATE` that matches no row is a `500` with a rollback (M-CN-09 killed) | Compliant (FR-4.5, D46, P4) |
| Release of BUY and SELL reservations | Account state is derived from `orders` (ADR 0004). Tested by the portfolio tests and by CS-04 and CS-13, whose fixtures accept the competing order only through the release | Compliant (FR-4.3, D3) |
| Result check before the `COMMIT` | `assertValidCancelledOrder` (`src/application/use-cases/cancelled-order.ts`, line 47) checks the invariants, the comparison with the order read (M-CN-08 killed) and the ranges. The ranges equal the domains of the columns: `size > 0` and `price > 0` constraints, `integer` and `numeric(10,2)`. So every valid stored order passes, historical ones included | Compliant (P5) |
| Original attributes | Only `status` is written (M-CN-07 killed); `datetime` comes back through `returning` (V4) | Compliant (INV-O6, D20), with CN-01 |
| `order_submissions` and the replay | The cancellation never touches `order_submissions`. After it, the original submission replays `201` with status `NEW`, and other content under the key is `409` (AC-CN-09). The identity count is unchanged in every Unit 3 scenario | Compliant (D41, ADR 0007) |
| Concurrency, atomicity and recovery | The same runner, decorated or not, as order submission (composition root), so cancellations and submissions share the user's lock. Covered by: CS-04 and CS-13 in both orders; CS-05 forced and competing; CS-16 at two injection points; AC-CN-13; pool exhaustion; AC-CN-14 lost response and lost `COMMIT` confirmation through the proxy | Compliant (D18, D25, D45, D47) |
| Errors and logging | RFC 9457 with stable codes and static messages; `503` only through the runner's classification, unchanged | Compliant (ADR 0008) |
| Tests | No fixed sleeps; condition waits with a deadline; no lock-queue order assumed; gates, lock holders and the proxy released in `finally`. Persisted state is read from an independent connection. AC-CN-01 to AC-CN-15 traced (plan, section 6) | Deterministic and traceable |
| Regressions | Only two signatures grew: `TransactionalRepositories.orders` and `ordersRouter`. The order submission test doubles were extended to stub or delegate the new methods (Unit 1), and the whole suite passes | None found |

## Verification

**Evidence reused from Implement** (plan, section 12), not produced again in this review:
- `npm run verify` passed at the end of Unit 3: type check, lint, format check, 1438 tests in 72 test files, and build. The review ran on that same revision. `npm run verify` was not run again during this review.
- 10 mutations, all killed by assertions: M-CN-01 to M-CN-09 and M-U1-DT. M-CN-09 was inconclusive in its first run and killed after its test helper was corrected.
- V1 to V4 verified.
- The two Unit 3 files ran 10 consecutive times: 120 of 120 tests passed.

**By inspection in this review:** everything under "Findings", "Earlier findings that apply" and "Reviewed without findings" that rests on reading the code: the production diff since `428168a`, the parts of the runner and the error handler used by the route, the `orders` constraints, and Drizzle's `timestamp` mapping (CN-01).

**Not executed during the review:**
- `npm run verify` and the test suites (reused evidence; nothing had changed since).
- Reproductions on a disposable copy: no suspicion required one; CN-01 was not reproduced.
- The Neon database (forbidden until Phase 3).
- The Postman collection, which requires its own approval and is updated at the close.

## Limitations and residual risks

- **Read without a row lock:** `findOwned` takes no lock of its own. Correctness relies on every write to a user's orders running under that user's lock (ADR 0005), which holds today for order submission and cancellation (plan, section 11).
- **Lost `COMMIT` confirmation:** reproduced only through the test-only proxy, already verified in order submission (V8 there).
- **Not repeated:** the audit of the cross-cutting components unchanged by the feature (runner, lifecycle, global parser, error serializer), verified in the order submission review.
- **CN-01:** the response `datetime` has millisecond resolution, accepted as a documented limitation.
- **Phase 3, unchanged:** PF-02, now including the cancellation responses; the Foundation findings deferred to their own steps.
- **Neon:** not exercised.
- **Postman:** the "Cancel Order" folder was added and run after the review (`3c7a55b`): two Collection Runner runs of the whole collection, 92 of 92 tests each, against a disposable local stack (README, "Postman collection"). It does not exercise `503` or `500`.

## Pending

- None for this review. The close of the feature documented CN-01 in the spec and closed VAL-01 in foundation-review.md. PF-02 stays deferred to Phase 3, now including the cancellation responses ([portfolio-review.md](portfolio-review.md)).
