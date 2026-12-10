# Cancel Order — Technical plan

- **Status:** Completed (2026-12-10). Approved (2026-12-10), including P1–P9 and the precisions CP-01 to CP-04. Implemented in units 1–3 (`7d6c5f2`, `937509e`, `435f981`), with no deviations (section 13); the evidence and the final results are in section 12. Verify completed ([cancel-order-review.md](../../audits/cancel-order-review.md)), with CN-01 (Informational) accepted and documented in the spec; Postman `Cancel Order` folder (`3c7a55b`) run against the local API (README, "Postman collection").
- **Baseline:** commit `78d6c15`; [spec.md](spec.md) (Approved; section 4 refined by P1).
- **Scope:** how the approved specification is built. Rules are referenced by id (`D#`, `A#`, `INV-*`, `CS-*`, `AC-*`) and not restated.

This plan follows the [order-submission plan](../submit-order/plan.md) and reuses what it built. It separates three kinds of statements:
- **Decided:** approved technical decisions (sections 2–7).
- **Verify in Implement:** facts about library behavior that the design relies on (section 9). If one does not hold, the affected decision returns for approval before any workaround.
- **Limitations:** accepted, documented consequences (section 11).

## 1. Summary

- One use case, `CancelOrder`, runs in one transaction under the user's lock through the existing `TransactionRunner.runForUser`. The runner, `TransactionLifecycle` and their failure classification do not change (ADR 0005 §6, D45).
- Under the lock, the order is read by its id and the user, classified, and then changed by a conditional `UPDATE`. The result is checked before the `COMMIT`.
- No `Order` entity, no new dependency, table, migration or idempotency storage. `order_submissions` is never read or written.
- Three implementation units: domain, application and persistence; HTTP and wiring; concurrency and failures.

## 2. Technical decisions

### P1. Presence of a body

The global JSON parser (`express.json`, body-parser 2.4.0) cannot tell the cases apart:
- with `Content-Type: application/json` and `Content-Length: 0`, it sets `req.body` to `{}`, exactly as for the content `{}`;
- with any other `Content-Type`, or none, it does not read the body, and `req.body` stays `undefined` whatever the content.

So the presence of a body is decided from the message framing headers, never from `req.body` (spec, section 4):

| Request | Result |
|---|---|
| Neither `Transfer-Encoding` nor `Content-Length` | Valid |
| `Content-Length: 0` | Valid |
| `Content-Length` greater than 0, whatever the content and its `Content-Type` | `400 validation-failed` on `body` |
| `Transfer-Encoding`, whatever its content, even an empty one | `400 validation-failed` on `body` |

- `hasRequestContent(headers)` is `true` when `transfer-encoding` is present, or when `content-length` is present and `Number(value) > 0`. Node's HTTP parser refuses a malformed or conflicting `Content-Length` before the application (V2).
- `Transfer-Encoding` is refused because its content is not known without reading the stream, not because it implies content.
- The global parser runs first and is not changed: its errors (`413`, `415 unsupported-encoding`, `400 malformed-json`) keep their precedence. They only occur with a JSON `Content-Type`. A non-JSON body is never parsed, so a large one is a `400` on `body`, not a `413`.
- The route does not use `requireJsonMediaType`: the endpoint takes no media type.

### P2. Persistence port

A new port, `OrderCancellationRepository`, with two operations, both bound to the transaction:
- `findOwned(userId, orderId)`: the order with that id **and** that user, or `null`. An order of another user is `null`, like an unknown one (D46).
- `cancel(userId, orderId)`: the conditional update of P4; the updated order, or `null` when no row matched.

`DrizzleOrderRepository` implements it, and `TransactionalRepositories.orders` becomes `OrderRepository & OrderWriter & OrderCancellationRepository`. `OrderRepository` does not change, so the portfolio's read runner exposes no write. The unit test of `SubmitOrder` builds a full `TransactionalRepositories`; it receives two stubs that throw if called, and none of its assertions changes.

Both operations return a `StoredOrder` (all the columns of `orders`), mapped by `toStoredOrder`. It applies the checks of `toAccountOrder` (positive integer size, positive price parsed exactly, known side and status) plus `parseOrderType`. A stored value that the domain refuses throws `InvalidStoredDataError` or `DomainError` while reading, before any write: `500` (spec, section 4).

### P3. No `Order` entity

The transition is one decision on the status. A pure function in `src/domain/order/order-cancellation.ts` is enough:

`cancellationOutcome(status: OrderStatus): 'cancellable' | 'already-cancelled' | 'not-cancellable'`, an exhaustive `switch` (INV-O5, FR-4.2, D47).

