# Submit Order — Implementation record

- **Status:** Completed (2026-12-10).
  - **Implement:** units 1–9 (`a67756b` to `c889276`) and this consolidation, unit 10 (`c745815`).
  - **Verify:** the review [submit-order-review.md](../../audits/submit-order-review.md) (`6a875a3`), with SO-01 to SO-03 resolved (`65ae0f4`) and SO-04 deferred to Phase 3 within PF-02; the Postman `Submit Order` folder (`a0b7bd1`).
  - **Final results:** `npm run verify` passed with 1271 tests after the review corrections. Two Collection Runner runs of the whole collection passed 65/65 tests each (README, "Postman collection").
- **Scope:** what was built, the approved deviations from the [plan](plan.md), the verifications V1–V9, the findings raised and resolved during Implement, the tests, mutations and stability runs, and the limitations. The plan keeps the decisions as approved; its section 17 lists the deviations. Rules are referenced by id, not restated.

**Identifiers.** Each mutation keeps the id it had in its unit. Ids that would collide across units carry the unit: Unit 1 `S1`–`S16`, Unit 3 `L1`–`L19`, Unit 4 `R1`–`R14`, Unit 5 `S1`–`S15`, `U6-01`–`U6-21`, `U7-01`–`U7-30`, `U8-M01`–`U8-M41`, and the plan's `M1`–`M19` (with `M8b`) in Unit 9. Findings raised during Implement are `U3-01`, `U3-02`, `U5-01`, `U5-02`, `U8-F01`, `U9-F01` and `U9-F02`. Several unit mutations realize the same plan mutation at another level (for example `M3` as Unit 4 `R1` and as Unit 9 `M3`); they are counted per unit, never summed into one total.

## 1. Units and commits

| Unit | Commit | Contents | Tests after the unit |
|---|---|---|---|
| 0 | `6dbd460`, `7e44354` | Plan; ADR 0005, 0006, 0007; CLAUDE.md | 614 |
| 1 | `a67756b` | TEST-02 (T14), V3 | 623 |
| 2 | `6c14338` | PF-01: migration `0003` (T13), inspection script | 629 |
| 3 | `9809c4c` | PERS-02: `transaction-lifecycle.ts`, `ConnectionLease`, pool timeouts, the read runner migrated (T2, section 5) | 690 |
| 4 | `295077f` | `TransactionRunner`, `DrizzleTransactionRunner`, PERS-04 (T1, T3, T4) | 726 |
| 5 | `0f47bb1` | Migrations `0004` and `0005`, `OrderWriter`, `OrderSubmissionRepository`, PERS-03 (T8, T10) | 813 |
| 6 | `9036c10` | `order-evaluation.ts`, `availableShares` (T11) | 866 |
| 7 | `0be5e14` | `SubmitOrder`, `matchesSubmission`, `assertValidSubmittedOrder`, `Clock` (T6, T7, T9, T12) | 951 |
| 8 | `ac93a3d` | `POST /users/{userId}/orders` (T15, T16) | 1218 |
| 9 | `c889276` | Concurrency, atomicity and lost outcomes end to end; the commit-confirmation proxy | 1270 |

Every unit ended with `npm run verify` passing (type check, lint, format check, all tests, build) and `git diff --check` clean.

## 2. Verifications V1–V9 (plan, section 14)

