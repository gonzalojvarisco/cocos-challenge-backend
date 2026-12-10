# Submit Order — Technical plan

- **Status:** Completed (2026-12-10). Approved (2026-12-09), including T1–T17 and the precisions approved in two review rounds (transaction lifecycle, referential integrity of `order_submissions`, result validation, HTTP validation, testing and mutations). Implemented in units 1–9 (`a67756b` to `c889276`) and documented in unit 10 (`c745815`); the deviations approved during Implement are in section 17, and the evidence in [implementation.md](implementation.md). Verify completed ([submit-order-review.md](../../audits/submit-order-review.md)), with SO-01 to SO-03 resolved (`65ae0f4`) and SO-04 deferred to Phase 3 within PF-02; Postman `Submit Order` folder run against the local API (README, "Postman collection").
- **Baseline:** commit `6a6e0ac`; [spec.md](spec.md) (Approved).
- **Scope:** how the approved specification is built. Rules are referenced by id (`D#`, `A#`, `INV-*`, `CS-*`, `AC-*`) and not restated.

This plan separates three kinds of statements:
- **Decided:** approved technical decisions (sections 2–11).
- **Verify in Implement:** facts about library or database behavior that the design relies on and that Implement must confirm before building on them (section 14). If one does not hold, the affected decision returns for approval before any workaround.
- **Limitations:** accepted, documented consequences (section 16).

## 1. Summary

`POST /users/{userId}/orders` checks the media type, validates the path, the `Idempotency-Key` header and the body together, and calls the `SubmitOrder` use case. The use case runs entirely inside `TransactionRunner.runForUser`, which takes a connection, opens a `READ COMMITTED` transaction, bounds lock waits and locks the user's row before anything else (ADR 0005). Under the lock it resolves the identity (replay or `409`), validates the instrument, the price and the quantity, derives the account state from the order history (ADR 0004), decides the status, and writes the order and its identity record. The result is validated before the commit; the presenter turns it into the response after the commit.

The transaction lifecycle (`BEGIN`, `COMMIT`, `ROLLBACK`) is controlled explicitly on the acquired connection, not through Drizzle's `transaction()` (T2), so that every failure is classified by phase and a `503` is answered only when the current attempt certainly left no new effects (D45).

Schema changes: two migrations. `0003` excludes `NaN` from order prices (PF-01). `0004` adds `UNIQUE (userid, id)` to `orders` and the `order_submissions` table (ADR 0007). No new dependency.

## 2. Technical decisions

Each decision lists the alternatives considered. The option marked **(decided)** was approved with this plan.

### T1. The `TransactionRunner` port

```ts
// src/application/ports/transaction-runner.ts
interface TransactionRunner {
  runForUser<T>(userId: number, work: (repositories: TransactionalRepositories) => Promise<T>): Promise<T>;
}
interface TransactionalRepositories {
  readonly instruments: InstrumentRepository;        // existing
  readonly marketData: MarketDataRepository;         // existing
  readonly orders: OrderRepository & OrderWriter;    // existing reads + new write
  readonly submissions: OrderSubmissionRepository;   // new
}
```

Unknown user:

| Option | Advantages | Costs |
|---|---|---|
| **A. The runner rejects with `NotFoundError('user-not-found')` when the lock finds no row, and never calls `work` (decided)** | A user that does not exist cannot be locked. One rule for submission and cancellation; the same code as the portfolio | Infrastructure constructs an application error (an inward dependency, allowed by ADR 0001) |
| B. The runner passes `work` a `userExists` flag | The use case decides | Every operation must remember to check it, with the risk of running `work` without an effective lock |

- The transactional repositories reuse `TransactionBinding`: they exist only inside `work`, and any use after the binding is closed throws before running SQL.
- `ReadRepositories.orders` stays typed as `OrderRepository`, so a read snapshot cannot write.

### T2. Connection acquisition, explicit lifecycle and bounded waits (PERS-02)

**Library evidence** (inspected on 2026-12-09 in the installed versions: drizzle-orm 0.45.4, pg 8.23.1, pg-pool 3.14.0):

| Library | Observed behavior | Consequence |
|---|---|---|
| Drizzle, `NodePgSession.transaction` | With a `Pool`, it calls `connect()` itself and issues `begin` **outside** its `try`: if `BEGIN` fails, the connection is never released | Pool slots can leak |
| Drizzle | A failed `COMMIT` falls into the `catch`, which issues `ROLLBACK`; if that fails too, the rollback error replaces the commit error | The caller cannot tell the commit phase from the work phase |
| Drizzle | When `work` fails and `ROLLBACK` fails, the original error (for example SQLSTATE `55P03`) is lost | A lock timeout cannot be classified |
| Drizzle | Neither the `COMMIT` command tag nor the transaction status is checked. `COMMIT` on an aborted transaction answers with the tag `ROLLBACK` and no error | A swallowed error would be reported as a success |
| Drizzle | It always releases with `release()` and no error | A live connection left in state `T` or `E` would return to the pool |
| Drizzle | With a client that is not a pool, it neither connects nor releases | The caller owns the connection |
| Drizzle | The driver returns `TIMESTAMP` as text and the column maps it; a raw `client.query` uses pg's default parser, in local time | PERS-03: data is read only through Drizzle |
| Drizzle | `pg-core` columns have no collation support | T8 uses a custom type |
| pg-pool | On checkout it removes its own `'error'` listener from the client (`index.js` line 344) and restores it on release (line 385) | A checked-out client has no listener |
| pg-pool | `release` may be called once; a second call throws. It destroys the client when given an error, or when the client is not queryable or is ending | Release exactly once; pass an error to discard |
| pg-pool | `connect()` fails with: a queue timeout (`timeout exceeded when trying to connect`), a new-connection timeout (`Connection terminated due to connection timeout`, with `cause`), driver or server errors, or `Cannot use a pool after calling end on the pool` | Section 5 classifies them |
| pg | An unexpected disconnection rejects the pending queries **and** emits `'error'` on the client, even with a query in progress (`client.js` lines 203–222 and 416–422) | Without a listener, the process crashes |
| pg | `getTransactionStatus()` is public and typed (`'I'`, `'T'`, `'E'`), updated on every `ReadyForQuery` | Used to confirm the transaction state |
| pg | `idle_in_transaction_session_timeout` is a connection parameter (`client.js` line 564) | Configured on the pool |

**Decision:** `drizzle(client).transaction()` cannot guarantee D45: it does not separate phases, can lose the original error, does not confirm the rollback, does not check the commit result and does not decide which connections to discard.

| Option | Advantages | Costs |
|---|---|---|
| **A. An explicit lifecycle on the acquired connection (decided)**: the runner takes the connection, issues `BEGIN`, `COMMIT` and `ROLLBACK` itself with static SQL, and uses Drizzle (`drizzle({ client, schema })`) only for the repositories' queries | Every phase and outcome is known; the original error is kept; connections in doubt are discarded | About one small module of infrastructure code, tested in isolation |
| B. Drizzle's `transaction()` with phase flags around it | Less code | Cannot recover a replaced error or check the commit tag; the `BEGIN` leak remains on the pool path |

**Scope (decided):** one shared module, `src/infrastructure/persistence/transaction-lifecycle.ts`, used by both runners:
- `DrizzleTransactionRunner`: `READ COMMITTED`, with the lock timeout and the user lock.
- `DrizzleReadTransactionRunner`: `REPEATABLE READ READ ONLY`. It stops using `db.transaction`. The portfolio's behavior changes only under pool exhaustion: it answers `503` instead of waiting indefinitely. Covered by a regression test.

Instrument search keeps using the general client: with an exhausted pool it now fails with `500` after the connection timeout instead of waiting indefinitely (section 16).

**Pool settings (decided):** configurable through two new environment variables, validated by `loadConfig`.