An entity would hydrate every attribute to guard a single status check, and add no invariant that P4 and P5 do not already enforce. This keeps the order-submission decision (T11): no `Order` class.

### P4. Read, classify, then a conditional update

1. `findOwned` under the lock: `null` → `404 order-not-found`.
2. `cancellationOutcome`: `already-cancelled` → `409 order-already-cancelled`; `not-cancellable` → `409 order-not-cancellable`.
3. `cancel`: `UPDATE orders SET status = 'CANCELLED' WHERE id = $1 AND userid = $2 AND status = 'NEW' RETURNING` every column.

- The `SELECT` takes no row lock of its own: every write to a user's orders runs under that user's lock (ADR 0005 §1–2).
- The conditional `UPDATE` is an additional defense. Under the lock it always matches one row. If it matches none, that is a defect, not a business outcome: the use case throws an internal error, the transaction rolls back, and the answer is `500`.
- Only `status` is set. No other column of `orders` is written, and no other table.

### P5. The result is validated before the commit (CP-02)

`assertValidCancelledOrder(updated, read, command)` runs inside the transaction, after the `UPDATE` and before the `COMMIT`. On failure it throws `InvalidCancelledOrderError`: the transaction rolls back, nothing is committed, and the answer is `500`. Its message is static and never contains a value.

| Kind | Check |
|---|---|
| Result invariants | `status` is `CANCELLED`; `id` equals `orderId`; `userId` equals the command's; every other attribute (`instrumentId`, `side`, `type`, `size`, `price`, `datetime`) equals the one read in step 1 (INV-O6, D20) |
| Known values | `side` is one of `BUY`, `SELL`, `CASH_IN`, `CASH_OUT`; `type` is `MARKET` or `LIMIT` |
| Representability | `id`, `userId` and `instrumentId` are integers in [1, 2147483647]; `size` in [1, 2^31 − 1] (`MAX_ORDER_SIZE`); price cents in [1, 9 999 999 999] (`MAX_PRICE_CENTS`); `datetime` is a valid date |

- **Representable in the JSON contract:** within these ranges, every integer is at most 2^53 and every price has at most 10 significant digits, so each is an exact JSON number (ADR 0002). A valid date always has an ISO 8601 form; an out-of-range timestamp maps to an invalid date and is refused here. The checks are a property of the result, defined in the application, with no dependency on the HTTP presenter: a cancellation whose response is known to be unrepresentable is never committed.
- **Historical data:** the ranges are exactly the domains of the columns (`INTEGER`, `NUMERIC(10, 2)`) and of their constraints (ADR 0006). Every valid stored order passes, including historical `MARKET` orders and cash movements.
- **Existing guarantees kept:** `assertValidSubmittedOrder` and its ranges do not change. The presenter keeps the JSON number check of ADR 0002 as an extra defense that cannot fail within these ranges; a test proves it at the extremes.

### P6. Presenter

`presentCancelledOrder(order: CancelledOrder): CancelledOrderResponse`, in `order-presenter.ts`:
- the same field names and mapping as order submission (spec, section 4), reusing `integerToJsonNumber` and `decimalToJsonNumber`;
- its own type: `side` takes the four stored values and `status` is `CANCELLED`.

`presentSubmittedOrder`, `SubmittedOrder` and `SubmittedOrderResponse` do not change. About ten lines of mapping are repeated so that the submission contract is not widened.

### P7. Path and request validation

`cancelOrderRequestSchema` in `src/http/schemas/cancel-order-schemas.ts`:
- `userId`: `userIdParam` (Q12);
- `orderId`: the same rule, through a local alias `orderIdParam = userIdParam`. The shared file does not change;
- `body`: the boolean from `hasRequestContent`, refused with one static message when `true`.

The three are validated together, and every error is reported in one response. `formatCancelOrderPath` is an allowlist: `userId`, `orderId`, or `body` for any other path (VAL-02). The query string and every header but the framing ones are never read; `Idempotency-Key` is ignored (D47).

### P8. Verification record

The results of the mutations, the commands run and their evidence are recorded in section 12 of this plan. No `implementation.md` is created unless Implement needs one.

### P9. Unit test of the use case

A small unit test with fakes covers the branches: not found, both conflicts, an `UPDATE` that matches no row, and a failed result check. The behavior end to end is covered by the functional tests.

## 3. Architecture and components

Dependencies point inward, as in [architecture.md](../../architecture.md), section 2. New and changed components:

