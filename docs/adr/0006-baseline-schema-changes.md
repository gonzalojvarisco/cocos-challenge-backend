# ADR 0006 — Baseline schema changes

- **Status:** Accepted (2026-12-07). Updated on 2026-12-09 by the order-submission plan: migrations 0003 (finding PF-01) and 0004 (ADR 0007). Implemented with order submission: `0003` in `6c14338`; the planned `0004` as two migrations, `0004` and `0005`, in `0f47bb1` (implementation note below). Updated on 2026-12-10 (Phase 3): the wording on index use, and no constraint on `marketdata.close` (update at the end).
- **Date:** 2026-12-07
- **Related:** DB1–DB9, A1, D2, D29, D33, D35, D38, D42, INV-O1, INV-O2, ADR 0002, ADR 0003, ADR 0004, ADR 0005, ADR 0007; finding PF-01 ([portfolio-review.md](../audits/portfolio-review.md))

## Context

The challenge allows the schema to be changed with justification. Each `DB#` observation is evaluated individually, and a change is adopted only if a requirement, an invariant or an access path needs it. `database/database.sql` is never modified; changes are Drizzle migrations on top of it (ADR 0003).

## Evaluation of the observations

| Id | Change? | Justification |
|---|---|---|
| DB1 negative seed holding | No | D29: historical data is not corrected. D5, D30 and D31 handle it. |
| DB2 `FILLED` LIMIT order in the seed | No | Accepted as history (A4). |
| DB3 instruments without market data | No | Handled by D6 and D10. |
| DB4 NULL `open`/`high`/`low` | No | No requirement uses these columns. |
| DB5 seed prices rounded to 2 decimals | No | The baseline cannot be modified, and the stored values are what the system uses. |
| DB6 lowercase column names | No | Renaming adds churn and no function. They are mapped in the Drizzle schema (ADR 0003). |
| DB7 missing constraints and indexes | **Partly** | See the changes below. |
| DB8 `orders.size INT` for cash amounts | No | Creating cash movements is out of scope (D12). Documented as a limitation. |
| DB9 `orders.price NUMERIC(10, 2)` | No | It bounds the inputs (D42), and that is enough. |

## Options for the integrity constraints

| Option | Advantages | Costs |
|---|---|---|
| **A. Validated `CHECK` and `NOT NULL` constraints** | Defense in depth for INV-O1 and INV-O2. They are easy to change later, unlike PostgreSQL enum types. The baseline complies. | The migration fails if some environment holds data that violates them. That failure is explicit, so the data is never silently accepted. |
| B. `CHECK … NOT VALID` | Applies only to new rows, matching D29 literally. | Existing rows remain unchecked, and an update of a violating historical row (for example a cancellation) would fail at that moment. |
| C. PostgreSQL enum types | Strong typing. | Harder to change, and they need type migrations. |
| D. No constraints | No migration. | Integrity relies only on the application. |

## Decision: proposed changes

### Migration 0001 — orders integrity and access path

The SQL below is indicative. The actual migration is generated from the Drizzle schema.

```sql
ALTER TABLE orders
  ALTER COLUMN instrumentid SET NOT NULL,
  ALTER COLUMN userid       SET NOT NULL,
  ALTER COLUMN size         SET NOT NULL,
  ALTER COLUMN price        SET NOT NULL,
  ALTER COLUMN type         SET NOT NULL,
  ALTER COLUMN side         SET NOT NULL,
  ALTER COLUMN status       SET NOT NULL,
  ALTER COLUMN datetime     SET NOT NULL;

ALTER TABLE orders
  ADD CONSTRAINT orders_side_check   CHECK (side IN ('BUY', 'SELL', 'CASH_IN', 'CASH_OUT')),
  ADD CONSTRAINT orders_type_check   CHECK (type IN ('MARKET', 'LIMIT')),
  ADD CONSTRAINT orders_status_check CHECK (status IN ('NEW', 'FILLED', 'REJECTED', 'CANCELLED')),
  ADD CONSTRAINT orders_size_check   CHECK (size > 0),
  ADD CONSTRAINT orders_price_check  CHECK (price > 0);

CREATE INDEX orders_userid_datetime_id_idx ON orders (userid, datetime, id);
```