| # | Result | Unit | Evidence |
|---|---|---|---|
| V1 | Holds | 5 | The `customType` generates `varchar(255) COLLATE "C"`; a second `db:generate` reports no changes; `information_schema.columns.collation_name` is `C` (tested) |
| V2 | Holds, with one consequence | 2, 5 | `0003` is a `DROP` and `ADD` of `orders_price_check` with the same name. The composite foreign key keeps its explicit name, but drizzle-kit emits it before the unique constraint it needs, which PostgreSQL refuses with `42830`: hence two migrations (plan §17, DV-12) |
| V3 | Holds | 1 | `getTableConfig` exposes the names of the composite foreign key, the composite primary key, table-level uniques, named checks and the custom type. A column-level primary key appears as `column.primary` (PostgreSQL names it `<table>_pkey`); `uniqueName` is set on every column, so only `isUnique` columns count |
| V4 | Holds | 3, 4 | Through `drizzle({ client, schema })` on a checked-out client: identical row mapping, `returning`, one backend per transaction, `.for('update')` blocks (`55P03` with `NOWAIT`); the real `lock_timeout` ends the wait |
| V5 | Holds | 8 | With zod 4.6.7, `refine(…, { when })` sees the keys of invalid fields, so the cross-field rules decide by presence; `U8-M10`, `U8-M39` and `U8-M40` (decide by validity) are killed |
| V6 | Holds | 3, 9 | Three separate pieces. **Reproduction** (Unit 3, a disposable isolated process, before the module was written): without the listener, terminating a checked-out connection's backend kills the process (exit 1, unhandled `'error'`, `57P01`); with it, the process survives. **Positive evidence in the suite:** Unit 3 integration tests (a backend terminated during the work ends in `RollbackFailedError` with `57P01` as cause, one terminated by another session before the commit in `ConnectionLostError`, and the lease logs a warning; a session left idle in a transaction is ended, the lease logs `25P03`, the process stays up) and Unit 9 case B over HTTP (the lease logs `57P01` as a warning, the application keeps answering, the retry creates the order). **Negative probe** (Unit 9, listener removed, over HTTP): inconclusive, not counted as a detection or as a reproduction (section 4, Unit 9) |
| V7 | Holds | 3, 4 | `COMMIT` on an aborted transaction answers the tag `ROLLBACK` with status `'I'`. Also observed: `COMMIT` with no open transaction answers the tag `COMMIT` (DV-04). Unit 4: a swallowed `55P03` ends in `CommitRolledBackError` |
| V8 | Holds; no fallback needed | 9 | The proxy observed `{"tag":"COMMIT","transactionStatus":"I","withheld":["C","Z"]}` for the armed connection. Its size (208 lines, `node:net` only) was proportionate, so the simulation fallback was not used |
| V9 | Holds | 9 | `pg_blocking_pids` reports the paused request's backend as the only blocker of the forced waiter, on the users-row lock, in every forced-order test (section 6) |

## 3. Findings

### Raised and resolved during Implement

| Id | Unit | Finding | Resolution | Evidence |
|---|---|---|---|---|
| U3-01 | 3 | `rollback()` could report a confirmed rollback after the work had ended the transaction itself, undoing nothing | The transaction must be open (`'T'`) or aborted (`'E'`) before `ROLLBACK`; otherwise `RollbackFailedError` with the original as cause, and the connection is discarded (DV-05). `9809c4c` | 2 unit tests and 1 integration test (the work commits, then throws: the write persists and the answer is 500); mutation `L19` killed |
| U3-02 | 3 | The detection of `L17b` (no connection timeout) relied on a hung run ended by `SIGTERM` | The pool-exhaustion tests observe the second attempt within a bounded window, always release the held connection in `finally`, then assert; `test/support/promises.ts` (`settlementWithin`, `deferred`). `9809c4c` | `L17b` repeated: 2 assertion failures, exit 1, no `SIGTERM` |
| U5-01 | 5 | The atomicity of `0004` and `0005` applied together was argued, not shown | An integration test applies a copy of the migrations with a controlled failure in `0005` after `0004` ran (`P0001`): nothing of either persists, the history stays at `0003`, the data is unchanged. `0f47bb1` | 2 sensitivity variants fail the test: `0004` committed separately, and no injected failure |
| U5-02 | 5 | The inspection script reported an object missing after its migration as `PENDING` | `PENDING (migration X)` before the migration is applied, `MISSING (migration X applied)` after it; also `MISSING NOT NULL` and `DEFINITION DIFFERS` for redefined constraints. Still read-only. `0f47bb1` | 8 runs on disposable PostgreSQL 18 databases, including a migrated database without the composite foreign key |
| U8-F01 | 8 | Insufficient functional coverage of VAL-01: one combined test of `__proto__` and `constructor` let `constructor` alone cause the `400` | Two independent cases, each in an otherwise valid body, with no persistence, no prototype change, and a positive control with the same key. `ac93a3d` | Probe `U8-M41` (the controller drops an own `__proto__` before validation) survived the combined test and is killed by the new `__proto__` case |
| U9-F01 | 9 | `lockQueue` accepted waiters not transitively connected to the holder, and `observeWaitingOn` swallowed every error, not only its deadline | The queue is expanded from the holder; `WaitDeadlineError` is the only error absorbed. `c889276` | With the previous helpers, 4 of 15 unit tests and 1 of 4 integration tests fail, all by assertion |
| U9-F02 | 9 | An `it.each` title of `submit-order-contract.test.ts` rendered `NaN` (a `%d` consumed a string argument) | Title only: the placeholders follow the argument order. Data and assertions unchanged. Unit 10 | The suite passes 63/63 and every title shows its status and code |

