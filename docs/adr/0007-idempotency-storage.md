# ADR 0007 — Idempotency storage

- **Status:** Accepted (2026-12-09).
  - 2026-12-07: accepted conceptually; the identity is kept in a separate table.
  - 2026-12-09: final design, approved with the [order-submission plan](../specs/submit-order/plan.md) (T6, T7, T8), after Q1 was resolved by D41.
  - Implemented with order submission: storage in `0f47bb1` (unit 5), use case in `0be5e14` (unit 7), endpoint in `ac93a3d` (unit 8). The table is migration `0005`; the unique constraint it references, `0004` (ADR 0006).
- **Date:** 2026-12-07; final design 2026-12-09
- **Related:** D17, D18, D26, D32, D41, D45, INV-O5, INV-O6, INV-I1–INV-I4, CS-06, CS-14, CS-15, CS-17, ADR 0005, ADR 0006

## Context

- **D17 and D32:** at most one order exists per submission identity.
- **The identity (D41)** is the `Idempotency-Key` header, scoped per user.
- **Concurrent retries** must still produce a single order (CS-06).
- **A retry of a `REJECTED` order** never creates a new order (CS-15).
- **Same identity, same content (D41):** the replay. It returns the original `201` body, independent of later changes to prices, balances, holdings or the order's status.
- **Same identity, different content (D41):** `409 idempotency-key-reused` (CS-17).
- **Content** is the validated command, compared by value: `1000` and `1000.00` are the same value; `quantity` and `amount` are different content.
- **Atomicity (D18):** the order and its identity record are persisted in the same transaction, or neither is.

## Options

### Where the identity is stored

| Option | Advantages | Costs |
|---|---|---|
| **A. A separate table, `order_submissions`** | `orders` stays a pure ledger. It can hold what the replay and the comparison need | One more table and one more insert in the transaction |
| B. Columns on `orders`, with a unique constraint per user | Single insert, no join | Mixes the transport concern into the ledger; historical orders get NULL keys |
| C. Outside the database (memory, Redis) | Fast | Not atomic with the order (breaks D18); lost on restart; a new dependency |

### What is stored for the replay

| Option | Advantages | Costs |
|---|---|---|
| Full snapshot of the response in columns | Self-contained | Duplicates `orders` columns |
| **Only the original status; the rest is rebuilt from the joined order** | Status is the only part of the result that can change (INV-O5); every other attribute of an order never changes (INV-O6) | Depends on INV-O6 |
| Nothing; derive the status (`CANCELLED` implies `NEW`) | No storage | Ties the replay to the transition graph: a future transition would silently break replays |
| The response body as `jsonb` | Byte-for-byte replay | Couples persistence to the HTTP representation; an unconstrained blob of financial data |

### How content is compared

| Option | Advantages | Costs |
|---|---|---|
| **Value comparison; only the requested amount is stored, the rest is compared against the joined order** | Exact, with no canonical serialization, no hashing and no duplicated data | Reads two tables |
| Every command column in the table | Self-contained | Duplicates the order's attributes |
| A hash fingerprint of a canonical serialization | One fixed-size column | Needs a canonicalization rule; brings nothing, since the comparison reads one row by primary key |
| Canonical JSON text | Readable | Fragile canonicalization (`1000` vs `1000.00`) |

## Decision

Option A, with the original status stored and the content compared by value.

### Table (migration 0005; its target constraint, migration 0004; ADR 0006)

| Column | Type | Null | Meaning |
|---|---|---|---|
| `userid` | `integer` | NOT NULL | The identity's scope |
| `idempotency_key` | `varchar(255) COLLATE "C"` | NOT NULL | The normalized key, without quotes |
| `orderid` | `integer` | NOT NULL | The order the identity is bound to |
| `amount` | `numeric(10,2)` | NULL | The requested amount; NULL when the order was requested by quantity |
| `status` | `varchar(20)` | NOT NULL | The order's original status |

| Constraint | Definition | Purpose |
|---|---|---|
| `order_submissions_pkey` | `PRIMARY KEY (userid, idempotency_key)` | One order per identity, scoped per user; it also serves the lookup |
| `order_submissions_orderid_key` | `UNIQUE (orderid)` | One identity per order |
| `order_submissions_userid_orderid_fkey` | `FOREIGN KEY (userid, orderid) REFERENCES orders (userid, id)` | An identity can only reference an order of its own user. Needs `orders_userid_id_key UNIQUE (userid, id)` (ADR 0006) |
| `order_submissions_idempotency_key_check` | `idempotency_key ~ '^[A-Za-z0-9._~-]{1,255}$'` | The D41 format, as a second line of defense |
| `order_submissions_amount_check` | `amount IS NULL OR (amount > 0 AND amount <> 'NaN')` | A stored amount is positive and a number |
| `order_submissions_status_check` | `status IN ('NEW', 'FILLED', 'REJECTED')` | Submission never creates `CANCELLED` |

**Design choices:**
- **The natural key is the primary key.** A surrogate `id` would have no use.
- **No separate foreign key to `users`.** The composite foreign key requires the order to exist with that `userid`, and `orders.userid` already references `users`, so the user's existence holds transitively.
- **`COLLATE "C"`.** Key equality is byte-wise and independent of the database's default collation, so keys are compared exactly, with case (D41).
- **No other index:** the primary key and the unique constraint cover every access path.

**Removed from the conceptual design of 2026-12-07:**
- the request fingerprint (D41 compares by value);
- the creation time (`orders.datetime` holds it).

### Content comparison

The content matches if and only if:
- `instrumentId`, `side` and `type` equal the order's;
- for `LIMIT`, the limit price equals the order's price in cents; for `MARKET`, the request has no price;
- for a request by quantity, the stored `amount` is NULL and the quantity equals the order's size;
- for a request by amount, the stored `amount` equals it in cents.

### Replay

- **Rebuilt from two sources:** the order's id, instrument, side, type, size, price and datetime come from the joined order; the status comes from `order_submissions`.
- **Independent of later changes:** it reads no market data, so it does not depend on later changes of prices, balances, holdings or the order's status (AC-OR-32, AC-OR-39).
- **Validated before the commit:** the rebuilt result passes the same validation as a new one, before the transaction commits (order-submission plan, T12).

### Transaction and concurrency

The identity is looked up and written in the same transaction as the order, under the per-user lock of ADR 0005, after the lock and before any other read.
- **Serialization:** the lock serializes concurrent retries of the same user. A retry waiting for the lock sees the committed identity under `READ COMMITTED` and receives the replay.
- **Safety net:** the primary key backs up the lock. A violation would mean the lock was bypassed: it is a `500`, never a replay or a `409`.
- **Scope:** keys are scoped per user (D26): the same key under two users is two identities.

## Consequences

- The replay depends on INV-O6: an order's attributes, other than its status on cancellation, never change. A manual edit of `orders` would change replays.
- Historical orders have no identity record, which is valid. No backfill is needed.
- **No expiration or cleanup.** Identity records are not expired or cleaned up unless a justified need arises, which would get its own decision. The table grows with the number of submitted orders.
- If the identity contract of D41 changes, this ADR is revisited.