| Layer | Component | Change |
|---|---|---|
| Domain | `src/domain/order/order-cancellation.ts` | New: `cancellationOutcome` (P3) |
| Ports | `src/application/ports/order-cancellation-repository.ts` | New: `StoredOrder`, `OrderCancellationRepository` (P2) |
| Ports | `src/application/ports/transaction-runner.ts` | `orders` adds `OrderCancellationRepository` |
| Application | `src/application/use-cases/cancel-order.ts` | New: `CancelOrder`, `CancelOrderCommand` |
| Application | `src/application/use-cases/cancelled-order.ts` | New: `CancelledOrder`, `assertValidCancelledOrder`, `InvalidCancelledOrderError` (P5) |
| Infrastructure | `drizzle-order-repository.ts` | `findOwned`, `cancel`, `toStoredOrder` (P2, P4) |
| HTTP | `src/http/schemas/cancel-order-schemas.ts` | New: `hasRequestContent`, `cancelOrderRequestSchema`, `formatCancelOrderPath` (P1, P7) |
| HTTP | `order-controller.ts` | `cancelOrderHandler` |
| HTTP | `order-presenter.ts` | `presentCancelledOrder` (P6) |
| HTTP | `order-routes.ts` | `POST /users/:userId/orders/:orderId/cancel`; `ordersRouter(submitOrder, cancelOrder)` |
| Composition | `composition-root.ts` | `CancelOrder` receives the same, possibly decorated, runner as `SubmitOrder` (T16 of the order-submission plan) |

Public API:

```ts
type CancelOrderCommand = { readonly userId: number; readonly orderId: number };
type CancelledOrder = StoredOrder & { readonly status: 'CANCELLED' };

class CancelOrder {
  constructor(transactions: TransactionRunner);
  /** Resolves only after the commit; the result is checked before it (P5). */
  execute(command: CancelOrderCommand): Promise<CancelledOrder>;
}
```

## 4. Cancellation flow

```
POST /users/:userId/orders/:orderId/cancel
  global JSON parser (unchanged)        → 413 / 415 unsupported-encoding / 400 malformed-json
  routing                               → 404 route-not-found
  parseRequest(userId, orderId, body)   → 400 validation-failed (userId | orderId | body)
  CancelOrder.execute
    runForUser(userId, work)            → 503 no connection, before the transaction
      lock the user                     → 404 user-not-found; 503 lock timeout or deadlock
      findOwned(userId, orderId)        → 404 order-not-found; 500 invalid stored data
      cancellationOutcome(status)       → 409 order-already-cancelled | order-not-cancellable
      cancel(userId, orderId)           → 500 if no row matched (defect)
      assertValidCancelledOrder         → 500 (P5)
    COMMIT                              → 500 on any commit-phase failure (D45)
  200 presentCancelledOrder
```

- **Error classification:** unchanged and owned by the runner and the lifecycle. `503` only when no connection was obtained (pool exhaustion before the transaction starts), or for `55P03`/`40P01` after a confirmed rollback. A failure in the commit phase is always `500`. The use case catches nothing: every error propagates and rolls back.
- **Repeated and failed cancellations (D47):** resolved by the order's state; no stored identity. A retry after a `500` or a lost response answers `409 order-already-cancelled` when the first attempt committed.
- **Submission identities (D41, ADR 0007):** `order_submissions` is never read or written. A replay reads its status from `order_submissions.status`, the original one, so it still returns `NEW` after a cancellation (AC-CN-09).
- **Logging (ADR 0008):** nothing new. The access log holds the route pattern; unexpected errors go through the allowlist serializer.

## 5. Arithmetic

None. A cancellation computes no amount: the release follows from the derivation of the account state over `orders` (ADR 0004, D3). The response rounds nothing (P5, P6).

## 6. Testing

Tests create their own data and never read the seed. Synchronization reuses the order-submission helpers (`Gate`, `track`, `waitUntil`, `USER_LOCK_QUERY`, `pg_blocking_pids`, `controllableRunner`, `CommitAckProxy`, `rawRequest`): no fixed sleeps. Fixtures are consistent, so the CS bounds apply (D29, D30); the inconsistent case is AC-CN-10 alone.

### Unit (`test/unit`)

- `domain/order/order-cancellation`: the four statuses.
- `application/cancel-order`: P9.
- `application/cancelled-order`: each check of P5 on its own, including an attribute that differs from the read, and the extremes of every range.
- `http/schemas/cancel-order-schemas`: `hasRequestContent` for each row of P1; path errors not echoed; allowlisted paths.
- `http/presenters/order-presenter`: `presentCancelledOrder` with `CASH_IN`, `MARKET` and the extreme values of P5.
- `infrastructure/persistence/order-row-mapping`: `toStoredOrder`.

### Integration (`test/integration/persistence/order-cancellation-repository.test.ts`)