### Earlier findings resolved by this feature

Their status is kept in [foundation-review.md](../../audits/foundation-review.md) and [portfolio-review.md](../../audits/portfolio-review.md).

| Finding | Resolved in | How |
|---|---|---|
| TEST-02 | `a67756b` | Constraints by name and kind, and indexes that back no constraint, compared for every table of `schema.ts` |
| PF-01 (`orders.price`) | `6c14338` | Migration `0003`; the `marketdata.close` part stays in Phase 3 |
| PERS-02 | `9809c4c` | Bounded pool waits, explicit lifecycle, `503` on acquisition, the lease listener |
| PERS-04 | `295077f` | `set_config('lock_timeout', $1, true)` |
| PERS-03 | `0f47bb1` | `datetime` written and read only through Drizzle; TZ regression test |
| API-01 | `6dbd460` (decision) | No `Retry-After`. Verified by inspection: no code sets it; no test asserts its absence |
| VAL-02 | `ac93a3d` | Allowlisted error paths with the root marker `body` |
| VAL-01 (order submission) | `ac93a3d` | Unknown fields refused with one static error; open for the cancellation endpoint |

## 4. Per-unit record

### Unit 1 — TEST-02

- **Built:** the table list is derived from `schema.ts`; constraints are compared as `{name, kind}` against `pg_constraint` (excluding `contype = 'n'`); indexes that back no constraint of the same table are compared by name. 9 new tests.
- **Mutations:** `S1`–`S16`, 16 unique, run in two rounds (the second on the final test): 16 killed in each.
- **Limitations:** names and kinds only, not definitions (covered by behavior tests); a column-level unique is supported but not exercised; schema `public` only.

### Unit 2 — PF-01

- **Built:** `orders_price_check` redefined as `price > 0 AND price <> 'NaN'::numeric` (`0003`); `applyMigrationsUpTo`; the repository comment corrected; the inspection script counts `NaN` prices and reports the redefined constraint as `PENDING` before `0003`. 6 new tests.
- **Evidence:** a database at `0002` with data migrates with the data unchanged; one holding a `NaN` price refuses `0003` with `23514`, leaving data, definition and history unchanged (atomic).
- **Mutations:** `M7`, killed by 5 tests. The TEST-02 checks do not detect it, as expected: they compare names.

### Unit 3 — PERS-02

- **Built:** `TransactionLifecycle.run(begin, work)`, `ConnectionLease`, `BEGIN_READ_COMMITTED` and `BEGIN_READ_ONLY_SNAPSHOT`, `createApplicationDatabase`, `DB_CONNECTION_TIMEOUT_MS` and `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`; the read runner on the shared lifecycle. Approved deviations: DV-01 to DV-08.
- **Tests:** unit tests per phase with a fake client and pool; PostgreSQL 18 integration for every outcome; the portfolio's `503` under pool exhaustion end to end.
- **Mutations:** 22 unique, 23 runs, over three revisions. Only 20 apply to the final code.
  - Revision A (18 runs): `L1`–`L15`, `L16a`, `L17a`, `L18`: 17 killed; **`L17a` survived** (the composition root without the idle-transaction timeout was not observable).
  - **Historical variants on removed code:** `L16a` (killed) and `L17a` (survived) mutated the pool options in the previous composition root. The survival of `L17a` led to extracting `createApplicationDatabase`; that code no longer exists, so neither applies to the final code. They are replaced by `L16b` and `L17`.
  - Revision B (3 runs): `L16b` and `L17` killed; `L17b` (new) inconclusive (`SIGTERM`; see U3-02).
  - Revision C (2 runs): `L19`, new for U3-01, killed; `L17b` **repeated** after U3-02 (a repetition, not a new mutation), killed by assertions.
  - **Applicable to the final code: 20** (`L1`–`L15`, `L16b`, `L17`, `L17b`, `L18`, `L19`), all 20 killed. `L1`–`L15` and `L18` ran on revision A; the lines they mutate did not change later.
