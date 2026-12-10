# ADR 0005 — Concurrency control and transactions

- **Status:** Accepted (2026-12-07), including the portfolio read strategy (section 4) and lock timeouts (section 5). Updated on 2026-12-09 by the order-submission plan: the transaction lifecycle and failure classification (section 6), `set_config` for the lock timeout and no `Retry-After` (section 5). Implemented with order submission (plan units 3 and 4, `9809c4c` and `295077f`); implementation note in section 6.
- **Date:** 2026-12-07
- **Related:** D8, D13, D17, D18, D19, D23–D26, D30, D32, D36, D41, D45, INV-A1–INV-A3, INV-I1, INV-I5, INV-P3, INV-P4, CS-01–CS-17; findings PERS-02, PERS-04 and API-01 ([foundation-review.md](../audits/foundation-review.md)); [order-submission plan](../specs/submit-order/plan.md)

## Context

Order submissions and cancellations read the user's derived state, decide, and write. The invariants they must satisfy:
- **Atomicity (D18):** each operation persists completely or not at all.
- **Per-user serializability (D25):** concurrent operations of a user produce the result of some sequential order.
- **Financial independence between users (D26).**
- **Idempotency under concurrent retries (D17).**
- **Portfolio reads:** read-after-write (D23) and never a partial operation (D24).

## Options

| Option | Advantages | Costs |
|---|---|---|
| **A. Per-user pessimistic lock.** Each operation runs in a `READ COMMITTED` transaction that first runs `SELECT … FROM users WHERE id = $1 FOR UPDATE`. | Simple and deterministic, with no retry loops. It serializes the operations of one user (D25) and never makes one user wait for another's lock. The lookup also detects an unknown user. | Every financial operation must take the lock first. One user's operations queue up. |
| B. `SERIALIZABLE` isolation with retries | The database detects the anomalies. | Needs retry loops, and their interaction with idempotency. Predicate locks over aggregate reads can abort transactions of unrelated users (false positives). |
| C. Advisory locks (`pg_advisory_xact_lock(userId)`) | Same semantics as A, and no row is needed. | The lock is invisible in the schema and needs a key namespace. No advantage, since the `users` row exists. |
| D. Optimistic version column on `users` | No blocking. | Needs a schema change and retries. |
| E. Conditional updates on materialized balances | Very fast. | Requires precomputed state, which ADR 0004 rejects. |

## Decision

### 1. Rules for financial operations

Order submission and cancellation are financial operations.

1. **Lock first.** Every financial operation acquires the user's lock **before** it reads any of that user's financial state: orders, reservations, the idempotency record. Nothing read before the lock may influence a decision.
2. **One transaction.** The lock, every query, the validations and the persistence run in the **same** transaction. This is enforced through `TransactionRunner.runForUser(userId, work)`:
   - `TransactionRunner` is an **application port**: an interface in `src/application/ports/`. The use cases depend only on that interface.
   - Its concrete implementation (`DrizzleTransactionRunner`) belongs to `src/infrastructure/persistence/`, and the composition root injects it. Neither the application nor the domain imports Drizzle, `pg` or SQL concepts, which keeps the dependencies pointing inward (ADR 0001).
   - `work` receives repositories bound to that transaction (also ports, implemented in infrastructure). It is the only way to perform a financial write.
3. **Isolation: `READ COMMITTED`.** Each statement after the lock sees every previously committed write of that user. Under `REPEATABLE READ`, the snapshot would date from the first statement, and a write committed between that snapshot and obtaining the lock would be missed.
4. **Commit or roll back as a whole (D18).** Any exception rolls back everything, including the lock.

### 2. Lock acquisition order

- **Order:** the `users` row of the operation's user is always acquired first. Any row-level lock taken afterwards belongs to that same user, or is compatible with the locks of other transactions:
  - the `orders` row updated by a cancellation;
  - the `users` key-share lock taken by the foreign key of an `orders` insert, which the transaction already holds in a stronger mode;
  - the key-share lock that the composite foreign key of `order_submissions` takes on the order the same transaction has just inserted;
  - the key-share lock that an `orders` insert takes on its `instruments` row, compatible with the key-share locks of other users' inserts. Nothing in the application locks `instruments` rows in a stronger mode.
- **No two users:** an operation never locks two users' rows. If a future operation needs that, it must lock them in ascending user id order, and this ADR must be updated.
- **Cancellation:** the order is read once before the lock, **only** to find its owner, and that result is discarded. Under the lock the order is re-read and the decision is made on that second read. If Q2 makes the request carry the user id, the pre-lock read disappears: lock that user, then verify ownership under the lock. **Resolved (2026-12-10):** Q2 was resolved as D46, so the request carries the user id and there is no read before the lock; implemented with order cancellation (`7d6c5f2`; cancel-order spec, section 3).

### 3. Deadlocks are not ruled out absolutely

The consistent acquisition order prevents lock-order deadlocks between this system's own transactions. It does **not** guarantee their absence in every case. Possible sources:
- manual sessions, maintenance scripts or future code that does not follow these rules;
- locks that PostgreSQL takes implicitly, for example on foreign keys or unique-index checks, in interleavings that are not foreseen.