- `findOwned`: own order, another user's order (`null`), unknown id (`null`).
- `cancel`: a `NEW` order of the user → the updated row, only `status` changed; a non-`NEW` order → `null` and unchanged; another user's order → `null` and unchanged.
- The `datetime` returned by `cancel` equals the one read and the one returned at creation (PERS-03).

### Functional (`test/functional/orders`)

| File | Content |
|---|---|
| `cancel-order-contract` | Contract, path and body validation (raw requests), precedence, ignored query and `Idempotency-Key`, minimal logging check |
| `cancel-order-portfolio` | Releases seen in the portfolio, the replay after a cancellation, inconsistent users, historical orders |
| `cancel-order-concurrency` | CS-04, CS-05, CS-13 |
| `cancel-order-failures` | CS-16, lock timeout, pool exhaustion before the transaction, lost outcomes |

**CS-04 and CS-13, both execution orders (CP-03).** One request holds the user's lock, paused by a `Gate` in `beforeCommit`; the other is observed waiting on the lock through `pg_blocking_pids`; then the gate is released.

| Scenario | Fixture | Cancellation first | Submission first |
|---|---|---|---|
| CS-04 (BUY) | Cash 1000; a `NEW` `LIMIT` BUY reserving 1000; available cash 0 | Cancel `200`, then a BUY costing 1000 is accepted (`NEW`); available cash 0 | The BUY is `REJECTED`; then the cancel is `200`; available cash 1000 |
| CS-13 (SELL) | Holding 10; a `NEW` `LIMIT` SELL of 10; available shares 0 | Cancel `200`, then a `MARKET` SELL of 10 is `FILLED`; available shares 0 | The SELL is `REJECTED`; then the cancel is `200`; available shares 10 |

In every case, available cash and available shares stay ≥ 0.

**CS-05:** two cancellations of the same order, the first paused under the lock and the second waiting on it: `200` and `409 order-already-cancelled`; the reservation is released once.

**Failures:**
- CS-16: a failure injected after the `UPDATE` (runner hook `repositories`) → `500`; the order stays `NEW` with its reservation; a retry answers `200`.
- AC-CN-13: the user's row locked from a test connection, with a short lock timeout → `503`, no `Retry-After`; the order stays `NEW`.
- Pool exhaustion: with the only connection held, a cancellation → `503`; the order stays `NEW`. One case, to show that the runner's classification is preserved for this route.
- AC-CN-14 (a): `afterCommit` throws → `500`; the retry answers `409 order-already-cancelled`; the portfolio shows the reservation released once.
- AC-CN-14 (b): `CommitAckProxy` loses the `COMMIT` confirmation → `500`; the retry answers `409 order-already-cancelled`.

**Not repeated:** the infrastructure verified in order submission — connection reuse and discard, backend termination before the `COMMIT`, `asLockConflict`, the lifecycle phases and the error serializer. The cancellation uses the same runner, unchanged.

### Traceability

| Criterion | Tests |
|---|---|
| AC-CN-01, AC-CN-02 | `cancel-order-portfolio` |
| AC-CN-03 | `cancel-order-contract`; `order-cancellation` |
| AC-CN-04 | `cancel-order-contract`; `order-cancellation-repository` |
| AC-CN-05 | `cancel-order-contract`; `order-cancellation-repository` |
| AC-CN-06 | `cancel-order-contract`; `cancel-order-schemas` |
| AC-CN-07 | `cancel-order-contract` (body, stored row); `cancel-order-portfolio` (release); `order-presenter`; `cancelled-order` |
| AC-CN-08 | `cancel-order-contract`; `order-cancellation`; `cancel-order` |
| AC-CN-09 | `cancel-order-portfolio` |
| AC-CN-10 | `cancel-order-portfolio` |
| AC-CN-11 | `cancel-order-portfolio` |
| AC-CN-12 | `cancel-order-contract` (raw requests); `cancel-order-schemas` |
| AC-CN-13 | `cancel-order-failures` |
| AC-CN-14 | `cancel-order-failures` (a) and (b) |
| AC-CN-15 | `cancel-order-contract` |
| CS-04, CS-05, CS-13 (AC-NF-06) | `cancel-order-concurrency` |
| CS-16 (AC-NF-06) | `cancel-order-failures` |

### Targeted mutations (CP-04)

Applied one at a time on a disposable copy, as in order submission. Each must be killed by the named test.