- **Limitations:** the real `BEGIN` failure cannot tell our discard from pg-pool's (the decision is covered by the unit test); connection reuse is observed by backend pid; `migrate.ts` creates its pool without timeouts (one-off tool).

### Unit 4 — Per-user transaction runner

- **Built:** `READ COMMITTED`, then `set_config('lock_timeout', $1, true)`, then `SELECT … FOR UPDATE` on the user, then the work; an unknown user is `404` without running the work. `asLockConflict` maps `55P03`/`40P01` to `TemporarilyUnavailableError` inside the work (DV-09); `TransactionLifecycle` unchanged; `DB_LOCK_TIMEOUT_MS` bounded (DV-10). 36 new tests.
- **Evidence:** `lock_timeout` is `300ms` inside the transaction and back to `0` on the reused connection (same pid), after success and after a `503`; commit-phase failures with `55P03` or `40P01` causes stay `500`; a real deadlock is accepted whichever transaction is the victim, and a server-raised `40P01` covers the `503` path deterministically.
- **Mutations:** `R1`–`R14`, 14 unique, 28 runs over two revisions. Revision A: `R4` and `R13` were detected only by timeouts (inconclusive); the rollback-failure test was restructured so that the external lock is taken and released outside the runner. Revision B (final): 14 killed, all by assertions. `R1` is `M3`, `R2` is `M9`, `R7` is `M8`.
- **Limitations:** the real-deadlock test does not fix the victim; writes and failures were injected through a probe on the same connection, before the repositories could write (Unit 5).

### Unit 5 — Order and identity persistence

- **Built:** `orders_userid_id_key` (`0004`) and `order_submissions` (`0005`) (DV-12); `varcharC`; `OrderWriter.insert`, `DrizzleOrderSubmissionRepository` (`find` by primary key joined on `id` and `userid`, `record`); `toNumericText` and `toIntegerColumn` (DV-14); `OrderType`, `parseOrderType` and `TradeSide` (DV-13); the TEST-02 type normalizer understands `COLLATE "C"`; the inspection script covers `0004` and `0005`. 87 new tests.
- **Two-step generation (DV-12):** generate `0004` with `schema.ts` temporarily reduced to the unique constraint on `orders`, restore the full schema, generate `0005`. Neither SQL file is edited by hand; a further `db:generate` reports no changes. Drizzle's migrator applies all pending migrations in one transaction, shown experimentally by U5-01.
- **PERS-03:** with `TZ=America/Argentina/Buenos_Aires` the instant is preserved and the database stores UTC; the integration and functional suites also pass under that zone.
- **Data preservation:** a database at `0003` with data migrates with the data unchanged and no identity created for existing orders.
- **Mutations:** `S1`–`S15`, 15 unique: 14 killed; **`S12` equivalent** (the join without `userid`: the composite foreign key makes such a row impossible; the join condition is kept as a defense). `S1` is `M17`, `S2` is `M15`.
- **Limitations:** the inspection script was run only on local PostgreSQL 18 databases, never on Neon; if the migration history exists but the role cannot read it, every object is classified `PENDING` (section 7 of the script flags it as `REVIEW`).

### Unit 6 — Order evaluation

- **Built:** `quantityFromAmount` (exact floor in `bigint` cents), `checkComputedQuantity` (`valid`, `zero`, `above-maximum`; DV-16), `evaluateOrder` (a `BUY` on its effective cost, size × price, against `availableCash`; a `SELL` against `availableShares`; equality suffices; only the reduced balance is checked, D29 and D30), `assertStorableOrder`, `MAX_ORDER_SIZE`, `MAX_PRICE_CENTS`, `EvaluatedStatus`. `availableShares` is reused by `financial-consistency.ts`; `deriveAccountState` is unchanged. 53 new tests.
- **Traceability:** D3, D7, D9, D19, D29–D31, D39, D42, D44; INV-B1–B3, INV-B5, INV-B6, INV-M4, INV-N1–N3, INV-O4; AC-OR-05, 09, 14, 15, 18, 19. Costs above 2^63 − 1 cents are compared exactly.
- **Mutations:** `U6-01`–`U6-21`, 21 unique, all killed. They realize `M1` (`U6-03`), `M2` (`U6-01`, `U6-02`), `M10` (`U6-05`), `M11` (`U6-06`, `U6-07`) and `M12` (`U6-11`) at domain level. "The requested amount used as the cost" cannot be expressed in the domain (`evaluateOrder` never receives the amount): it is `U7-13`.

