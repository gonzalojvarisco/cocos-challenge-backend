# Neon database inspection

- **Date:** 2026-12-08
- **Inspected database:** the Neon instance provided by the challenge (A7), through the connection string supplied by Cocos, which uses Neon's connection pooler.
- **Script:** `scripts/db/inspect-existing-database.sql` at `9196263`.
- **Status:** results approved (2026-12-08). Findings are tracked below.

This document is the single source of the inspection's results and findings. ADR 0003 defines the risks R1 to R7 and the procedure for Neon, and points here for the evidence.

## Scope and method

- **Purpose:** check, before Phase 3, whether the migrations can be applied to the pre-initialized database without running `database.sql` again (ADR 0003, "Pre-initialized databases").
- **Method:** the approved command, with `--env-file .env.neon` and `NEON_DATABASE_URL`. A wrapper outside the repository redacted hosts and addresses from psql errors; none occurred.
- **Guarantees:**
  - one `READ ONLY` transaction, rolled back at the end;
  - no `nextval()` or `setval()`;
  - output limited to metadata, booleans and counts;
  - the connection string was never read, printed or stored.
- **Not repeated:** these results describe the database on 2026-12-08 only. The inspection must be repeated immediately before migrating (ADR 0003, Neon procedure, step 3).

## Results

| Area | Result |
|---|---|
| Server | PostgreSQL **18.7** (Neon build). Session time zone GMT, encoding UTF8. The session was read-only. |
| Tables | All four present (`users`, `instruments`, `orders`, `marketdata`). |
| Columns | All 24 match `database.sql` in type, `SERIAL` default and nullability, in the baseline state. |
| Constraints | The 4 primary keys and 3 foreign keys match by kind, columns and referenced table. The 5 checks of `0001` and the `UNIQUE (instrumentid, date)` of `0002` are pending. |
| Indexes | Only the 4 primary keys. `orders_userid_datetime_id_idx` (`0001`) and `marketdata_instrumentid_date_key` (`0002`) are pending. |
| Other objects | None: no extra tables, views, triggers, policies, schemas, or extensions other than `plpgsql`. |
| Migration history | None: no `drizzle` schema. The migrator would record the no-op `0000_baseline`, then apply `0001` and `0002`. |
| Data against `0001` and `0002` | 0 violations in 16 checks: NULLs in the 8 `orders` columns and in `marketdata.instrumentid` and `date`; `side`, `type` and `status` values outside the checks; `size <= 0`; `price <= 0`; duplicate `(instrumentid, date)`. |
| Sequences | All 4 are owned by their tables, readable and usable, and ahead of `max(id)`. |
| Privileges | Not superuser. CREATE on the database, ownership of the 4 tables, and SELECT, INSERT and UPDATE on them. Row level security disabled. |
| Volume | users 4, instruments 66, orders 11, marketdata 126: the same counts as a database built from `database.sql`. This suggests the data has not changed since it was loaded; it does not confirm that the instance is exclusive (A7). |

## Findings

| Id | Finding | Severity | Decision (2026-12-08) | Status |
|---|---|---|---|---|
| N1 | Neon runs PostgreSQL 18.7, while Docker Compose, Testcontainers and the ADR 0003 verification used PostgreSQL 17. The migrations were not verified on 18. | Medium | Align development and testing with PostgreSQL 18 before Phase 2. | Resolved (2026-12-08): Compose and Testcontainers run PostgreSQL 18.7, and the applicable ADR 0003 checks pass ("Re-verification on PostgreSQL 18"). |
| N2 | The provided connection string uses Neon's pooler. Whether the migrator, which runs some statements outside its transaction, should use it or a direct connection is open. | Low | Deferred to Phase 3. Consider Neon's recommendation of a direct connection for migrations and the pooled one for the application, confirmed against its documentation then. | Deferred to Phase 3. |
| N3 | Schema, data, sequences and privileges are compatible with migrations `0001` and `0002`, and there is no migration history. | Informational | Results accepted. | Accepted. To be confirmed by the inspection before migrating. |

## Limitations

- **Point in time:** the database could change before Phase 3.
- **Privileges as declared:** `CREATE SCHEMA` was not executed, because the transaction was read-only.
- **Scope of the data checks:** only the constraints of `0001` and `0002`, not business consistency (for example DB1).
- **Not verifiable from SQL:** console access, branches and restore points (Q6), and exclusivity (A7).
- **Operations:** connection limits and cold-start latency were not measured. The connection may have resumed a suspended compute and updated PostgreSQL's statistics counters. No data or schema changed.