| # | Mutation | Killed by |
|---|---|---|
| M-CN-01 | `findOwned` without the `userId` condition | AC-CN-05 |
| M-CN-02 | The `UPDATE` without `status = 'NEW'` | `order-cancellation-repository`: a non-`NEW` order stays unchanged |
| M-CN-03 | The `UPDATE` without the `userId` condition | `order-cancellation-repository`: another user's order stays unchanged |
| M-CN-04 | The two `409` codes swapped | AC-CN-08 |
| M-CN-05 | `Content-Length: 0` counted as content | AC-CN-12: `Content-Length: 0` is accepted |
| M-CN-06 | Content detected from `req.body`, so `{}` counts as no content | AC-CN-12: `{}` is refused |
| M-CN-07 | The `UPDATE` also sets `datetime` | AC-CN-07: the response and the stored row keep the original `datetime` |
| M-CN-08 | The comparison with the read removed from `assertValidCancelledOrder` | `cancelled-order`: a changed attribute is refused |
| M-CN-09 | An `UPDATE` that matches no row is not treated as a failure | `cancel-order` (P9) |

### Postman (at the close)

A "Cancel Order" folder: a `NEW` order created through the API and cancelled (`200` with structure checks), the repeated cancellation (`409 order-already-cancelled`), `404 order-not-found`, `400` (path and body), and the replay of the original submission (`201`, `NEW`). Keys come from `{{$guid}}`, with no fixed financial values.

## 7. Implementation units and commits

Every unit ships with its tests and ends with `npm run verify` passing. Each commit is made only after explicit approval, with explicit paths only.

| # | Commit | Contents and tests |
|---|---|---|
| 1 | `feat(orders): add the cancel order use case` | P2–P5, P9: domain function, port, repository, use case and result check. Unit and integration tests; the stubs in the `SubmitOrder` unit test |
| 2 | `feat(http): add POST /users/{userId}/orders/{orderId}/cancel` | P1, P6, P7, wiring. Functional contract and portfolio tests; the documentation of section 8 |
| 3 | `test(orders): verify order cancellation concurrency and failures` | Section 6: CS-04, CS-05, CS-13 (both orders), CS-16, AC-CN-13, pool exhaustion, AC-CN-14. The mutations and section 12. No production code |

After the implementation: **Verify** with `/engineering-review cancel-order`, Postman and the README, then the close, in separate commits. `CLAUDE.md` changes are separate commits, each shown as a diff first.

## 8. Documentation updated during Implement

- `docs/architecture.md`:
  - §2 and §4: the new files and `CancelOrder` as built;
  - §3 and §5: no `Order` entity (P3), and the cancel flow as built;
  - §8: the codes `order-not-found`, `order-already-cancelled` and `order-not-cancellable`.
- At the close: VAL-01 in `docs/audits/foundation-review.md`; `README.md` (the endpoint and the Postman run); the status of `spec.md` and of this plan; `CLAUDE.md`.

## 9. Verify in Implement

| # | Item | Depends on it |
|---|---|---|
| V1 | The parser behavior of P1, reproduced by functional tests: `Content-Length: 0` with JSON gives `{}`; a non-JSON body is not read | P1 |
| V2 | Node's HTTP parser refuses a malformed or conflicting `Content-Length` before the application, so `Number(value)` only sees digits | P1 |
| V3 | A chunked request reaches the route with `Transfer-Encoding` in `req.headers`, and an unread body does not break the response | P1 |
| V4 | Drizzle's `update().returning()` maps `datetime` as a `select` does (PERS-03) | P4, P5 |

## 10. Out of scope

- Authentication and authorization (D46).
- Any change to the global parser, the runner, the lifecycle or the order-submission contract.
- An `Idempotency-Key` or any other stored identity for cancellations (D47).
- New dependencies, tables, migrations or indexes.

## 11. Risks and limitations

| Risk or limitation | Mitigation |
|---|---|
| A chunked request with empty content is refused (P1) | Decided and documented in the spec; clients send no body or `Content-Length: 0` for an empty `POST` |
| A non-JSON body over 10 KB is a `400`, not a `413` | Consistent with the precedence: the global parser does not run for it |
| The read takes no row lock; correctness relies on every write to a user's orders running under that user's lock (ADR 0005) | The conditional `UPDATE` and the `500` when it matches no row (P4) |
| A manual edit of `orders` outside the API could break INV-O6 | P5 refuses a result that differs from the read; documented, as in order submission |
| The lost-confirmation case relies on the test-only proxy | Already verified in order submission (V8 there) |

## 12. Verification record

Filled in during Implement and Verify: the commands run, the mutation results and the evidence.

A mutation counts as **killed** only when Vitest reports assertion failures. A failure caused only by timeouts, hook errors, a broken run or an error thrown outside an assertion is **inconclusive**. A mutation that every test survives is analyzed as a candidate **equivalent**.

### Unit 1 — domain, application and persistence (2026-12-10)

**Tests added:** 66.