### Unit 7 — The `SubmitOrder` use case

- **Built:** the flow of plan section 6 under `runForUser`: identity first, then instrument, execution price (`executionPrice`), quantity (`sizeOf`, with `checkComputedQuantity` translated to `422`), history and `evaluateOrder`, `clock.now()`, `assertStorableOrder`, insert, record, `assertValidSubmittedOrder`. `matchesSubmission` compares by value; `replayOf` rebuilds the original result from the identity and its joined order, with no other read or write. `SubmittedOrder` and `InvalidSubmittedOrderError` live in `submitted-order.ts` (DV-17); `SystemClock`. The use case catches nothing. 85 new tests.
- **What fakes prove, and what they cannot:** the fakes apply writes only on commit and fail outside the transaction, so they prove the order of calls, precedence, no extra reads on replay or `409`, and rollback on failures. They cannot prove locking, reads before the lock (`M3`, `M4`, `M16`, `M18`), the identity outside the transaction (`M13`), database constraints or the HTTP replay: Unit 9.
- **Mutations:** `U7-01`–`U7-30`, 30 unique, all killed. They realize `M5` (`U7-04`, `U7-05`), `M6` (`U7-10`), `M14` (`U7-08`) and `M19` (`U7-09`); `U7-13` is the effective cost.

### Unit 8 — The HTTP endpoint

- **Built:** `requireJsonMediaType` (`415`), `submitOrderRequestSchema` (path, header and body together), `normalizeIdempotencyKey` (from `headersDistinct`: one line, one layer of quotes), `formatSubmitOrderPath` (a `PathFormatter`; `parseRequest` takes it optionally), `userIdParam` in `user-id-schema.ts` shared with the portfolio, the presenter, the controller, the route, and `buildApplication(config, logger, options)` with `decorateTransactionRunner` (T16). 267 new tests (unit and functional).
- **Behavior recorded:** `Content-Length: 0` is parsed as `{}`, so it is `400` with an error per required field; only a request with no body framing gets the error on `body` (spec, section 4). Access lines of 4xx carry the static `errorCode`, as before.
- **Mutations:** `U8-M01`–`U8-M41`, 41 unique: 40 killed; **`U8-M36` equivalent** (reading the key with `req.get`: Node joins repeated lines with `", "`, which the key format refuses, so the result is the same `400`; `headersDistinct` is kept because it states the rule explicitly). `U8-M41` is the probe of U8-F01.
- **Limitations:** negative holdings are observed indirectly (the portfolio does not list positions with a holding ≤ 0).

### Unit 9 — Concurrency, atomicity and failures

- **Built:** `submit-order-concurrency.test.ts` (24 tests) and `submit-order-failures.test.ts` (9 tests); `test/support/order-sync.ts` (gates, `waitUntil`, `track`, `pausedBackend`, `observeWaitingOn`, `lockQueue`, `holdUserLock`, `terminateBackend`, `controllableRunner`); `test/support/commit-ack-proxy.ts`; `startOrderApplication` takes configuration overrides. No production change. U9-F01 added 19 tests of the helpers.
- **Scenarios:** section 6. **Lost outcomes:** section 6.
- **Mutations:** the plan's `M1`–`M19` plus `M8b` (the connection lost before `COMMIT`), 20 unique, applied end to end on disposable copies: 20 killed by assertions. After U9-F01 changed the synchronization helpers, `M3`, `M4`, `M16` and `M18` were repeated (4 runs, not new mutations): 4 killed with the same detectors.
- **V6 negative probe:** with the lease listener removed, Vitest reports unhandled errors (`57P01`, "Connection terminated unexpectedly") and both termination tests fail at a `waitUntil` deadline. The mutation classifier rates it **inconclusive** (deadlines only), so it is not counted as a detected mutation. It does not reproduce the process crash either (that reproduction is the Unit 3 one); it is recorded only as an observation (section 2, V6).
- **Stability:** two rounds of 10 consecutive runs of both suites, before and after U9-F01: 33/33 in every run (330/330 per round).

## 5. Mutations: summary