PostgreSQL detects deadlocks and aborts one of the transactions (SQLSTATE `40P01`). That transaction is rolled back entirely, so the invariants still hold. The client receives an error and may retry; with an idempotency identity, the retry is safe.

### 4. Portfolio read strategy (Accepted)

A portfolio read takes no user lock. It needs the user's orders, the instruments involved and the latest prices.

| Option | Advantages | Costs |
|---|---|---|
| A. A single `SELECT` of the user's orders, plus separate reads of the reference data | Minimal. It holds today: every operation changes exactly one `orders` row, so one statement sees each operation entirely or not at all. | Depends on that property. An operation that changes several rows, or a read that spans tables, would silently break INV-P4. |
| **B. One `REPEATABLE READ READ ONLY` transaction for all the reads** | Every query sees the same snapshot, so INV-P4 holds **by construction**, whatever an operation writes. In PostgreSQL, read-only transactions under `REPEATABLE READ` do not fail with serialization errors. | One extra transaction, which costs very little. |

**Decision: B.** It guarantees INV-P4 without depending on how operations are written.
- **Same transaction:** every query the portfolio needs runs inside the same `REPEATABLE READ READ ONLY` transaction: the user's existence, the orders, the instruments and the latest prices.
- **No user lock:** a concurrent operation does not block the read, and the read does not block the operation.
- **Read-after-write (D23):** holds because responses are sent only after the commit, against a single primary database.
- **Lifecycle:** the read runner uses the same explicit lifecycle as financial operations (section 6), with `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` and no lock.

### 5. Lock waits (Accepted)

- **Timeout:** each financial transaction sets the lock timeout from the configuration (`DB_LOCK_TIMEOUT_MS`, default 5000 ms), inside the transaction and before the user lock is requested.
  - **Statement:** `SELECT set_config('lock_timeout', $1, true)`. It takes a bind parameter, so the value needs no `sql.raw` (finding PERS-04).
  - **Scope:** its third argument makes it local to the transaction, like `SET LOCAL`, so pooled connections are never left with altered settings.
- **Rollback:** a lock timeout (`55P03`) or a deadlock (`40P01`) aborts the statement. The transaction runner rolls the whole transaction back, so no order, status change or idempotency record persists (INV-A1). The `503` is answered only once that rollback is confirmed (section 6).
- **Response:** HTTP **503** in the agreed RFC 9457 format, with a stable `code` that marks the error as retryable. The body is fixed in the feature specs.
- **No `Retry-After`** (finding API-01, decided 2026-12-09). There is no meaningful estimate, because contention is per user and transient, and a fixed value would invite synchronized retries. The `code` and D45 already define the retry semantics.
- **Logging:** the error is logged with its request id, code and SQLSTATE. The client never receives SQL, stack traces or internal details (ADR 0008).
- **No automatic retries:** neither the server nor the transaction runner retries for now.
- **Technical errors vs. financial rejections:** a timeout or deadlock is a technical failure. It never produces a `REJECTED` order or any persisted outcome (D36). `REJECTED` stays reserved for insufficient available cash or shares (D8).
- **Client retries:** they are expected to reuse the same submission identity, so a retry after a 503 cannot duplicate an order (D17, D32, INV-I1). The identity is the `Idempotency-Key` header (D41).

### 6. Transaction lifecycle and failure classification (Accepted 2026-12-09)

Decided in the [order-submission plan](../specs/submit-order/plan.md) (T2, T4 and section 5), from an inspection of the installed drizzle-orm 0.45.4, pg 8.23.1 and pg-pool 3.14.0.

**Why not Drizzle's `transaction()`:**
- It issues `BEGIN` outside its `try`, so a failed `BEGIN` leaks a pooled connection.
- A failed `ROLLBACK` replaces the original error, which may be the `55P03` that must be classified.
- It checks neither the `COMMIT` command tag nor the transaction status.
- It always returns the connection to the pool.

Under those conditions D45 cannot be guaranteed.

**Decision: an explicit lifecycle on the acquired connection.** The runners take a connection from the pool and issue `BEGIN`, `COMMIT` and `ROLLBACK` themselves, with static SQL. Drizzle is used only for the repositories' queries, through `drizzle({ client, schema })`. One infrastructure module implements it for both runners:
- `DrizzleTransactionRunner`: `READ COMMITTED`, the lock timeout and the user lock;
- `DrizzleReadTransactionRunner`: `REPEATABLE READ READ ONLY`, with no lock.

**Connection lease:**
- **Listener.** An `'error'` listener is attached as soon as the connection is acquired. pg-pool removes its own listener while a connection is checked out, and pg emits `'error'` on an unexpected disconnection, even with a query in progress; without a listener, the process would crash.
- **Release exactly once.** Our listener is removed just before the release.
- **Return or discard.** The connection returns to the pool only if it is healthy and its transaction status is idle (`'I'`). It is discarded after an uncertain commit, an unconfirmed rollback, an invalid transaction state or a connection error.

**Phases and answers:**