| File | Tests |
|---|---|
| `test/unit/domain/order/order-cancellation.test.ts` | 4 |
| `test/unit/application/cancelled-order.test.ts` | 35: invariants, known values, lower and upper bounds of every range, and the JSON representability of the accepted ranges |
| `test/unit/application/cancel-order.test.ts` | 7 |
| `test/unit/infrastructure/persistence/order-row-mapping.test.ts` | 6 new (`toStoredOrder`, including an invalid `datetime`) |
| `test/integration/persistence/order-cancellation-repository.test.ts` | 14, against PostgreSQL 18 |

**Commands:** `npm run verify` passes (typecheck, lint, format, 67 test files with 1337 tests, build); `git diff --check` is clean.

**V4 verified:** the `datetime` that `cancel` returns through `returning` equals the one `findOwned` reads and the one returned at creation (integration test, PERS-03).

**Mutations:** the seven that this unit can express, each applied alone to a disposable copy of the repository, in a `node:24-alpine` container with the repository mounted read-only and PostgreSQL 18 through Testcontainers. The control run passes (86 tests).

| # | Mutation | Verdict | Detected by |
|---|---|---|---|
| M-CN-01 | `findOwned` without the `userId` condition | Killed | `order-cancellation-repository`: another user's order is not found |
| M-CN-02 | The `UPDATE` without `status = 'NEW'` | Killed | `order-cancellation-repository`: `FILLED`, `REJECTED` and `CANCELLED` orders stay unchanged (3 tests) |
| M-CN-03 | The `UPDATE` without the `userId` condition | Killed | `order-cancellation-repository`: another user's `NEW` order stays unchanged |
| M-CN-04 | The two `409` codes swapped | Killed | `cancel-order`: the code and message of each status (3 tests) |
| M-CN-07 | The `UPDATE` also sets `datetime` | Killed | `order-cancellation-repository`: only the status changes; the creation `datetime` is kept (4 tests) |
| M-CN-08 | The comparison with the read removed from `assertValidCancelledOrder` | Killed | `cancelled-order`: each differing attribute is refused (7 tests); `cancel-order`: the check rolls back |
| M-CN-09 | An `UPDATE` that matches no row is not treated as a failure | Killed | `cancel-order`: the update that matches no row rolls back |

In the first run, M-CN-09 failed its test only through the test's helper, which threw a plain `Error` when the promise resolved: inconclusive by the rule above. The helper now asserts the rejection with `expect`. M-CN-08 and M-CN-09 were run again: both killed by assertions. That is a change to a test, not a new mutation.

**Review of Unit 1:** `toStoredOrder` also refuses an invalid `datetime` with `InvalidStoredDataError`, while reading, so invalid stored data is refused before any write whatever the order's status (P2). `assertValidCancelledOrder` keeps its own date check as a defense. A unit-specific mutation, M-U1-DT (the check removed), is killed by assertions by the new unit test.

M-CN-05 and M-CN-06 belong to Unit 2 (HTTP).

### Unit 2 — HTTP and wiring (2026-12-10)

**Tests added:** 89.

| File | Tests |
|---|---|
| `test/unit/http/schemas/cancel-order-schemas.test.ts` | 31: `hasRequestContent` for each row of P1, path validation, errors reported together, the path allowlist |
| `test/unit/http/presenters/order-presenter.test.ts` | 6 new (`presentCancelledOrder`): the contract, historical sides and types, the lower and upper bounds of P5 as exact JSON numbers, the ADR 0002 check beyond them |
| `test/functional/orders/cancel-order-contract.test.ts` | 44: the response, every refusal, the body by framing (raw requests), V2, V3, ignored input, precedence, logs |
| `test/functional/orders/cancel-order-portfolio.test.ts` | 8: BUY and SELL releases, the replay after a cancellation, an inconsistent user, historical orders |

`test/support/order-app.ts` gains `postCancel`, and `rawRequest` no longer adds `Content-Length` when the test sets the framing itself (needed for chunked requests; no existing caller sets one).

**Commands:** `npm run verify` passes (typecheck, lint, format, 70 test files with 1426 tests, build); `git diff --check` is clean.

**Verifications:**
- **V1 verified.** `Content-Length: 0` with `Content-Type: application/json` is accepted (the parser sets `{}`), and `{}` with content is refused, so only the framing tells them apart. A `text/plain` body, a body without `Content-Type` and a form body are refused, though the parser never reads them. A top-level `null` is refused by the parser itself, in strict mode, as `400 malformed-json`: the parser's precedence.
- **V2 verified.** A malformed `Content-Length`, two conflicting `Content-Length` lines, and `Content-Length` together with `Transfer-Encoding` are answered `400` by Node's HTTP parser, without Problem Details: the application never sees them, and the order stays `NEW`.
- **V3 verified.** A chunked request reaches the route with `Transfer-Encoding` and is refused, with content and without. An unread `text/plain` body is discarded by Node: on one keep-alive connection, the next request is answered normally (`400`, then `200`), and the bytes of the unread body, shaped as a request line, are never processed as a request. A standalone probe on Node 24.23.0 showed the same behavior.
- **Supertest** sends `Content-Length: 0` for a `POST` without a body (M-CN-05 below): the common client case is the one P1 accepts.