| Variable | Default | Effect |
|---|---|---|
| `DB_CONNECTION_TIMEOUT_MS` | 5000 | `connectionTimeoutMillis`: the longest wait for a pooled connection |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` | 10000 | `idle_in_transaction_session_timeout` on every connection: the server ends a session left idle inside a transaction, which releases its locks. It must exceed the longest legitimate gap between two statements of a transaction |

Lifecycle, connection lease and classification: section 5.

### T3. Transaction setup (ADR 0005, PERS-04)

```sql
BEGIN ISOLATION LEVEL READ COMMITTED;            -- explicit, whatever the server default
SELECT set_config('lock_timeout', $1, true);     -- $1 = String(DB_LOCK_TIMEOUT_MS); local to the transaction
SELECT id FROM users WHERE id = $1 FOR UPDATE;   -- through Drizzle (.for('update')); no row → 404 user-not-found
```

- The isolation level is explicit so that a different `default_transaction_isolation` on the server (for example on Neon) cannot change it.
- `set_config(…, true)` replaces `SET LOCAL`: it takes a bind parameter, which avoids `sql.raw` (PERS-04), and is equally local to the transaction. It runs before the lock, as ADR 0005 §5 requires.

### T4. Failure classification (D45, NFR-10)

A `503` requires confirmed absence of new effects of the current attempt. It is answered only for:
- any failure of `pool.connect()` (no transaction exists for this attempt);
- SQLSTATE `55P03` (lock timeout) or `40P01` (deadlock) raised in the lock or work phase, **with a confirmed rollback**.

Everything else is `500`, or the `ApplicationError` of the use case after a confirmed rollback. A failure in the commit phase is **never** `503`. The full table is in section 5. There are no automatic retries (ADR 0005).

**`pool.connect()` failures are all `503`: a deliberate operational decision.**
- None of them can have effects: the attempt has no transaction.
- They include transient causes (queue or connection timeout, refused connection, `53300` too many connections, `57P03` server starting) and the pool ending during shutdown. For these, retrying is the right client behavior.
- They also include causes that need an operator and do **not** resolve by retrying: authentication (`28P01`), a missing database (`3D000`) or other configuration errors. They are still answered `503`, because the statement made to the client ("temporarily unavailable, no effect") is true, and the client's correct behavior (retry later with the same key) does not change.
- The original error is kept as `cause`, so its code reaches the logs through the allowlist (ADR 0008). Telling operator-actionable causes apart, alerting and log levels are Phase 3 operability concerns.
- Rejected alternative: classifying configuration SQLSTATEs as `500`. It needs a list to maintain and changes nothing for the client.

### T5. No `Retry-After` (API-01)

| Option | Advantages | Costs |
|---|---|---|
| **A. Do not send it (decided)** | There is no meaningful estimate: contention is per user and transient. A fixed value invites synchronized retries. The `code` and D45 already define the retry semantics | Generic clients that look for the header use their own backoff |
| B. `Retry-After: 1` on every `503 temporarily-unavailable` | A standard hint (RFC 9110) | An arbitrary value; one more header in the contract and the tests |

The contract of the spec is unchanged. API-01 is resolved as "decided: not sent".

### T6. What is stored to replay the original result (ADR 0007)

The replay must return the original body even after the order's status changes (AC-OR-32) or the market data changes (AC-OR-39).

| Option | Stores | Advantages | Costs |
|---|---|---|---|
| A. Full snapshot in columns | Status, quantity, price, datetime | Self-contained | Duplicates four `orders` columns |
| **B. Only the original status; the rest is rebuilt from the joined order (decided)** | `status` | Status is the only part of the result that can change (INV-O5). Id, size, price, datetime, instrument, side and type never change (INV-O6). One column | Depends on INV-O6, which the code guarantees: the only update of an order is its status |
| B'. Nothing; derive the status (`CANCELLED` implies it was `NEW`) | — | No storage | Ties the replay to the transition graph. A future transition such as `NEW → FILLED` (LIMIT execution, excluded today by A3) would silently break replays |
| C. The response body (`jsonb`) | The HTTP body | Byte-for-byte replay | Couples persistence to the HTTP representation; stores financial data in an unconstrained blob |

### T7. Content comparison (D41)

| Option | Advantages | Costs |
|---|---|---|
| **i. Value comparison with the minimum extra data: only the requested `amount` (NULL in quantity mode) is stored; everything else is compared against the joined order (decided)** | Exact (`bigint` cents and integers). No canonical serialization, no hashing, no duplicated data (INV-O6) | The comparison reads two tables |
| ii. Every command column in `order_submissions` | Self-contained | Duplicates instrument, side, type, price and quantity |
| iii. A SHA-256 fingerprint of a canonical serialization | One fixed-size column | Needs a canonicalization rule. Brings nothing: the comparison reads one row by primary key |
| iv. Canonical JSON text | Readable | The same fragile canonicalization (`1000` vs `1000.00`) |

`matchesSubmission(command, recorded)`, a pure function, is true if and only if:
- `instrumentId`, `side` and `type` equal the order's;
- for `LIMIT`, the limit price equals `order.price` in cents; for `MARKET`, the command has no price;
- in quantity mode, `recorded.amount` is NULL and the quantity equals `order.size`;
- in amount mode, `recorded.amount` equals the amount in cents.

Property order does not matter, because the parsed command is compared; `1000` and `1000.00` are the same cents.

### T8. The `order_submissions` table and its referential integrity

**On `orders`** (migration `0004`): `orders_userid_id_key UNIQUE (userid, id)`. It is the target of the composite foreign key; `id` stays the primary key. Cost: one more index maintained on each order insert.

**Table:**

| Column | Type | Null | Meaning |
|---|---|---|---|
| `userid` | `integer` | NOT NULL | The identity's scope |
| `idempotency_key` | `varchar(255) COLLATE "C"` | NOT NULL | The normalized key (no quotes) |
| `orderid` | `integer` | NOT NULL | The order the identity is bound to |
| `amount` | `numeric(10,2)` | NULL | The requested amount; NULL in quantity mode |
| `status` | `varchar(20)` | NOT NULL | The original status |

**Constraints:**

| Name | Definition | Purpose |
|---|---|---|
| `order_submissions_pkey` | `PRIMARY KEY (userid, idempotency_key)` | One order per identity, scoped per user (D41, ADR 0007). It also serves the lookup. A surrogate `id` has no use |
| `order_submissions_orderid_key` | `UNIQUE (orderid)` | One identity per order (1:1) |
| `order_submissions_userid_orderid_fkey` | `FOREIGN KEY (userid, orderid) REFERENCES orders (userid, id)` | An identity can only reference an order of the same user |
| `order_submissions_idempotency_key_check` | `idempotency_key ~ '^[A-Za-z0-9._~-]{1,255}$'` | The D41 format, as a second line of defense |
| `order_submissions_amount_check` | `amount IS NULL OR (amount > 0 AND amount <> 'NaN')` | A stored amount is positive and a number |
| `order_submissions_status_check` | `status IN ('NEW', 'FILLED', 'REJECTED')` | Submission never creates `CANCELLED` |

- **No separate foreign key to `users`.** The composite key requires `(userid, orderid)` to exist in `orders`, and `orders.userid` is NOT NULL with a foreign key to `users`, so the user's existence holds transitively. This also saves a foreign-key check on a row the transaction already holds locked.
- **No other index:** the primary key serves the lookup, and the unique constraint on `orderid` covers the reverse direction.
- **`COLLATE "C"`:** equality is byte-wise and independent of the database's default collation. Keys are ASCII and compared with case (D41).

| Option | Advantages | Costs |
|---|---|---|
| **A. A Drizzle `customType` whose `dataType()` is `varchar(255) COLLATE "C"` (decided)** | `schema.ts` stays the single source; drizzle-kit writes it into the migration | The generated SQL must be checked (section 14) |
| B. Edit the generated SQL by hand | Simple | `schema.ts` and the database diverge without TEST-02 noticing |

In both cases a test asserts `information_schema.columns.collation_name = 'C'`.

- **Column names:** the foreign-key columns follow the baseline style (`userid`, `orderid`); `idempotency_key` keeps the name of ADR 0007.
- **No expiration** (ADR 0007).

### T9. The order's `datetime` (A2, D35, PERS-03)

| Option | Advantages | Costs |
|---|---|---|
| **A. A `Clock` port, read under the lock; the `Date` is persisted and read back with Drizzle's `.returning()` (decided)** | Deterministic tests (fixed clock); millisecond precision with an exact round trip | Depends on the application host's clock |
| B. `now()` in the database | One clock | It is the **transaction start** time, before the lock wait: two queued orders get inverted times |
| C. `clock_timestamp()` | Real time | Microsecond precision truncated to milliseconds in JavaScript: the stored value differs from the response |

- The clock is read under the lock for determinism only. **No monotonicity is claimed**: D35 applies unchanged (not monotonic; ties are broken by `id`).
- PERS-03: `datetime` is read only through Drizzle (`.returning()` on insert, `select` on replay), so both paths produce the same ISO value.

### T10. Repositories

**Reused:**
- `InstrumentRepository.findByIds([id])`;
- `MarketDataRepository.findLatestCloses([id])`, with `latestPrice()` and D38;
- `OrderRepository.findByUserInChronologicalOrder(userId)`.

**New:**
- `OrderWriter.insert(order: NewOrder): Promise<{ id: number; datetime: Date }>`, implemented by `DrizzleOrderRepository` (two interfaces, one adapter).
- `OrderSubmissionRepository`:
  - `find(userId, idempotencyKey): Promise<RecordedSubmission | null>`: one `SELECT` by primary key, joined to `orders` on `o.id = s.orderid AND o.userid = s.userid`, filtered by `s.userid = $1`;
  - `record({ userId, idempotencyKey, orderId, amount, status }): Promise<void>`.
- `Clock` port with a `SystemClock` adapter.

No single-instrument or single-price methods are added: the existing ones take an array of one.

### T11. Domain logic: pure functions

`src/domain/order/order-evaluation.ts`:
- `MAX_ORDER_SIZE = 2147483647n`.
- `quantityFromAmount(amount, price): bigint`: `amount.cents / price.cents`, the exact floor of `bigint` division of two positive values (D7, D44).
- `evaluateOrder({ side, type, instrumentId, size, price }, state)`:
  - a `BUY` is `REJECTED` if `availableCash(state) − price × size < 0`;
  - a `SELL` is `REJECTED` if `availableShares(state, instrumentId) − size < 0`;
  - otherwise `MARKET` → `FILLED`, `LIMIT` → `NEW` (D3, D8, D30, INV-N3).
- `assertStorableOrder(size, price)`: an internal defense before the insert (section 8).

Elsewhere:
- `account-state.ts`: `availableShares(state, instrumentId) = holding − reservedShares`.
- `order-attributes.ts`: `OrderType`, `parseOrderType`, and `TradeSide = 'BUY' | 'SELL'`.

**Consolidation note.** `docs/architecture.md` §3 lists an `Order` entity class and a `Quantity` class.
- **This feature creates neither.** It uses value types (`NewOrder`, `SubmittedOrder`), pure functions and `bigint` quantities with explicit ranges, as the portfolio plan did (T3).
- **`Order`:** its behavior beyond creation (`cancel()`) belongs to Cancel Order, which decides whether the entity is needed.
- **`Quantity`:** ADR 0002 asks to implement only what the domain needs.
- **Documentation:** architecture §3 records this decision together with the plan (commit 0); unit 10 adds the new domain functions.

### T12. The result is validated before the commit

**Functional validations** produce contract outcomes (spec §4):

| Validation | Outcome |
|---|---|
| The user exists | `404 user-not-found` (runner) |
| The identity | Replay or `409` |
| The instrument exists and is not `MONEDA` | `404` / `422` |
| A price is available (D38: no row, NULL or ≤ 0) | `422 price-unavailable` |
| The computed quantity is 0 or above the maximum | `422` |
| The available balance | `201` with `REJECTED` |

**Internal defenses** should never trigger. When one does, the attempt answers `500` with nothing new committed:

| Defense | Where | Checks |
|---|---|---|
| Invalid stored data (`InvalidStoredDataError`, existing) | Repositories, while reading | History, instrument and price rows map to valid domain values |
| `assertStorableOrder` | Before the insert | `size` in [1, 2^31 − 1]; price cents in [1, 9 999 999 999] |
| `assertValidSubmittedOrder` | On the new result **and** on the replay, before the `COMMIT` | `id`, `userId` and `instrumentId` are integers in [1, 2147483647], and `userId` equals the command's; `side` is `BUY` or `SELL`; `type` is `MARKET` or `LIMIT`; `status` is `NEW`, `FILLED` or `REJECTED` and agrees with the type (INV-O4); `size` in [1, 2^31 − 1]; price cents in [1, 9 999 999 999]; `datetime` is a valid date |

- These ranges guarantee that every number is representable as a JSON number (integers ≤ 2^53; decimals of at most 10 significant digits). The check is a property of the result, defined in the application, with no dependency on the HTTP presenter.
- The presenter stays a pure transformation of the output contract. It keeps the JSON number check of ADR 0002 as an extra defense that cannot fail within these ranges.

**Historical `NaN` in `marketdata.close`:**
- For a `MARKET` order, `Money.parse` rejects it, so it is **invalid stored data**: `500` before any write. It is not treated as "no price", because D38 defines that as no row, NULL or ≤ 0, and `NaN` is corruption. This fails closed, like the portfolio (PF-01 evidence).
- A `LIMIT` order never reads market data (D43), and neither does a replay.
- A `close` constraint that excludes `NaN` is Phase 3 (D38, PF-01).

### T13. PF-01 migration

| Option | Advantages | Costs |
|---|---|---|
| **A. Redefine `orders_price_check`, same name, as `price > 0 AND price <> 'NaN'::numeric` (decided)** | One check holds the whole rule; constraint names do not change | `DROP` and `ADD` of the constraint |
| B. Add `orders_price_not_nan_check` | An `ADD` only | Two constraints for one rule |

### T14. TEST-02

`Drizzle schema matches the database` is extended for every table, `order_submissions` included:
- **Constraints:** the set of `{name, kind}` from `getTableConfig` (checks, foreign keys, primary keys, uniques) equals `pg_constraint`. `contype = 'n'` is excluded, because PostgreSQL 18 catalogs NOT NULL constraints, which are already compared as nullability.
- **Indexes:** the names of indexes that do not back a constraint equal `pg_indexes`.

Check **definitions** are verified by behavior (inserts that fail with `23514` or `23503`), because normalizing `pg_get_constraintdef` against Drizzle's SQL is fragile. The collation is asserted separately (T8). TEST-02 lands in its own commit, before the first new migration.

### T15. HTTP validation

**Media type:** a route middleware, `requireJsonMediaType`, answers `415 unsupported-media-type` unless the `Content-Type` media type (before `;`, trimmed, lowercased) is `application/json`. It does not use `req.is()`, which returns `null` when there is no body and would break "no body → `400` on `body`".

**One joint schema:**
```ts
z.object({ userId: userIdParam, 'Idempotency-Key': idempotencyKeyHeader, body: submitOrderBody })
```
- The key order fixes the error order: path, header, body.
- `userIdParam` moves from `portfolio-schemas.ts` to `user-id-schema.ts`, shared by both routes.

**`Idempotency-Key`:**
- read from `req.headersDistinct['idempotency-key']`, which tells a repeated header from a value with a comma; an array whose length is not 1 is invalid;
- one layer of surrounding double quotes is removed (`^"(.*)"$`);
- the result must match `^[A-Za-z0-9._~-]{1,255}$`;
- one static message.

**Body:**
- `z.strictObject` with a static message for unknown keys (VAL-01).
- An explicit `null` is invalid: no field is `.nullable()`.
- At most one issue per field: `z.number()` plus a single `refine`, and `is required` when the input is `undefined`.
- **Decimals** (`price`, `amount`): valid if and only if `String(n)` matches `^\d{1,8}(\.\d{1,2})?$` and the value is at least one cent. This covers exponent forms, `-0`, three or more decimals and the D42 limits. Transformed with `Money.parse(String(n))`.
- **Quantity:** an integer from 1 to 2147483647, transformed with `BigInt(n)`.

**Cross-field rules:** with zod 4's `refine(…, { when })`, so they run even when other fields are invalid.
- "Exactly one of `quantity` and `amount`" is decided by the **presence** of the own property, not by its validity. The error goes on `body`.
- "`price` required for `LIMIT`, absent for `MARKET`" runs only when `type` is valid, and uses the presence of `price`. The error goes on `price`.

**Evidence** (zod 4.6.7, probed on 2026-12-09 in a disposable container):

| Case | Result |
|---|---|
| Error order | Path → header → body fields in schema order → unknown keys → "exactly one" → the price rule. Identical with the JSON properties reordered |
| `{}` | One error per required field, and one on `body` |
| `quantity: null` | Present and invalid: one error, on `quantity` only |
| `quantity: 0.5` with `amount` | Errors on `quantity` and on `body` |
| Invalid `type` with `price` | The price rule does not run |
| `__proto__` and `constructor` | One error on `body`; `Object.prototype` is not polluted |

**Special properties:**
- `req.body` is passed **untouched** to `safeParse`: no `Object.assign`, spread, clone or `preprocess` before the strict check. `Object.assign` would invoke the `__proto__` setter and drop the key.
- Transformations exist only at field level and never remove keys from the input.

**Messages and paths (VAL-02):**
- `parseRequest(schema, input, formatPath?)` takes an optional path formatter. The portfolio and search routes do not pass one and are unchanged.
- This route's formatter is an **allowlist**: it outputs only `userId`, `Idempotency-Key`, `body`, `instrumentId`, `side`, `type`, `quantity`, `amount` or `price`; any other shape becomes `body`. `['body', field]` becomes `field`, and `['body']` becomes `body`.
- Keys from the input never reach a path: the `unrecognized_keys` issue is mapped by path and message only.
- Every message is static.

### T16. Test seam

| Option | Advantages | Costs |
|---|---|---|
| **A. `buildApplication(config, logger, options?)` with one hook, `decorateTransactionRunner?: (runner) => TransactionRunner` (decided)** | Tests use the real wiring (ADR 0005, Consequences); no drift | A test-only extension point in production code, documented as such |
| B. `test/support` wires the app by hand | Production untouched | Duplicates the composition root; test wiring can drift |

The decorator implements the injected failures, the pauses before the commit and the simulated lost response (section 10).

### T17. When documentation is updated

ADR 0005, 0006 and 0007 are updated together with this plan, because they record its decisions. `docs/architecture.md`, the audits, `README.md`, `.env.example` and `CLAUDE.md` are updated in the implementation and closing commits, once the behavior exists (section 13).

## 3. Architecture and dependency direction

```
http
  order-routes ─ requireJsonMediaType ─ order-controller
    parseRequest(submitOrderRequestSchema, {userId, Idempotency-Key, body}, formatOrderPath)
    → SubmitOrderCommand → SubmitOrder.execute → presentSubmittedOrder → 201