| Change | Justification | Compatibility with the original data |
|---|---|---|
| `NOT NULL` on the 8 business columns | Every order needs all of them, for A6 and INV-O1. Without them, a missing value would surface as a wrong balance instead of an error. | All 11 seed orders have all 8 values. |
| `orders_side_check` | INV-O2. The cash sides stay allowed because the history contains them (D12). | Seed values: `BUY` 6, `SELL` 3, `CASH_IN` 1, `CASH_OUT` 1. |
| `orders_type_check` | INV-O2 | Seed values: `MARKET` 7, `LIMIT` 4. |
| `orders_status_check` | INV-O2 | Seed values: `FILLED` 7, `NEW` 2, `CANCELLED` 1, `REJECTED` 1. |
| `orders_size_check`, `orders_price_check` | INV-O1 | All seed sizes and prices are > 0. `price > 0` alone admits `NaN`; migration 0003 closes that gap. |
| Composite index `(userid, datetime, id)` | Every operation and portfolio read loads the user's orders in chronological order (ADR 0004). The index is designed to serve both the filter and the order, so that a sort step can be avoided; whether the planner uses it is its choice, and it has not been verified with `EXPLAIN`. It supersedes a single-column `(userid)` index, which the composite index's prefix already covers. PostgreSQL does not index foreign keys automatically. | Not applicable (an index). |

**Deterministic chronological order.** D2 applies `FILLED` orders "in chronological order", but nothing prevents two orders from having the same `datetime`. The proposed total order is **`datetime ASC, id ASC`**.
- `id` is unique and increases with insertion. A user's operations are serialized by the user lock (ADR 0005), so among a user's orders the higher `id` was always inserted later.
- In the seed, every order has a distinct `datetime`, and `id` order matches `datetime` order.
- **Limitation:** if the server clock went backwards, a new order could get an earlier `datetime` than an existing one. The ordering would still be deterministic, but would differ from insertion order. Accepted: A2 defines `datetime` as server time, and the application writes UTC.

This order is recorded in `assumptions.md` as D35, a refinement of D2, together with its clock limitation.

### Migration 0002 — market data determinism

```sql
ALTER TABLE marketdata
  ALTER COLUMN instrumentid SET NOT NULL,
  ALTER COLUMN date         SET NOT NULL;

ALTER TABLE marketdata
  ADD CONSTRAINT marketdata_instrumentid_date_key UNIQUE (instrumentid, date);
```

| Change | Justification | Compatibility with the original data |
|---|---|---|
| `NOT NULL` on `instrumentid` and `date` | A1 picks the most recent row by `date`. In PostgreSQL, `ORDER BY date DESC` puts NULLs **first** by default, so a row with a NULL date would be taken as the latest. | All 126 seed rows have both values. |
| `UNIQUE (instrumentid, date)` | Two rows for the same instrument and date would make "the most recent row" ambiguous (A1). Its index can also serve the latest-price lookup, scanned backwards on `date`, if the planner chooses it. A NULL, zero or negative `close` in the latest row means no price (D33, D38); `close` stays nullable and unconstrained. | No duplicate (`instrumentid`, `date`) pairs in the seed. |

### Identifier sequences

- Every `INSERT` in `database.sql` omits the `id` column, and the file never calls `setval`. The `SERIAL` sequences therefore advance with each seed row and stay consistent with `max(id)` after the baseline is loaded. This was verified statically on 2026-12-07.
- **Step 1.4 check:** after loading the baseline, and again after the migrations, verify that for `users`, `instruments`, `orders` and `marketdata` the next sequence value is greater than `max(id)`.
- **Test rule:** truncation uses `RESTART IDENTITY`, and fixtures never insert explicit ids. If a fixture ever needs an explicit id, it must advance the sequence with `setval`.

### No silent rounding at persistence

- PostgreSQL **silently rounds** a value with more than 2 decimals written into `NUMERIC(10, 2)`. Values outside the range (`abs ≥ 10^8`) raise an error, and so do `INT` overflows of `size`.
- The application must therefore never rely on the database to round. Every price and amount is validated to at most 2 decimals and within the column range before it is persisted, and every size must fit in `INT`.
- The exact input limits are D42, and ADR 0002 performs the conversion.

### Migration 0003 — order prices exclude `NaN` (finding PF-01)

**The gap.** PostgreSQL orders `NaN` above every number, so `NaN > 0` is true and `orders_price_check` accepts a `NaN` price. Reproduced on PostgreSQL 18 by the portfolio review:
- a stored `NaN` makes that user's portfolio answer `500` permanently, because `Money.parse` rejects it;
- the system fails closed, but the database does not prevent the state, although this ADR and the repository comment said it did.