| Unit | Unique | Killed | Equivalent | Inconclusive or survived | Runs |
|---|---|---|---|---|---|
| 1 | 16 | 16 | 0 | 0 | 32 (two rounds) |
| 2 | 1 (`M7`) | 1 | 0 | 0 | 1 |
| 3 | 22 (20 applicable to the final code) | 20 of 20 applicable; plus `L16a`, killed on code since removed | 0 | `L17a` survived (historical, code removed); `L17b` inconclusive in revision B, killed when repeated in C | 23 (one is the `L17b` repetition) |
| 4 | 14 | 14 (revision B) | 0 | `R4`, `R13` inconclusive in revision A | 28 |
| 5 | 15 | 14 | 1 (`S12`) | 0 | 15 |
| 6 | 21 | 21 | 0 | 0 | 21 |
| 7 | 30 | 30 | 0 | 0 | 30 |
| 8 | 41 | 40 | 1 (`U8-M36`) | 0 | 41 and more (`U8-M07`, `U8-M08` and `U8-M41` repeated after U8-F01) |
| 9 | 20 | 20 | 0 | V6 probe inconclusive (not a mutation) | 24 (20, then 4 repeated) |

**The plan's mutations (section 10):**

| # | Killed at | By |
|---|---|---|
| M1 | Units 6, 9 | `U6-03`; AC-OR-09 end to end |
| M2 | Units 6, 9 | `U6-01`, `U6-02`; AC-OR-02, AC-OR-18 |
| M3 | Units 4, 9 | `R1`; CS-01–CS-17, the M16 and M18 tests, the runner tests |
| M4 | Unit 9 | CS-06, CS-17 (both orders), SO-C1 (commit) |
| M5 | Units 7, 9 | `U7-04`, `U7-05`; AC-OR-33 |
| M6 | Units 7, 9 | `U7-10`; AC-OR-32 |
| M7 | Units 2, 9 | `migrations.test.ts` |
| M8 | Units 3, 4, 9 | `L8`, `R7`; the proxy test (C) and the runner tests |
| M8b | Unit 9 | Test B (released) and the lifecycle tests |
| M9 | Units 4, 9 | `R2`; the runner test of PERS-04 |
| M10, M11, M12 | Units 6, 9 | `U6-05`, `U6-06`, `U6-07`, `U6-11`; CS-07, CS-11, CS-12, AC-OR-05, 07, 08, 14, 26 |
| M13 | Unit 9 | The CS-10 variants, A, C, CS-06 |
| M14 | Units 7, 9 | `U7-08`; AC-OR-33 |
| M15 | Units 5, 9 | `S2`; SO-C2, AC-OR-34 |
| M16 | Unit 9 | CS-01, 02, 07, CS-03, CS-11, CS-12, the M16 test |
| M17 | Units 5, 9 | `S1`; `migrations.test.ts` (`23503`) |
| M18 | Unit 9 | The M18 test only |
| M19 | Units 7, 9 | `U7-09`; AC-OR-39 |

Every mutation ran on a disposable copy of the repository. A verdict counts as killed only when Vitest reports assertion failures; a hang, a global timeout or `SIGTERM` is never counted as detection.

## 6. Concurrency, atomicity and lost outcomes (Unit 9)

All against PostgreSQL 18 over HTTP. The tests accept any outcome equal to some serial execution, never assume FIFO lock grants, and assert quantities, prices, statuses, reservations, orders and identities through the portfolio and independent queries.