application
  SubmitOrder(TransactionRunner, Clock)
    matchesSubmission · assertValidSubmittedOrder   (pure)
domain
  quantityFromAmount · evaluateOrder · assertStorableOrder · deriveAccountState
  availableCash · availableShares · latestPrice · isCashInstrument
infrastructure
  DrizzleTransactionRunner ─ transaction-lifecycle (ConnectionLease) ─ TransactionBinding
    DrizzleInstrumentRepository · DrizzleMarketDataRepository
    DrizzleOrderRepository (+ insert) · DrizzleOrderSubmissionRepository
  DrizzleReadTransactionRunner ─ transaction-lifecycle
  SystemClock · database.ts (pool with timeouts)
composition-root
  wires everything; applies the optional test decorator (T16)
```

The existing ESLint layer rules apply unchanged: `application` imports neither `pg` nor Drizzle, and `http` never imports `infrastructure`.

## 4. Components and public API

```ts
// application
type SubmitOrderCommand = {
  readonly userId: number;
  readonly idempotencyKey: string;
  readonly instrumentId: number;
  readonly side: TradeSide;
  readonly size:
    | { readonly kind: 'quantity'; readonly quantity: bigint }
    | { readonly kind: 'amount'; readonly amount: Money };
} & ({ readonly type: 'MARKET' } | { readonly type: 'LIMIT'; readonly limitPrice: Money });