| Phase | Failure | Answer |
|---|---|---|
| Acquiring a connection | Any error of `pool.connect()` | `503` |
| `BEGIN` | Any | `500` |
| Lock timeout, user lock, work | `55P03` or `40P01` with a **confirmed rollback** | `503` |
| User lock | No row | `404 user-not-found`, after a confirmed rollback |
| Work | An application error with a confirmed rollback | Its own status |
| Any phase before `COMMIT` | Rollback not confirmed | `500` |
| `COMMIT` | Any error, or a command tag other than `COMMIT` | `500`, **never `503`** |

A **confirmed rollback** is a `ROLLBACK` that resolved without error, with the tag `ROLLBACK`, on a healthy connection whose status is then idle.

**`pool.connect()` failures are all `503`: a deliberate operational decision.**
- None can have effects, because the attempt has no transaction yet.
- Some are transient: queue or connection timeouts, refused connections, `53300`, `57P03`, and shutdown.
- Others need an operator and do not resolve by retrying: authentication (`28P01`), a missing database (`3D000`) and other configuration errors.
- The statement made to the client ("temporarily unavailable, no effect") is true in every case, and the client's correct behavior does not change. The original error is kept as `cause`, so its code reaches the logs (ADR 0008). Alerting and log levels are Phase 3 operability concerns.

**A `BEGIN` failure, or a connection lost before `COMMIT`,** is `500` even though nothing was committed. D45 keeps a closed list of `503` causes, and the client retries in either case.

**Bounded waits (finding PERS-02):** the pool sets two values from the configuration.
- `connectionTimeoutMillis` from `DB_CONNECTION_TIMEOUT_MS`, default 5000.
- `idle_in_transaction_session_timeout` from `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`, default 10000. The server ends a session left idle inside a transaction, which releases its locks. **Update (Phase 3, 2026-12-10):** Neon ignores this startup parameter, pooled or direct, and keeps its own 5 minutes. Accepted as limitation N4 ([neon-inspection.md](../audits/neon-inspection.md)); the code is unchanged.

**Explicit isolation:** `BEGIN ISOLATION LEVEL READ COMMITTED` is written out even though it is PostgreSQL's default, so that a different `default_transaction_isolation` on the server cannot change it.

**Instrument search** keeps using the general client. Under pool exhaustion it answers `500` after the connection timeout; mapping that to `503` is a Phase 3 task. **Update (Phase 3, 2026-12-10):** not mapped; accepted as a limitation ([hardening plan](../specs/hardening/plan.md), section 2). A search has no side effects, and either status tells the client that the request failed.

**Implementation note (2026-12-09, order submission, units 3 and 4).** Built as `TransactionLifecycle` and `ConnectionLease` in `infrastructure/persistence/transaction-lifecycle.ts`. The decision above holds; Implement made it stricter, with each adjustment approved and recorded in the [order-submission plan](../specs/submit-order/plan.md), section 17:
- A failed `BEGIN` always discards the connection, and after `BEGIN` the status must be `'T'` (DV-01, DV-02).
- A connection already broken before the commit sends no `COMMIT`: `500` with a known outcome (nothing committed). A status of `'I'` before `COMMIT` means the work ended the transaction itself: `500` (DV-03, DV-04).
- A confirmed rollback also requires the transaction to be open (`'T'`) or aborted (`'E'`) before the `ROLLBACK`, and a broken connection gets no `ROLLBACK` at all (DV-05, finding U3-01).
- The lease logs only the first error of a connection; infrastructure failures are distinct error types, all answered `500` (DV-08).
- `55P03` and `40P01` are recognized inside the runner's work, only on the statement's own error (DV-09); the lifecycle rethrows them only after a confirmed rollback, so commit-phase failures stay `500`.
- The three timeouts are bounded to 1..2147483647 ms (DV-06, DV-10).

Evidence (V4, V6, V7, mutations, the lost-outcome scenarios): [implementation record](../specs/submit-order/implementation.md).

## Financial independence vs. technical contention

- **Financial independence (D26), guaranteed:** a user's outcome depends only on that user's orders and on market data. User locks are per row, so one user never waits for another's lock, and no decision reads another user's data.
- **Technical contention, not eliminated:** all users share the connection pool, the database CPU and I/O, and the HTTP process. Heavy activity from one user can delay other users' requests, for example by exhausting the pool. That affects latency, never results. It is mitigated by the pool size, the lock timeout, the connection timeout (section 6) and short transactions, and is not a correctness concern. Requests of one user that wait for that user's lock each hold a pooled connection while they wait.

## Consequences

- Concurrency scenarios (CS-*) run against real PostgreSQL, with parallel requests on separate pool connections.
- Fault scenarios (CS-10, CS-16) inject a failing repository through the composition root, inside the transaction. The composition root offers one test-only hook that decorates the `TransactionRunner` (order-submission plan, T16).
- Concurrency tests never depend on the order in which PostgreSQL grants queued locks. They identify the backends involved explicitly, and do not assume which transaction a deadlock aborts (order-submission plan, section 10).
- The rebuild of account state under the lock grows with the user's history (ADR 0004), which lengthens the time the lock is held.