```sql
ALTER TABLE orders DROP CONSTRAINT orders_price_check;
ALTER TABLE orders ADD CONSTRAINT orders_price_check CHECK (price > 0 AND price <> 'NaN'::numeric);
```

| Option | Advantages | Costs |
|---|---|---|
| **A. Redefine `orders_price_check` with the same name** | One check holds the whole rule, and constraint names do not change | A `DROP` and an `ADD` |
| B. Add `orders_price_not_nan_check` | An `ADD` only | Two constraints for one rule |

**Decision: A.**
- **Semantics:** PostgreSQL treats every `NaN` as equal, so `price <> 'NaN'` excludes it.
- **Compatibility:** the baseline has no `NaN` price. A pre-initialized database that had one would stop the migration explicitly; the inspection script counts such rows, as an aggregate, before any migration (ADR 0003).
- **`marketdata.close`** admits `NaN` as well. The order flows treat it as invalid stored data (`500`, never "no price"). The future `close` constraint (D38, Phase 3) must exclude `NaN` with the same criterion. Phase 3 adds no such constraint (update at the end).

### Migrations 0004 and 0005 — `order_submissions` (ADR 0007)

Approved as one migration, `0004`; implemented as two (implementation note at the end of this section).

**On `orders`:** `orders_userid_id_key UNIQUE (userid, id)`.
- **Purpose:** it is the target of the composite foreign key of `order_submissions`, so that an identity can only reference an order of its own user.
- **Primary key:** `id` stays the primary key.
- **Compatibility:** the constraint cannot fail on existing data, because `id` is already unique.
- **Cost:** one more index maintained on each order insert.

The table, its constraints and their alternatives are defined in ADR 0007.

**Checks** exclude `NaN` from `order_submissions.amount` with the same criterion as migration 0003.

**Collation:** the identity key is declared `COLLATE "C"`, so that its equality is byte-wise and independent of the database's default collation. Drizzle columns have no collation option, so the column is declared through a Drizzle custom type. A test asserts the resulting collation.

**Implementation note (2026-12-09, order submission, unit 5).** drizzle-kit emits the composite foreign key before the unique constraint it references, which PostgreSQL refuses (`42830`). The change is therefore two generated migrations: `0004_orders_userid_id_key` (the unique constraint) and `0005_order_submissions` (the table, its checks and the foreign key). They were generated in two steps from `schema.ts`, and neither SQL file was edited by hand. Drizzle's migrator applies all pending migrations in one transaction; a test shows that a failure in `0005` leaves nothing of `0004` either. Recorded in the [order-submission plan](../specs/submit-order/plan.md), section 17 (DV-12), with the evidence in the [implementation record](../specs/submit-order/implementation.md).

### Not adopted

| Candidate | Reason |
|---|---|
| Trigram index for search | About 65 instruments: a sequential `ILIKE` scan is enough. Revisit only with measurements. |
| Constraints on `users` and `instruments` (unique ticker, `NOT NULL`, …) | No requirement or invariant depends on them. |
| Changing `orders.datetime` to `timestamptz` | The timezone of the historical values is unknown, so converting them would be a guess. The application writes UTC, and this is documented. |
| Correcting seed data (DB1, DB2) | D29. |

## Consequences

- The integrity constraints are a second line of defense; the domain still enforces the invariants first.
- The migrations validate the existing rows when they are applied. Data that violated them would stop the migration explicitly, and it would then be evaluated as a new `DB#`.
- Tests run on top of these migrations, so the constraints are exercised on every run.

## Update (Phase 3, 2026-12-10)

Recorded in the [hardening plan](../specs/hardening/plan.md), unit H3. No schema change.
- **Index use:** the statements on the composite index `orders (userid, datetime, id)` and on the index of `UNIQUE (instrumentid, date)` are design intent. The queries are written so that PostgreSQL can use those indexes and avoid a sort. Whether it does is the planner's decision, and depends on the data. It has not been verified with `EXPLAIN`, and with the seed's volumes a sequential scan may be chosen.
- **`marketdata.close`:** no `CHECK` constraint is added. The `marketdata.close` part of finding PF-01 is an accepted limitation ([portfolio-review.md](../audits/portfolio-review.md)), and `close` stays nullable and unconstrained. The behavior is unchanged: a `NaN` close is invalid stored data (`500`), and a NULL, zero or negative close means no price (D38).