interface SubmittedOrder {
  readonly id: number; readonly userId: number; readonly instrumentId: number;
  readonly side: TradeSide; readonly type: OrderType;
  readonly status: 'NEW' | 'FILLED' | 'REJECTED';
  readonly size: bigint; readonly price: Money; readonly datetime: Date;
}

class SubmitOrder {
  constructor(transactions: TransactionRunner, clock: Clock);
  execute(command: SubmitOrderCommand): Promise<SubmittedOrder>;
}

// ports
interface OrderWriter { insert(order: NewOrder): Promise<{ id: number; datetime: Date }>; }
interface NewOrder {
  userId: number; instrumentId: number; side: TradeSide; type: OrderType;
  status: 'NEW' | 'FILLED' | 'REJECTED'; size: bigint; price: Money; datetime: Date;
}
interface OrderSubmissionRepository {
  find(userId: number, idempotencyKey: string): Promise<RecordedSubmission | null>;
  record(submission: {
    userId: number; idempotencyKey: string; orderId: number;
    amount: Money | null; status: 'NEW' | 'FILLED' | 'REJECTED';
  }): Promise<void>;
}
interface RecordedSubmission {
  order: { id: number; instrumentId: number; side: TradeSide; type: OrderType; size: bigint; price: Money; datetime: Date };
  amount: Money | null;
  originalStatus: 'NEW' | 'FILLED' | 'REJECTED';
}
interface Clock { now(): Date; }
```

The command type makes a `LIMIT` without a price, or a `MARKET` with one, unrepresentable.

| Component | Responsibility | Does not |
|---|---|---|
| `requireJsonMediaType` | `415` | Parse the body |
| `order-schemas` | Shape, D42 ranges, the key, static messages; builds the typed command | Rules that need the database |
| `order-controller` | Validate, execute, present, answer `201` | Business logic |
| `SubmitOrder` | Precedence steps 6–10, replay and `409`, building `NewOrder` and `SubmittedOrder`, `assertValidSubmittedOrder` | SQL or transactions (delegated) |
| `matchesSubmission` | The D41 equality | — |
| `order-evaluation` | Quantity, status, storable limits | I/O |
| `transaction-lifecycle` | Acquire, `BEGIN`, `COMMIT` and `ROLLBACK` with verification, connection lease, classification | Business decisions |
| `DrizzleTransactionRunner` | `READ COMMITTED`, lock timeout, user lock, binding, `55P03`/`40P01` → `503` | Business decisions |
| `DrizzleOrderSubmissionRepository` | Lookup by primary key with the join; insert | Compare content |
| `order-presenter` | JSON numbers (ADR 0002), ISO 8601 UTC | Validation of the result (done before the commit) |

## 5. Transaction lifecycle

### Connection lease

A `ConnectionLease` wraps the client from `pool.connect()` until its release.

- **Listener from the first moment.** It attaches an `'error'` listener as soon as `connect()` resolves. pg-pool removes its own listener synchronously inside the same resolution, and socket events are macrotasks, so there is no window without a listener.
- **What the listener does:** it marks the lease `broken`, keeps the error, and logs a static warning with `{ err }` through the allowlist. It never throws.
- **Release exactly once.** A guard flag and a single `finally` ensure it. Our listener is removed first, then `release(…)` is called; pg-pool restores its own listener synchronously in `release`, so there is no window and the double-release error is never reached.
- **Return or discard.** The connection returns to the pool only if the lease is not `broken` and `getTransactionStatus() === 'I'`. Otherwise it is discarded with `release(error)`, which ends it. Connections are always discarded after an uncertain commit, an unconfirmed rollback or an invalid transaction state.

### Phases

| Phase | Action | On failure | Connection | Answer |
|---|---|---|---|---|
| `acquire` | `pool.connect()` | — | (pg-pool) | **503** (T4) |
| `precheck` | `getTransactionStatus() === 'I'` | — | Discarded | 500: a release-discipline bug |
| `begin` | `client.query('BEGIN ISOLATION LEVEL …')` | No transaction open | Reused if `'I'` and healthy; otherwise discarded | 500 |
| `configure` | `set_config('lock_timeout', $1, true)` | Rollback attempt | Per the rollback | 500 |
| `lock` | `SELECT … FOR UPDATE` (Drizzle) | Rollback attempt | Per the rollback | `55P03`/`40P01` with confirmed rollback → **503**; no row → 404 after a confirmed rollback; other → 500 |
| `work` | Repositories through the binding | Rollback attempt | Per the rollback | `ApplicationError` with confirmed rollback → its status; `55P03`/`40P01` with confirmed rollback → **503**; other → 500 |
| `commit` | `binding.close()`, then `client.query('COMMIT')` | **No** rollback attempt | **Always discarded** | **500, never 503** (`CommitOutcomeUnknownError`, original as `cause`) |
| `commit check` | Command tag `COMMIT` and status `'I'` | A `ROLLBACK` tag means the transaction was aborted by a swallowed error (a bug) | Discarded | 500; never `201` |

- **Confirmed rollback** means all of these:
  - the `ROLLBACK` statement resolved without error;
  - its command tag is `ROLLBACK`;
  - `getTransactionStatus() === 'I'`;
  - the lease is not `broken`.
- **Unconfirmed rollback** is always `500` (`RollbackFailedError`, original as `cause`), even if the original error was a `404`, `409`, `422`, `55P03` or `40P01`. The rollback error is logged separately, and the connection is discarded.
- **`BEGIN` failure → 500.** The transaction never started, but D45 keeps a closed list of `503` causes. The client retries in either case (D45).
- **Connection lost before the commit → 500.** No `COMMIT` was sent, so nothing was committed, but D45 does not list this case as a `503`.
- **Binding:** closed before `COMMIT` or `ROLLBACK`, so a late repository call throws before running SQL. A query that `work` started without awaiting cannot be stopped by the binding. The ESLint rules `@typescript-eslint/no-floating-promises` and `no-misused-promises` already report it as an error: both are enabled by `recommendedTypeChecked` (typescript-eslint 8.75.0).
- **Lifecycle SQL:** static text through `client.query` (`BEGIN`, the parameterized `set_config`, `COMMIT`, `ROLLBACK`). No data is ever read that way: data is read only through Drizzle (PERS-03).
- **The read runner** uses the same phases with `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`, no `configure` or `lock` phase, and no `55P03`/`40P01` mapping: it takes no locks.

### Why this guarantees D45

- A `503` comes only from `acquire` (no transaction exists) or from `lock`/`work` with a confirmed rollback.
- `COMMIT` is sent only in the commit phase, and every failure there is `500`.
- No automatic retries.

## 6. Submission flow

Before the transaction:
1. Express runs the global JSON parser (`413`, `415 unsupported-encoding`, `400 malformed-json`), then routing (`404 route-not-found`), then `requireJsonMediaType` (`415`).
2. `parseRequest`: `400 validation-failed`.

Inside `runForUser`:

| Step | Statement or action | Outcome |
|---|---|---|
| 3 | `pool.connect()` | Failure → `503` |
| 4 | `BEGIN ISOLATION LEVEL READ COMMITTED` | — |
| 5 | `SELECT set_config('lock_timeout', $1, true)` | — |
| 6 | `SELECT id FROM users WHERE id = $1 FOR UPDATE` | No row → `404 user-not-found`. `55P03`/`40P01` → `503` after a confirmed rollback |
| 7 | `submissions.find(userId, key)` | Found and `matchesSubmission`: **replay**. `assertValidSubmittedOrder`, no write, `COMMIT`. Found with different content: `409 idempotency-key-reused`, rollback |
| 8 | `instruments.findByIds([id])` | None → `404 instrument-not-found`; `MONEDA` → `422 cash-instrument-not-tradable` |
| 9 | Execution price | `MARKET`: `marketData.findLatestCloses([id])` and `latestPrice`; none → `422 price-unavailable`. `LIMIT`: the limit price, no query |
| 10 | Quantity | Given, or `quantityFromAmount`. 0 → `422 zero-quantity`; above the maximum → `422 quantity-out-of-range` |
| 11 | `orders.findByUserInChronologicalOrder(userId)`, `deriveAccountState`, `evaluateOrder` | `FILLED`, `NEW` or `REJECTED` |
| 12 | `clock.now()`, `assertStorableOrder` | — |
| 13 | `INSERT INTO orders … RETURNING id, datetime` | — |
| 14 | `INSERT INTO order_submissions (userid, idempotency_key, orderid, amount, status)` | — |
| 15 | Build the `SubmittedOrder`, `assertValidSubmittedOrder` | — |
| 16 | `COMMIT`, with the tag and status checked | Failure → `500`, never `503` |

After the transaction: the lease is released (step 17), then the presenter and the `201` (step 18). The replay uses the same presenter, so the bodies are identical.

**Failures and retries:**
- **Any exception in steps 6–15** rolls back everything: neither the order nor its identity persists (AC-OR-37). Nothing read before the lock influences a decision; nothing is read before it.
- **The session dies between statements** (idle-in-transaction timeout or an external termination): the next statement or the `COMMIT` fails, the answer is `500`, and the server has already rolled back and released the lock.
- **Response lost after the commit:** the retry reaches step 7 and receives the replay (AC-OR-38).
- **A concurrent retry (SO-C1)** waits at step 6:
  - if the original committed, `READ COMMITTED` lets it see the identity, and it receives the replay;
  - if the original rolled back, it is evaluated normally;
  - if the wait exceeds the lock timeout, it receives `503`.

**Locks:**
- Only the user's row is locked, always first.
- The foreign-key checks of the inserts take `KEY SHARE` locks on rows the transaction already holds (the user, its own new order) or that are compatible with each other (`instruments`).
- The primary key of `order_submissions` has no contention: the user lock serializes each user, and different users have different keys.

**Cancel Order** uses the same runner and the same rule (lock, then read, then decide). It adds its own write methods. The replay of a submission is unaffected by a later `CANCELLED` (T6).

## 7. Persistence and migrations

**Order of commits:** TEST-02 (unit 1), then `0003` (PF-01, unit 2), then `0004` (ADR 0007, unit 5). Migrations are generated from `schema.ts` with `npm run db:generate -- --name <name>` and their SQL is reviewed: explicit names, the `DROP` and `ADD` of `orders_price_check`, the composite foreign key and the collation.

**`0003_orders_price_not_nan` (indicative):**
```sql
ALTER TABLE orders DROP CONSTRAINT orders_price_check;
ALTER TABLE orders ADD CONSTRAINT orders_price_check CHECK (price > 0 AND price <> 'NaN'::numeric);
```

**`0004_order_submissions` (indicative):**
```sql
ALTER TABLE orders ADD CONSTRAINT orders_userid_id_key UNIQUE (userid, id);

