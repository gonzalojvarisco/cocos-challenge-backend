# ADR 0005 — Concurrency control and transactions

- **Status:** Accepted (2026-12-07), including the portfolio read strategy (section 4) and lock timeouts (section 5).
- **Date:** 2026-12-07
- **Related:** D8, D13, D17, D18, D19, D23–D26, D30, D32, D36, INV-A1–INV-A3, INV-I1, INV-I5, INV-P3, INV-P4, CS-01–CS-16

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

- **Order:** the `users` row of the operation's user is always acquired first. Any row-level lock taken afterwards belongs to that same user: the `orders` row updated by a cancellation, and the `users` key-share lock taken by the foreign key of an insert, which the transaction already holds in a stronger mode.
- **No two users:** an operation never locks two users' rows. If a future operation needs that, it must lock them in ascending user id order, and this ADR must be updated.
- **Cancellation:** the order is read once before the lock, **only** to find its owner, and that result is discarded. Under the lock the order is re-read and the decision is made on that second read. If Q2 makes the request carry the user id, the pre-lock read disappears: lock that user, then verify ownership under the lock.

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

### 5. Lock waits (Accepted)

- **Timeout:** each financial transaction sets `SET LOCAL lock_timeout` from the configuration (`DB_LOCK_TIMEOUT_MS`, default 5000 ms). It is set inside the transaction, before the user lock is requested. `SET LOCAL` limits it to that transaction, so pooled connections are never left with altered settings.
- **Rollback:** a lock timeout (`55P03`) or a deadlock (`40P01`) aborts the statement. The transaction runner rolls the whole transaction back, so no order, status change or idempotency record persists (INV-A1).
- **Response:** HTTP **503** in the agreed RFC 9457 format, with a stable `code` that marks the error as retryable. The final body and headers are fixed in the feature specs.
- **Logging:** the error is logged with its request id, code and SQLSTATE. The client never receives SQL, stack traces or internal details (ADR 0008).
- **No automatic retries:** neither the server nor the transaction runner retries for now.
- **Technical errors vs. financial rejections:** a timeout or deadlock is a technical failure. It never produces a `REJECTED` order or any persisted outcome (D36). `REJECTED` stays reserved for insufficient available cash or shares (D8).
- **Client retries:** they are expected to reuse the same submission identity, so a retry after a 503 cannot duplicate an order (D17, D32, INV-I1). The contract for supplying the identity is defined by Q1.

## Financial independence vs. technical contention

- **Financial independence (D26), guaranteed:** a user's outcome depends only on that user's orders and on market data. User locks are per row, so one user never waits for another's lock, and no decision reads another user's data.
- **Technical contention, not eliminated:** all users share the connection pool, the database CPU and I/O, and the HTTP process. Heavy activity from one user can delay other users' requests, for example by exhausting the pool. That affects latency, never results. It is mitigated by the pool size, the lock timeout and short transactions, and is not a correctness concern.

## Consequences

- Concurrency scenarios (CS-*) run against real PostgreSQL, with parallel requests on separate pool connections.
- Fault scenarios (CS-10, CS-16) inject a failing repository through the composition root, inside the transaction.
- The rebuild of account state under the lock grows with the user's history (ADR 0004), which lengthens the time the lock is held.