**Mutations:** each applied alone, as in Unit 1; the control run passes (75 tests).

| # | Mutation | Verdict | Detected by |
|---|---|---|---|
| M-CN-05 | `Content-Length: 0` counted as content | Killed | `cancel-order-schemas` (`0` and `00`); `cancel-order-contract`: every request sent by supertest, and the raw `Content-Length: 0` cases, are answered `400` instead of `200`, `404` or `409` (24 tests) |
| M-CN-06 | Content detected from `req.body`, so `{}` counts as no content | Killed | `cancel-order-contract` (12 tests): `{}`, `[]`, `text/plain`, a body without `Content-Type`, a form body and chunked requests are answered `200` and **cancel the order**, a real incorrect behavior; each is caught by the assertions on the status and on the stored order |

**Portfolio and reserved shares:** the portfolio shows holdings, not reserved shares, so the release of a `SELL` is verified through the portfolio (unchanged holding and cash) and through a `MARKET` SELL of the whole holding, `REJECTED` before the cancellation and `FILLED` after it.

### Unit 3 — concurrency and failures (2026-12-10)

**Tests added:** 12. No production code changed.

| File | Tests |
|---|---|
| `test/functional/orders/cancel-order-concurrency.test.ts` | 6: CS-04 and CS-13 in both orders, CS-05 forced and competing |
| `test/functional/orders/cancel-order-failures.test.ts` | 6: CS-16 (two injection points), AC-CN-13, pool exhaustion, AC-CN-14 (a) and (b) |

The synchronization is the one of order submission, reused unchanged: `Gate` in `beforeCommit`, `pausedBackend`, `observeWaitingOn` with `pg_blocking_pids`, `holdUserLock`, `controllableRunner`, `CommitAckProxy`. No fixed sleep; no lock-queue order is assumed; gates, lock holders, the proxy and its application are released in `finally`. What persisted is read from an independent connection and through the portfolio.

**Concurrency:**
- **Fixtures depend on the release.** CS-04: cash 1000 and a `NEW` `LIMIT` BUY of 10 at 100, submitted through the API, so available cash is 0; the competing BUY costs exactly 1000. CS-13: a holding of 10 and a `NEW` `LIMIT` SELL of 10, so available shares are 0, shown by a `MARKET` SELL of 1 `REJECTED` before the race; the competing `MARKET` SELL needs all 10.
- **Forced order (CP-03).** The first request is paused before its `COMMIT` with the user's lock held; the second is observed waiting on exactly that backend (`blockers = [paused pid]`, the users-row lock query) before the release. The waits are asserted after the financial outcomes.

| Scenario | Order | Outcome | Account after |
|---|---|---|---|
| CS-04 | Cancellation first | `200` `CANCELLED`; the BUY `201` `NEW` | Cash 1000, reserved 1000, available 0 |
| CS-04 | Submission first | The BUY `201` `REJECTED`; `200` `CANCELLED` | Cash 1000, reserved 0, available 1000 |
| CS-13 | Cancellation first | `200` `CANCELLED`; the SELL `201` `FILLED` (10 at 60) | Cash 600, no position |
| CS-13 | Submission first | The SELL `201` `REJECTED`; `200` `CANCELLED` | Cash 0, holding 10; a `MARKET` SELL of 10 then `FILLED` |
| CS-05 | Forced | The paused one `200`, the waiting one `409 order-already-cancelled` | Cash 1000, reserved 0, available 1000 |
| CS-05 | Competing (both observed waiting on an independent holder) | Exactly one `200` and one `409 order-already-cancelled`, whichever went first | Same |

In every case the stored statuses are checked by id, the counts of orders and of submission identities grow only by the competing submission (a cancellation writes no identity), and available cash and holdings are never negative. In CS-05 the order is the user's only trade row, `CANCELLED`, and its 1000 were released once: available cash equals the cash balance.

**Failures and atomicity:**