CREATE TABLE order_submissions (
  userid          integer      NOT NULL,
  idempotency_key varchar(255) COLLATE "C" NOT NULL,
  orderid         integer      NOT NULL,
  amount          numeric(10, 2),
  status          varchar(20)  NOT NULL,
  CONSTRAINT order_submissions_pkey PRIMARY KEY (userid, idempotency_key),
  CONSTRAINT order_submissions_orderid_key UNIQUE (orderid),
  CONSTRAINT order_submissions_userid_orderid_fkey
    FOREIGN KEY (userid, orderid) REFERENCES orders (userid, id),
  CONSTRAINT order_submissions_idempotency_key_check
    CHECK (idempotency_key ~ '^[A-Za-z0-9._~-]{1,255}$'),
  CONSTRAINT order_submissions_amount_check
    CHECK (amount IS NULL OR (amount > 0 AND amount <> 'NaN')),
  CONSTRAINT order_submissions_status_check
    CHECK (status IN ('NEW', 'FILLED', 'REJECTED'))
);
```

**Types:**
- `NUMERIC` stays the driver's string: `Money.parse` on read, `formatHundredths` on write (ADR 0002).
- `size` is `bigint` in the domain and is converted to `number` for the `INT` column in the adapter, which is exact because it is at most 2^31 − 1.
- The cost is computed in `bigint` and never stored (D42).
- `datetime` is `timestamp` without time zone, written and read as UTC through Drizzle (PERS-03).

**Compatibility:**
- `database/database.sql` is untouched.
- The new table needs no backfill; historical orders have no identity, which is valid.
- `0003` and the new unique constraint validate the existing rows: `orders_userid_id_key` cannot fail, because `id` is already unique.
- Locally the database comes from the baseline, which has no `NaN` prices.

**Inspection script** (`scripts/db/inspect-existing-database.sql`):
- adds the expected definitions of `0003` and `0004` (the redefined price check, `orders_userid_id_key`, the `order_submissions` constraints and the collation);
- adds an aggregate count of `price = 'NaN'` in `orders`, a count only, with no rows or individual data;
- is checked on a disposable local database; it runs against Neon only in Phase 3 (ADR 0003).

## 8. Arithmetic and representability

- Inputs: exact cents and integers (T15, D42). The cost is `price.cents × size` in `bigint`; the comparison with the available cash is exact (INV-N3).
- `quantityFromAmount` is the only truncation, and it is specified (D7).
- Storable and representable ranges are checked before the insert (`assertStorableOrder`) and before the commit (`assertValidSubmittedOrder`), for new results and replays (T12).
- The response rounds nothing: the stored values already have at most 2 decimals.

## 9. Validation, errors and logging

- **Precedence:** spec §4.
  - Steps 1–4 happen in HTTP.
  - Step 5 (the user) happens in the runner.
  - Steps 6–10 happen in the use case.
- **Errors:** the existing subclasses, with no new application error class:
  - `NotFoundError('user-not-found' | 'instrument-not-found')`;
  - `ConflictError('idempotency-key-reused')`;
  - `InvalidRequestError('cash-instrument-not-tradable' | 'price-unavailable' | 'zero-quantity' | 'quantity-out-of-range')`;
  - `TemporarilyUnavailableError('temporarily-unavailable')`.
- **Infrastructure errors:** `CommitOutcomeUnknownError`, `RollbackFailedError` and the transaction-state errors are unknown to the error handler, so they become the generic `500`. They are logged with their `cause` chain.
- **415:** `sendProblem` from the middleware.
- **`409`:** writes nothing; it is answered after the rollback.
- **Sensitive data:**
  - the key and the financial values travel only as bind parameters and never appear in messages;
  - a PostgreSQL `23505` or `23514`, whose `detail` would contain the key, is logged with `code` and `constraint` only (allowlist, SEC-01). This is covered by a dedicated test;
  - the access log holds the route pattern only; the query string is ignored.

## 10. Testing

Tests never read the seed: database tests truncate the data tables and create their own rows (ADR 0003). Test names start with the id they verify (`AC-*`, `CS-*`, `SO-C*`).

### Support (`test/support`)

- `order-app.ts`: the app built with `buildApplication` (optionally decorated, T16), `postOrder(app, userId, body, key)`, and account builders reusing `createAccount`.
- `Gate`: a deferred promise with `entered` and `release` signals. The decorator uses it to pause `work` right before it returns, that is, before the `COMMIT`, with the lock held.
- `waitUntil(condition, deadline)`: polls an observable database condition and throws a descriptive error at the deadline. It is a condition wait with a safety deadline, never a fixed sleep.
- Each functional test file gives its app `?application_name=<file>` in `DATABASE_URL`. This identifies its backends with no production change.
- `commit-ack-proxy.ts`: the TCP proxy described below.

### Synchronization rules

- **No dependence on lock-queue order (FIFO).**
  - N-request scenarios (CS-01, CS-02, CS-06, CS-15) assert only aggregate outcomes.
  - To force an order (CS-03 both ways, CS-11, CS-12, CS-17), the first request is paused by a `Gate` inside `work`, with the lock held. The second is sent and observed waiting **on that backend**: `pg_blocking_pids(pid2)` contains `pid1`. Releasing the gate makes the order follow lock ownership, not the queue.
- **Specific backends and locks:**
  - Waiting requests: `application_name = <file> AND wait_event_type = 'Lock'`.
  - Their blocker: `pg_blocking_pids`. The test asserts that it is exactly the expected backend.
  - An external holder knows its own `pg_backend_pid()`.
  - A paused request is the single `idle in transaction` backend of its `application_name`. The count is asserted to be 1 before it is used.
- **Deadlock without assuming the victim:** two transactions through the lifecycle module, each locking one row and then the other's. The test asserts that **exactly one** fails with `TemporarilyUnavailableError` (`cause.code === '40P01'`) and left no effect, and that the other commits, whichever is the victim.
- **Cleanup:** every external client, gate, proxy and app is closed in `finally` or `afterEach` (`ROLLBACK` and `end`; gates released).
- **Pool state:** asserted after each path (`totalCount`, `idleCount`). The connection is reused after a confirmed rollback, and discarded after an uncertain outcome.

### Three kinds of lost outcome

| Case | Technique | Kind | Expected |
|---|---|---|---|
| Lost response | The decorator throws after the real commit has returned | **Simulation** | `500`; the retry gets the identical replay; one order |
| Termination before the commit | `Gate` inside `work`, `pg_terminate_backend(pid)`, release. The listener marks the lease `broken`; the process stays up; the `COMMIT` fails in the commit phase | **Real** | `500`; connection discarded; the retry is evaluated and creates the order; one order |
| Lost commit confirmation | A test-only TCP proxy between the app and PostgreSQL. When armed, it lets the `COMMIT` query reach the server, then **waits until it observes the server's successful confirmation**: a `CommandComplete` with tag `COMMIT` followed by `ReadyForQuery`. It discards those bytes and closes both sockets | **Real** | The server committed and the client sees a disconnection in the commit phase: `500`; the retry gets the replay; one order |

**The proxy** uses only `node:net`, with no dependency, and is limited to tests.
- It frames the PostgreSQL protocol in both directions. The client side starts with an untyped startup message; every later message is typed. SSL is off in Testcontainers.
- It acts only on the connection and the query it was armed for.
- **If its complexity proves disproportionate** in Implement, it is not built: the simulation alternative is presented for approval first, and this case is then covered by the simulation only and documented as a limitation.

### Unit (`test/unit`)

| File | Covers |
|---|---|
| `domain/order/order-evaluation.test.ts` | `quantityFromAmount` (floor, remainder, boundaries 21474836.47 and 21474836.48 at 0.01); `evaluateOrder` (equal cost accepted, 0.01 above rejected, reservations of both sides, D30 cases with negative cash and holdings, INV-N3); `assertStorableOrder` |
| `domain/account/account-state.test.ts` | `availableShares` |
| `domain/order/order-attributes.test.ts` | `parseOrderType` |
| `application/submit-order.test.ts` | Fakes: precedence 5–10 with no extra reads; replay without evaluation; `409` with no write; `matchesSubmission` (every field, both modes, `LIMIT` price, `1000` vs `1000.00`); `assertValidSubmittedOrder` on new results and replays; the clock read after the lock |
| `http/schemas/order-schemas.test.ts` | Every input of AC-OR-20, AC-OR-21 and AC-OR-30; the error order and presence cases of T15; static messages and allowlisted paths |
| `http/validation.test.ts` | `formatPath` |
| `http/middlewares/require-json-media-type.test.ts` | AC-OR-22 |
| `http/presenters/order-presenter.test.ts` | Exact field set, JSON numbers, ISO UTC |
| `infrastructure/persistence/transaction-lifecycle.test.ts` | Each phase with a fake client: classification, confirmed and unconfirmed rollback, both tags, status checks, release exactly once, listener attach and detach, discard decisions |
| `infrastructure/config/env.test.ts` | The two new variables |

### Integration (`test/integration/persistence`, PostgreSQL 18)

| File | Covers |
|---|---|
| `migrations.test.ts` | TEST-02 (names and kinds; `order_submissions` included); PF-01 (`NaN` price → `23514`); every `order_submissions` check (`23514`); an identity of user A bound to an order of user B → `23503`; collation `C`; key case sensitivity at the database |
| `transaction-lifecycle.test.ts` | Pool exhaustion → `503`; `BEGIN` failure path; idle-in-transaction termination with the process alive and the lock released; terminated backend; deadlock without a fixed victim; reuse versus discard |
| `drizzle-transaction-runner.test.ts` | Lock first (`work` not called while an external holder keeps the row); `transaction_isolation` is `read committed`; `lock_timeout` local (back to the default on the recycled connection, PERS-04); `55P03` → `503` with nothing persisted; commit-phase failure → never `503`; `ROLLBACK` tag on `COMMIT` → `500`; unknown user → `404` without calling `work`; binding closed afterwards |
| `drizzle-read-transaction-runner.test.ts` | Existing tests, plus pool exhaustion → `503` |
| `order-submission-repository.test.ts` | Insert and lookup with the join; per-user scope; case sensitivity; `datetime` read back equal under `TZ=America/Argentina/Buenos_Aires` (PERS-03); `returning` |

### Functional (`test/functional/orders`, Supertest + PostgreSQL 18)

| File | Covers |
|---|---|
| `submit-order-contract.test.ts` | Contract, validation, media type, query string, precedence |
| `submit-order-values.test.ts` | Financial outcomes and the edge cases of spec §8 |
| `submit-order-portfolio.test.ts` | Consistency with the portfolio and historical inconsistencies |
| `submit-order-idempotency.test.ts` | Replay, conflict, scope, consumption |
| `submit-order-logging.test.ts` | AC-OR-28, SEC-01 |
| `submit-order-concurrency.test.ts` | CS and SO-C scenarios (unit 9) |
| `submit-order-failures.test.ts` | Injected failures, terminations, lost outcomes, pool exhaustion (unit 9) |

### Traceability

| Criterion | File |
|---|---|
| AC-OR-01–10 | `submit-order-values`; the portfolio part of AC-OR-01 and AC-OR-10 in `submit-order-portfolio` |
| AC-OR-11 | `submit-order-contract` |
| AC-OR-12 | `submit-order-contract` (UTC, ISO); `order-submission-repository` (PERS-03) |
| AC-OR-13 | `submit-order-contract`; `order-presenter` |
| AC-OR-14–18 | `submit-order-values`; `order-evaluation` |
| AC-OR-19 | `submit-order-values`; consumption in `submit-order-idempotency` |
| AC-OR-20, 21 | `submit-order-contract`; `order-schemas` |
| AC-OR-22 | `submit-order-contract`; `require-json-media-type` |
| AC-OR-23, 24 | `submit-order-contract` |
| AC-OR-25 | `submit-order-values` |
| AC-OR-26, 27 | `submit-order-portfolio` |
| AC-OR-28 | `submit-order-logging` |
| AC-OR-29 | `submit-order-concurrency`; `drizzle-transaction-runner` |
| AC-OR-30 | `submit-order-contract`; `order-schemas`; `"k"` and `k` in `submit-order-idempotency` |
| AC-OR-31–35, 39 | `submit-order-idempotency` |
| AC-OR-36 (CS-17) | `submit-order-concurrency` |
| AC-OR-37, 38 | `submit-order-failures` |
| AC-NF-01, 02 | `submit-order-concurrency` (CS-01, CS-02) |
| AC-NF-03 | `submit-order-idempotency`; `submit-order-concurrency` (CS-06) |
| AC-NF-04 | `submit-order-failures` (CS-10) |
| AC-NF-05 | `submit-order-portfolio` |
| AC-NF-06 | This feature's share: CS-01, 02, 03, 06, 07, 08, 09, 10, 11, 12, 14, 15, 17. CS-04, 05, 13 and 16 belong to Cancel Order |

| Scenario | File | How |
|---|---|---|
| CS-01, CS-02 | `submit-order-concurrency` | N concurrent requests; aggregate outcome |
| CS-03 | `submit-order-concurrency` | Both orders forced with a gate |
| CS-06, CS-15 | `submit-order-concurrency` | N concurrent retries; one order; identical `201` bodies |
| CS-07 | `submit-order-concurrency` | `NEW` `SELL` created as test data |
| CS-08 | `submit-order-concurrency` | A's lock held; B completes while A's request is observed waiting; each user's results equal running alone. Financial independence only: no claim about latency or the absence of technical contention, which the pool-exhaustion test shows to exist |
| CS-09 | `submit-order-concurrency` | A submission paused before the commit; a concurrent portfolio read answers the state before; after the release, the state after |
| CS-10 | `submit-order-failures` | Failure injected into `submissions.record` after `orders.insert` |
| CS-11, CS-12, CS-17 | `submit-order-concurrency` | Forced order with a gate; then the other order |
| CS-14 | `submit-order-concurrency` | Two identities, identical content |
| SO-C1 | `submit-order-concurrency` | The original paused with a gate; the retry observed waiting on it. Branches: commit → replay; rollback → normal evaluation; lock timeout → `503`, then a later retry |
| SO-C2 | `submit-order-concurrency` | Same key, two users, concurrently |
| SO-C3 | `submit-order-concurrency` | Retry after a `503`, with and without an earlier persisted order |
| SO-C4 | `submit-order-idempotency` | `422`, the data changes, the same key succeeds |
| SO-C5 | `submit-order-failures` | The three kinds of lost outcome |

| Requirement | Covered by |
|---|---|
| NFR-1 | CS-10, AC-OR-37 |
| NFR-2 | CS-01, 02, 03, 07, 11, 12; AC-OR-27 |
| NFR-3 | AC-OR-31–36; CS-06, 14, 15, 17 |
| NFR-4 | `order-evaluation`, AC-OR-18, the edge cases |
| NFR-6 | The whole functional suite runs against PostgreSQL 18 |
| NFR-9 | The CS set above |
| NFR-10 | AC-OR-29, `submit-order-failures`, the runner integration tests |

| Invariants | Covered by |
|---|---|
| INV-O1–O4 | `order-evaluation`, `submit-order-values`, `migrations` |
| INV-O5, O6 | `assertValidSubmittedOrder`; replay after a status change (AC-OR-32) |
| INV-B1–B6, INV-M1–M4 | `order-evaluation`, `submit-order-values`, `submit-order-portfolio`, CS set |
| INV-A1–A3 | CS-10, CS-08, the runner tests |
| INV-I1–I4 | `submit-order-idempotency`, CS-06, 15, 17 |
| INV-N1–N4 | `order-evaluation`, the edge cases |

### Targeted mutations

Applied manually on a disposable copy, as in Search. Each must be killed by the named test.

| # | Mutation | Killed by |
|---|---|---|
| M1 | A cost equal to the available cash is rejected | AC-OR-09 |
| M2 | The floor replaced by rounding | AC-OR-02, AC-OR-18 |
| M3 | No `FOR UPDATE` | CS-01 |
| M4 | The identity looked up before the lock | CS-06 (all `201`, identical) |
| M5 | `matchesSubmission` ignores the mode | AC-OR-33 |
| M6 | The replay uses the order's current status | AC-OR-32 |
| M7 | The `NaN` exclusion removed | `migrations` (PF-01) |
| M8 | `503` answered in the commit phase | `drizzle-transaction-runner`, SO-C5 |
| M9 | `set_config(…, false)` | `drizzle-transaction-runner` (PERS-04) |
| M10 | `BUY` reservations ignored | AC-OR-08, AC-OR-26 |
| M11 | `SELL` reservations ignored | AC-OR-07, CS-07 |
| M12 | A `REJECTED` order with financial effects | AC-OR-05, AC-OR-14 and the unchanged portfolio |
| M13 | The identity persisted outside the transaction (after the commit) | CS-10 variant: a failure injected into `record` leaves no order |
| M14 | The `LIMIT` price left out of the comparison | AC-OR-33: a different price under the same key → `409` |
| M15 | The identity looked up without the user scope | AC-OR-34, SO-C2 |
| M16 | The history read before the lock | A `BUY` waiting on the lock sees the committed order of the holder and is `REJECTED` |
| M17 | The composite foreign key removed | `migrations` (`23503`) |
| M18 | The `MARKET` price read before the lock | Lock held; a newer market data row inserted while the request waits; after the release, the new price is used |
| M19 | The price recalculated during the replay | AC-OR-39 |

### Postman (at the close)

A "Submit Order" folder:
- `201` with structure checks;
- the identical replay;
- `409`, `400` (key and body), `404` (instrument), `422` (`MONEDA`) and `415`.

Keys come from `{{$guid}}`, with no fixed financial values. It runs against the local API, where it creates orders in the local database.

## 11. Earlier findings that apply

| Finding | Resolution in this feature |
|---|---|
| PF-01 | `0003` and its regression test; the repository comment corrected; ADR 0006 updated. The `marketdata.close` part stays in Phase 3 |
| TEST-02 | T14, unit 1, before the first new migration |
| PERS-02 | T2 and section 5: timeouts, explicit lifecycle, `503` on acquisition, listener |
| PERS-03 | T9: `datetime` read only through Drizzle; TZ regression test |
| PERS-04 | T3: `set_config(…, true)` |
| API-01 | T5: decided not to send `Retry-After` |
| VAL-01 | T15: refused for this endpoint; stays open for the cancellation endpoint |
| VAL-02 | T15: root marker `body` through `formatPath` |
| SEC-01 | Verified by AC-OR-28 and the `23505` logging test |

Status changes are written to the audits in unit 10, with the commits that implement them.

## 12. Implementation units and commits

Every unit ships with its tests and ends with `npm run verify` passing. Each commit, including commit 0, is made only after explicit approval, with explicit paths only.

| # | Commit | Contents and tests |
|---|---|---|
| 0 | `docs(orders): add order submission plan` | This plan; ADR 0005, 0006 and 0007 |
| 1 | `test(persistence): compare constraint and index names (TEST-02)` | T14 |
| 2 | `fix(persistence): exclude NaN from order prices (PF-01)` | `0003`, regression test, repository comment, inspection script |
| 3 | `feat(persistence): explicit transaction lifecycle and bounded waits (PERS-02)` | `transaction-lifecycle`, `ConnectionLease`, pool timeouts and environment variables (`env.ts`, `.env.example`), the read runner migrated. Tests: unit per phase; integration for pool exhaustion (portfolio `503`), idle-in-transaction, termination without a crash, `BEGIN` failure, reuse and discard |
| 4 | `feat(persistence): add the per-user transaction runner` | T1, T3, T4, PERS-04. Tests: deadlock without a fixed victim, local `lock_timeout`, commit phase never `503`, `ROLLBACK` tag |
| 5 | `feat(persistence): add order submissions storage (ADR 0007)` | `0004` (`orders_userid_id_key`, table, composite foreign key, collation), repository, `OrderWriter`, PERS-03, inspection script. Tests: cross-user `23503`, collation, TZ |
| 6 | `feat(domain): add order evaluation` | T11; unit tests |
| 7 | `feat(orders): add the submit order use case` | T6, T7, T9, T12, `Clock`; unit tests with fakes |
| 8 | `feat(http): add POST /users/{userId}/orders` | T15, presenter, wiring, T16; functional contract, values, idempotency, portfolio and logging tests |
| 9 | `test(orders): verify concurrency and failure scenarios` | End-to-end CS and SO-C scenarios, the three kinds of lost outcome, the proxy. No production code: every production change of units 3–8 already ships with its own tests |
| 10 | `docs: update architecture and audit findings for order submission` | Section 13 |

After the implementation: **Verify** with `/engineering-review submit-order`, the targeted mutations, Postman and the README, in separate closing commits as in Search. `CLAUDE.md` changes are separate commits, each shown as a diff first.

## 13. Documentation updated during Implement

- `docs/architecture.md`:
  - §2: new files (ports, `transaction-lifecycle.ts`, repositories, `order-evaluation.ts`, the HTTP files);
  - §3: the new domain functions (`assertStorableOrder`, `availableShares`). The absence of the `Order` and `Quantity` classes (T11) was already recorded with the plan;
  - §4 and the flow: `SubmitOrder` as built;
  - configuration: `DB_CONNECTION_TIMEOUT_MS`, `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`;
  - §8: the sources of `503`, and no `Retry-After`;
  - the ADR table: 0007 Accepted;
  - the limitation of the search under pool exhaustion.
- `docs/audits/foundation-review.md` and `docs/audits/portfolio-review.md`: the statuses of section 11.
- `README.md`: the endpoint, an example, the new variables, and the Postman run at the close.
- `CLAUDE.md`: status changes and, once implemented, the lifecycle rule.
- `docs/specs/submit-order/spec.md`: its status line at the close.

## 14. Verify in Implement

Each item is checked before the code that depends on it. If one does not hold, the decision returns for approval.

| # | Item | Depends on it |
|---|---|---|
| V1 | drizzle-kit generates `varchar(255) COLLATE "C"` from the `customType`, and a second `generate` produces no diff | T8 A |
| V2 | drizzle-kit generates the composite foreign key with the explicit name and the `DROP`/`ADD` of `orders_price_check` | T8, T13 |
| V3 | `getTableConfig` exposes the composite foreign key and the custom-typed column as TEST-02 expects | T14 |
| V4 | Drizzle queries through `drizzle({ client, schema })` on a checked-out client behave as through the pool (mapping, `returning`, `for('update')`) | T2 A |
| V5 | zod keeps the key of an invalid optional field in the value seen by `when` refinements (presence semantics), as probed | T15 |
| V6 | A checked-out client terminated by the server, with the lease listener attached, does not crash the process; without it, it does (reproduced first) | T2, section 5 |
| V7 | `COMMIT` on an aborted transaction returns the tag `ROLLBACK` through `pg`, and `getTransactionStatus()` is `'I'` afterwards | Section 5 |
| V8 | The proxy observes `CommandComplete COMMIT` and `ReadyForQuery` deterministically. If its complexity is disproportionate, the simulation alternative is presented for approval before building it | Section 10 |
| V9 | `pg_blocking_pids` reports the paused request's backend as the blocker for the users-row wait | Section 10 |

## 15. Out of scope

- Order cancellation, the `Order` entity's `cancel()`, and CS-04, CS-05, CS-13 and CS-16: Cancel Order.
- Automatic retries, rate limiting, per-user admission control, identity expiration.
- A `CHECK` on `marketdata.close`: Phase 3 (D38, PF-01).
- Mapping instrument-search pool waits to `503`: Phase 3.
- `statement_timeout`: not adopted; revisit in Phase 3 with measurements.

## 16. Risks and limitations

| Risk or limitation | Mitigation |
|---|---|
| The lock is held while the whole history is derived (ADR 0004) | Short transaction; one indexed history query. Revisit only with measurements |
| N concurrent requests of one user hold N pooled connections while they wait for the lock, and can exhaust the pool for other users (technical contention, ADR 0005) | Lock and connection timeouts bound the waits; no per-user admission control (out of scope) |
| `pool.connect()` failures that need an operator (authentication, missing database) are answered `503` and do not resolve by retrying | A deliberate decision (T4); the code reaches the logs; alerting is Phase 3 |
| The replay depends on INV-O6: a manual edit of `orders` would change it | Documented; the code has no update path but the status |
| A `BEGIN` failure or a connection lost before the commit is `500`, though nothing was committed | D45's closed list; the client retries either way |
| The lost-confirmation case relies on a test-only proxy (V8) | Fallback: simulation, approved first |
| Instrument search answers `500` under pool exhaustion | Phase 3 |
| Neon: `0003` fails if a `NaN` price exists | The inspection script counts them before any migration (Phase 3) |
| `order_submissions` grows without expiration (ADR 0007) | Revisit only with a justified need |
| The limitations of `JSON.parse` (D42) | Accepted |
| `datetime` is not monotonic across processes or clock adjustments (D35) | Accepted; ties broken by `id` |
| A query started without `await` inside `work` cannot be stopped by the binding | `no-floating-promises` and `no-misused-promises` are already errors (section 5) |

## 17. Deviations approved during Implement

Sections 1–16 keep the plan as approved before Implement. The adjustments below were each presented and approved during the unit they belong to; they are recorded here, not folded back into the sections they change. Evidence, findings and mutations are in [implementation.md](implementation.md).

| # | Unit | Plan reference | Deviation | Reason |
|---|---|---|---|---|
| DV-01 | 3 | Section 5, phase `begin` | A failed `BEGIN` always discards the connection | pg reports the query error before the server's `ReadyForQuery`, so the status is not reliable at that point |
| DV-02 | 3 | Section 5 | After `BEGIN`, the status must be `'T'`; otherwise `TransactionStateError` | Confirms that the transaction opened before any work runs |
| DV-03 | 3 | Section 5, phase `commit`; section 10, "Termination before the commit" | A lease already `broken` before the commit sends no `COMMIT` and ends in `ConnectionLostError` (500), not `CommitOutcomeUnknownError` | Nothing can have been committed; the outcome is known. Still `500` (D45's closed list) |
| DV-04 | 3 | Section 5, phase `commit` | Status `'I'` before `COMMIT` is `TransactionStateError` (500) | V7 showed that `COMMIT` with no open transaction answers the tag `COMMIT`: the work ended the transaction itself, and its effects are not ours to confirm |
| DV-05 | 3 | Section 5, confirmed rollback | Also required: status `'T'` or `'E'` before `ROLLBACK`, and a lease not `broken`. A `broken` lease sends no `ROLLBACK` | Finding U3-01: a `ROLLBACK` after the work ended the transaction answers `ROLLBACK` and undoes nothing |
| DV-06 | 3 | T2, section 4 | Names as built: `TransactionLifecycle.run(begin, work)`, `BEGIN_READ_COMMITTED`, `BEGIN_READ_ONLY_SNAPSHOT`, `DatabaseConnection.transactions`, `createApplicationDatabase`, the `DbTransaction` type. The three timeouts are bounded to 1..2147483647 ms | Naming; the upper bound is the largest value the timers and PostgreSQL accept |
| DV-07 | 3 | Section 13 | The portfolio specification was updated in unit 3: `503 temporarily-unavailable` when no connection is obtained | The behavior changed in that unit (T2) |
| DV-08 | 3 | Section 5 | Infrastructure errors `TransactionStateError`, `ConnectionLostError`, `RollbackFailedError`, `CommitOutcomeUnknownError` and `CommitRolledBackError`; the lease logs only the first error of a connection | pg may report one disconnection twice |
| DV-09 | 4 | T4, section 4 | `asLockConflict` maps `55P03`/`40P01` inside the runner's work; `TransactionLifecycle` is unchanged. Only a pg `DatabaseError`, or a `DrizzleQueryError` directly around one, is recognized; causes are not searched further | Application and lifecycle errors are never reclassified, whatever their causes hold; the lifecycle rethrows only after a confirmed rollback |
| DV-10 | 4 | T3 | `DB_LOCK_TIMEOUT_MS` gets the same upper bound as the other timeouts | A larger value is not a valid `lock_timeout` |
| DV-11 | 3, 4 | Section 10 | The deadlock test lives in `drizzle-transaction-runner.test.ts`, where `TemporarilyUnavailableError` is produced. Additional files: `lock-conflict.test.ts`, `portfolio-availability.test.ts`, `submission-row-mapping.test.ts` | The mapping belongs to the runner (DV-09) |
| DV-12 | 5 | T8, section 7, unit 5 | Two migrations: `0004_orders_userid_id_key` (the unique constraint) and `0005_order_submissions` (the table). Generated in two steps from `schema.ts`; neither SQL file edited by hand | V2: drizzle-kit emits the composite foreign key before the unique constraint it needs, which PostgreSQL refuses (`42830`). The migrator applies both in one transaction (U5-01) |
| DV-13 | 5 | T11 (unit 6) | `OrderType`, `parseOrderType` and `TradeSide` arrived in unit 5 | The repositories of unit 5 need them |
| DV-14 | 5 | Section 7 | `toNumericText` and `toIntegerColumn` in `repositories/column-values.ts`, instead of `formatHundredths` | Exact conversions for the `NUMERIC` and `INTEGER` columns, shared by the order and submission repositories; an integer out of range is `UnrepresentableValueError` |
| DV-15 | 5 | Unit 5 | The inspection script tells `PENDING (migration X)` from `MISSING (migration X applied)`, and reports `MISSING NOT NULL` and `DEFINITION DIFFERS` | Finding U5-02 |
| DV-16 | 6 | T11 | `checkComputedQuantity` (`valid`, `zero`, `above-maximum`); `financial-consistency.ts` reuses `availableShares`; `EvaluatedStatus` names the three statuses | The quantity limits stay in the domain; one definition of available shares |
| DV-17 | 7 | T12, section 4 | `SubmittedOrder`, `assertValidSubmittedOrder` and `InvalidSubmittedOrderError` live in `application/use-cases/submitted-order.ts`; the error is internal (generic `500`) | A failed check is a bug, not a client error |
| DV-18 | 8 | T15 | The order path formatter is `formatSubmitOrderPath`, a `PathFormatter` passed to `parseRequest` | Naming |
| DV-19 | 9 | Section 10, synchronization rules | N-request scenarios also observe the lock queue, rooted at the holder: only the first waiter is blocked by the holder itself, the rest by the waiters ahead (U9-F01). Helpers in `test/support/order-sync.ts`; `startOrderApplication` takes configuration overrides | Observed PostgreSQL behavior (tuple-lock queue). Each suite sets its pool size and timeouts (for example `DB_POOL_MAX=1` for pool exhaustion) |
| DV-20 | 9 | Section 10, "Pool state" | Pool state (`totalCount`, `idleCount`) is asserted in the integration tests of the lifecycle and the runners, not after each HTTP path | The functional tests observe outcomes through HTTP and independent queries |
| DV-21 | 9, 10 | Section 12 | Commit messages: unit 9 `test(orders): verify concurrency and transactional failures`; unit 10 `docs(orders): consolidate order submission implementation` | Approved with each unit |