| Scenario | Test | Outcome verified |
|---|---|---|
| CS-01 / AC-NF-01 | 10 concurrent `BUY`s of 100 with 550 available | Exactly 5 `FILLED` |
| CS-02 / AC-NF-02 | 3 concurrent `SELL`s of 5 with 10 shares | Exactly 2 `FILLED` |
| CS-07 | A `NEW` `SELL` reserving 5, then 2 concurrent `SELL`s of 5 | Exactly 1 `FILLED` |
| CS-14 | Same content, two identities | Both `FILLED` |
| CS-06 / AC-NF-03 | One submission sent 6 times concurrently | One order, 6 identical `201` bodies |
| CS-15 | Concurrent retries of a `REJECTED` `BUY` after the cash became enough | The `REJECTED` replay |
| CS-03 (both orders) | `SELL` then `BUY`; `BUY` then `SELL` | Both `FILLED`; `BUY` `REJECTED` and `SELL` `FILLED`, never negative |
| CS-11 (both orders) | `MARKET` and `LIMIT` `BUY`s with reservations | The first wins, the second is `REJECTED` |
| CS-12 (both orders) | `MARKET` and `LIMIT` `SELL`s with reservations | The first wins, the second is `REJECTED` |
| CS-17 / AC-OR-36 (both orders) | Same identity, different contents | `201`, then `409` |
| Plan M16 | A `BUY` waiting on the lock | Sees the holder's committed order: `REJECTED` |
| Plan M18 | A `MARKET` order waiting on the lock | Uses the price inserted while it waited |
| CS-08 | B completes while A waits for its own lock | Each result equals running alone |
| CS-09 | A portfolio read during a paused submission | The state before; after the release, the state after |
| SO-C2 | Two users, same key, concurrently | Two independent orders |
| SO-C1 (commit, rollback) | A retry waiting on the original | The identical replay; a normal evaluation |
| SO-C1, SO-C3 (released, failed) / AC-OR-29 | A retry beyond the lock timeout | `503` (`55P03` logged), nothing persisted, the key free; a later retry gets the outcome |
| CS-10 / AC-OR-37, AC-NF-04 | Failures injected in `record`, after `insert`, after `record`, and before `COMMIT` | `500`, no order, no identity, the portfolio unchanged; the retry creates the order |
| Pool exhaustion | `DB_POOL_MAX=1`, the only connection held | Another user gets `503`; nothing persisted; the key free |

**Lock evidence (V9).** N-request scenarios observe the lock queue in `pg_stat_activity` and `pg_blocking_pids`: only the first waiter is blocked by the holder itself; the others are blocked by the waiters ahead of them (PostgreSQL's tuple-lock queue), so the helpers check a queue rooted at the holder (U9-F01). Every waiting query is the runner's `select "id" from "users" where "users"."id" = $1 for update`. Forced orders pause the first request at a gate before `COMMIT` and observe the second blocked exactly by it.

**Lost outcomes (SO-C5, AC-OR-38):**

| Case | Technique | Kind | Result |
|---|---|---|---|
| A. Response lost after the commit | The runner decorator throws after the real commit returned | Simulation | `500`; one order; the retry's body equals the stored row |
| B. Backend terminated before the commit (gate released) | `pg_terminate_backend`; the lease logs `57P01` as a warning; the process stays up | Real | `500` (`ConnectionLostError`); nothing committed; the retry creates the order |
| B. Same, gate failed | As above, the work then throws | Real | `500` (`RollbackFailedError`); nothing committed; the retry creates the order |
| C. COMMIT confirmation lost | The proxy forwards `COMMIT`, withholds `CommandComplete COMMIT` and `ReadyForQuery`, closes both sockets | Real | `500` (`CommitOutcomeUnknownError`), never `503`; an independent connection sees the order and its identity; the retry gets `201` with the stored order; no duplicate |

## 7. Limitations

- **The commit-confirmation proxy** frames protocol v3 on plain connections only: it closes on `SSLRequest`. Case C is therefore not reproduced over TLS (for example on Neon).
- **V6 over HTTP** is shown positively (the process survives with the listener). The negative probe surfaces as Vitest unhandled errors, not as a process exit; the process exit was reproduced in Unit 3, in an isolated process.
- **Pool state** (connections reused or discarded) is asserted in the integration tests, not through HTTP.
- **Deadlocks:** the real-deadlock test accepts either victim; the `40P01 → 503` path is fixed by a server-raised `40P01`.
- **Not exercised on Neon:** no migration, inspection or test ran against Neon in this feature. `0003` would fail there if a `NaN` price exists; the inspection script counts them first (Phase 3).
- **Accepted design limitations** stay as in plan section 16: the lock held while the history is derived, N waiting requests holding N connections, operator-actionable connection failures answered `503`, `BEGIN` failures and connections lost before `COMMIT` answered `500`, the replay's dependence on INV-O6, instrument search answering `500` under pool exhaustion, no expiration of identities, and a non-monotonic `datetime` (D35).

## 8. Pending

- **Verify:** completed (see the status above).
- **Phase 3:**
  - the `marketdata.close` constraint (D38, PF-01), when the SO-02 test is reevaluated;
  - PF-02, which also covers the order responses (SO-04);
  - mapping instrument-search pool waits to `503`;
  - `statement_timeout`;
  - the Neon migration and inspection (ADR 0003).
- **Cancel Order:** CS-04, CS-05, CS-13 and CS-16; VAL-01 for its endpoint; whether an `Order` entity is needed.