| Case | Injection | Client sees | Persisted, read independently | Retry |
|---|---|---|---|---|
| CS-16 | `repositories` hook: the real `UPDATE` runs (it returned the row `CANCELLED`), then a throw | `500 internal-error` | The order identical to the row read before (`NEW`), counts unchanged, 400 still reserved | `200`, cancelled once |
| CS-16 | `beforeCommit` rejects, after the result check | `500 internal-error` | Same | `200` |
| AC-CN-13 | An independent session holds the user's row; lock timeout 300 ms | `503 temporarily-unavailable`, no `Retry-After`; the log carries `55P03` | Same | `200` |
| Pool exhaustion | Pool of 1, held by a paused cancellation of another user; acquisition timeout 300 ms | `503`, no `Retry-After` | The refused order unchanged; the holding one cancelled after its release | `200` |
| AC-CN-14 (a) | `afterCommit` throws: committed, response lost | `500 internal-error` | Only the status changed to `CANCELLED`; reserved 0, available 1000 | `409 order-already-cancelled`; nothing changes |
| AC-CN-14 (b) | `CommitAckProxy` withholds the confirmation of the real `COMMIT` | `500 internal-error`; the log carries `CommitOutcomeUnknownError` | Same as (a) | `409 order-already-cancelled` through the same proxied application |

In (b) the proxy observed the server's confirmation (`CommandComplete` `COMMIT`, then `ReadyForQuery` with status `I`) and withheld exactly those two messages (`C`, `Z`): the server committed and the client never learned it.

**Not repeated**, as section 6 says: connection reuse and discard, backend termination before the `COMMIT`, `asLockConflict`, the lifecycle phases and the error serializer.

**Repeated runs:** the two files, 10 consecutive runs, each in its own Vitest process on PostgreSQL 18 (Testcontainers): 10 of 10 passed, 120 of 120 tests, 10 to 11 s per run.

**Commands:** `npm run verify` passes (typecheck, lint, format, 72 test files with 1438 tests, build); `git diff --check` is clean, and the new files carry no trailing whitespace.

**Mutations:** none added. The nine of section 6 and M-U1-DT were already killed in Units 1 and 2. Unit 3 tests the runner's behavior for this route, which order submission already verified with its own mutations, and no concrete risk called for a new one.

### Consolidated result

**Tests:** 167 added across the three units (66, 89, 12). The final run of `npm run verify` passes with 72 test files and 1438 tests.

**Verify items (section 9):** V1, V2 and V3 verified in Unit 2; V4 verified in Unit 1.

**Mutations:** 10 applied, 10 killed by assertions, none equivalent, none inconclusive in its final run.

| # | Unit | Verdict |
|---|---|---|
| M-CN-01, M-CN-02, M-CN-03, M-CN-04, M-CN-07, M-CN-08 | 1 | Killed |
| M-CN-09 | 1 | Inconclusive in its first run (the test helper threw a plain `Error`); killed after the helper asserted with `expect` |
| M-U1-DT | 1 (review) | Killed |
| M-CN-05, M-CN-06 | 2 | Killed; M-CN-06 showed the real incorrect behavior (bodies that cancel the order) |

**Acceptance criteria:** AC-CN-01 to AC-CN-15 and CS-04, CS-05, CS-13 and CS-16 (AC-NF-06) are each covered by the tests named in the traceability table of section 6, all passing.

**Changes beyond the plan, none a deviation:**
- Unit 1: the `datetime` check in `toStoredOrder` and M-U1-DT, after the review of the unit.
- Unit 2: `postCancel` and the framing rule of `rawRequest` in the test support.
- Unit 3: a second CS-16 injection point (`beforeCommit`), the competing form of CS-05 alongside the forced one, and the `MARKET` SELL of 1 that shows available shares are 0 in the CS-13 fixture.

**Limitations:** the lost-confirmation case relies on the test-only proxy (section 11). The response `datetime` has millisecond resolution (CN-01, below).

### Verify (2026-12-10)

- **Engineering Review** (`f313532`): read-only, on `435f981`. Its findings are recorded in [cancel-order-review.md](../../audits/cancel-order-review.md), their single source. No Critical, High, Medium or Low findings. CN-01 (Informational): PostgreSQL stores `datetime` with microsecond precision, and the response represents it as a JavaScript `Date`, to the millisecond. Accepted, and documented in the spec, section 4. VAL-01 resolved for this endpoint (`937509e`).
- **Postman** (`3c7a55b`): a `Cancel Order` folder of 10 requests. The whole collection ran twice in a row with the Collection Runner, against a disposable Docker Compose stack: 92 of 92 tests in each run (Cancel Order 27), none failed or skipped (README, "Postman collection").
- **Final results:**
  - 1438 automated tests in 72 files (`npm run verify` at the end of Unit 3; the close is documentation only, so it was not run again);
  - 10 mutations, all killed;
  - V1–V4 verified;
  - 120 of 120 tests in the repeated runs of Unit 3;
  - Postman: 92 of 92 tests in each of two runs.

## 13. Deviations approved during Implement

None.
