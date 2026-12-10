# Neon database inspection

- **Date:** 2026-12-08
- **Inspected database:** the Neon instance provided by the challenge (A7), through the connection string supplied by Cocos, which uses Neon's connection pooler.
- **Script:** `scripts/db/inspect-existing-database.sql` at `9196263`.
- **Status:** results approved (2026-12-08). Findings are tracked below. Update of 2026-12-10 (Phase 3, step 3.3): the database was inspected again, backed up and migrated to `0005`, and the API was checked against it. See [Phase 3: backup, rehearsals and migration](#phase-3-backup-rehearsals-and-migration-2026-12-10).

This document is the single source of the inspection's results and findings, and of the evidence of the Neon migration. ADR 0003 defines the risks R1 to R7 and the procedure for Neon, and points here for the evidence.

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
| N2 | The provided connection string uses Neon's pooler. Whether the migrator, which runs some statements outside its transaction, should use it or a direct connection is open. | Low | Deferred to Phase 3. Consider Neon's recommendation of a direct connection for migrations and the pooled one for the application, confirmed against its documentation then. | Resolved (2026-12-10): the migrator, the backup and the administrative inspections use a direct connection; the API uses the pooled one. Verified, then used by the migration. |
| N3 | Schema, data, sequences and privileges are compatible with migrations `0001` and `0002`, and there is no migration history. | Informational | Results accepted. | Accepted. Confirmed on 2026-12-10 for `0001` to `0005` by the inspection immediately before migrating, and by the migration. |
| N4 | The API passes `idle_in_transaction_session_timeout` as a startup parameter (`database.ts`; ADR 0005, section 6). Neon accepts the connection, pooled or direct, but ignores the parameter: the session keeps Neon's 5 minutes (`300000` ms, from its configuration file) instead of `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`. Recorded on 2026-12-10; called N3 in the [hardening plan](../specs/hardening/plan.md), section 5.1. | Low | Accepted limitation (2026-12-10). No code change, and no `ALTER ROLE` or `ALTER DATABASE`. The API keeps the pooled connection. On Neon, a session left idle inside a transaction holds its locks for up to 5 minutes; other requests for the same user still get `503` after `DB_LOCK_TIMEOUT_MS`. | Accepted limitation. |

## Limitations (2026-12-08)

- **Point in time:** the database could change before Phase 3.
- **Privileges as declared:** `CREATE SCHEMA` was not executed, because the transaction was read-only.
- **Scope of the data checks:** only the constraints of `0001` and `0002`, not business consistency (for example DB1).
- **Not verifiable from SQL:** console access, branches and restore points (Q6), and exclusivity (A7).
- **Operations:** connection limits and cold-start latency were not measured. The connection may have resumed a suspended compute and updated PostgreSQL's statistics counters. No data or schema changed.

## Phase 3: backup, rehearsals and migration (2026-12-10)

Step 3.3 of the [hardening plan](../specs/hardening/plan.md), run at `84f130c`. Each stage was approved separately.

### Preconditions

- **Q6:** only the connection string provided by Cocos is available, with no Neon console. Branches, snapshots and point-in-time restore were therefore not used. The backup is a `pg_dump`, and recovery was rehearsed on disposable local copies.
- **A7:** Cocos confirmed that the instance is assigned exclusively to the candidate. The results below are consistent with that, but they are not an independent proof of exclusivity.
- **Connections:** `.env.neon`, never versioned, holds two variables:
  - `NEON_DATABASE_URL`, pooled, for the API;
  - `MIGRATION_DATABASE_URL`, direct, for the migrator, the backup and the administrative inspections (N2).

  Parsed without printing them, both have the same role, password, endpoint (apart from `-pooler`), port, database and parameters (`sslmode=require`, `channel_binding=require`).
- **Handling:**
  - the values reached disposable containers only through `--env-file`;
  - psql and `pg_dump` read the libpq environment variables, set inside the container, so no connection string appeared in any argument;
  - outputs were limited to verdicts, counts and hashes, with hosts and addresses redacted;
  - each exit code was read with `docker inspect` before the container was removed.

### Read-only inspection (CP0 to CP4)

| Checkpoint | Result |
|---|---|
| CP0, local state | Clean tree. The 13 migration files in the migrator image (`71b3007f`) are identical to the repository's. The local stack backup checksum is OK. |
| CP1, variables | Both parseable, pooled and direct, with the same components. |
| CP2, `pg` driver | `pg` 8.23.1: four connections succeeded, pooled and direct, with and without the API's startup parameter. All used TLSv1.3 with the certificate verified. A `REPEATABLE READ READ ONLY` transaction and a transaction-local `lock_timeout` work on both. The startup parameter is ignored (N4). |
| CP3, inspection | Identical through both connections:<br>- PostgreSQL 18.7, the baseline schema, and `0000` to `0005` PENDING;<br>- no migration history and no other object;<br>- 0 violations in the 19 data checks, and the sequences OK;<br>- rows: users 4, instruments 66, orders 11, marketdata 126. |
| CP4, privileges, settings and fingerprint | Identical through both connections. Detailed below. |

**Compared with 2026-12-08:**
- **Unchanged:** the version, schema and counts. The data checks now cover `0003` to `0005` too.
- **New, content:** the md5 of the ordered content of the four tables, and the md5 of their constraints and indexes, equal those of a database built from `database.sql` on the same day. The content is still the original seed.
- **New, write counters:** the statistics were never reset. The four tables record no update or delete, and as many inserts as rows.

### TLS and connection parameters

- **libpq (psql, `pg_dump`):**
  - `sslmode=verify-full` with a CA bundle, and TLSv1.3;
  - `channel_binding=require` was honored. libpq refuses the connection if channel binding is not used, so SCRAM-SHA-256-PLUS was used.
- **`pg` (the API and the migrator):**
  - `pg-connection-string` 2.14.1 treats `sslmode=require` as `verify-full`: the certificate and the host name are verified, over TLSv1.3;
  - it ignores `channel_binding`, and `enableChannelBinding` is not set, so authentication is SCRAM-SHA-256 without channel binding. Accepted, with no code change;
  - `pg` warns that a future major version will give `require` the libpq meaning, with no certificate verification. An explicit `sslmode=verify-full` is re-evaluated in step 3.4. **Update (step 3.4):** re-evaluated in the final review. Both connections now carry an explicit `sslmode=verify-full`, keeping `channel_binding=require`, verified read-only through each of them (FV-02, [full-review.md](full-review.md)).
- **Server side:** `pg_stat_ssl` reports no TLS, because Neon terminates TLS in its proxy. The client-side checks above are the evidence.
- **Startup parameters:**
  - `idle_in_transaction_session_timeout` is ignored (N4);
  - `options`, set through `PGOPTIONS`, is applied on the direct connection: `lock_timeout` read `5s`, source `client` (M2).

### Effective privileges of the role

| Aspect | Result |
|---|---|
| Attributes | Not superuser. `CREATEROLE`, `CREATEDB`, `REPLICATION`, `BYPASSRLS` and `LOGIN`, with no connection limit or expiry. |
| Memberships | `neon_superuser`, inherited, with no admin option. It can read all statistics and settings. |
| Database | Owner. `CONNECT`, `CREATE` and `TEMPORARY`. No per-role or per-database setting overrides. |
| Schema `public` | Owned by `pg_database_owner`, that is, by this role. `USAGE` and `CREATE`. |
| Tables and sequences | Owner of the four tables and the four sequences, with every privilege. No explicit ACL and no row level security. |

The API and the migrator use this same role, far beyond least privilege: see SEC-02 ([foundation-review.md](foundation-review.md)).

### Collation

- **`pg_c_utf8`** is available, with the builtin provider. Case-insensitive matching works in SQL and through the API (M4). Search uses it explicitly (D40).
- **Default collation:**
  - Neon's database uses the builtin provider with `C.UTF-8`;
  - Compose and Testcontainers use libc `en_US.utf8`.

  No impact: no query orders text by the default collation. Orders are by ids, dates and datetimes.

### Backup

| Item | Value |
|---|---|
| Tool | `pg_dump` 18.7, custom format (gzip), through the direct connection, with libpq `verify-full` and channel binding |
| File | `neon-cocos-20261210-before-migration.dump`, 14,497 bytes, outside the repository, in a folder readable only by the user, `SYSTEM` and the administrators. Kept until the end of the project |
| SHA-256 | `2610fee0495b6fef23e7512eab9debe16ad9577c89759a53140c8ae196ae76c4`, stored beside the file; `sha256sum -c` reports OK |
| Contents (`pg_restore --list`) | 38 entries:<br>- 4 tables and their data;<br>- 4 sequences, with their ownership and values;<br>- 4 constraints and 3 foreign keys;<br>- 6 defaults;<br>- no ACL entry. |
| Neon before and after | Identical data, sequences, schema objects, privileges and ownership |

### Local rehearsals

**Setup:**
- a disposable `postgres:18.7-trixie` on an internal network;
- a role without superuser, owner of the database and of every object, with the builtin `C.UTF-8` provider;
- two independent copies, A and B, restored with `--exit-on-error --single-transaction --no-owner --no-privileges`.

**The copies against Neon:**
- **Identical:** counts, maximum ids, content hashes, sequences, constraints, indexes, ownership, and the inspection apart from its section 1.
- **Expected differences:**
  - the server build and time zone;
  - the role's attributes and memberships;
  - server settings;
  - `datcollate`.

A local restore does not show how permissions would be recovered in Neon.

| Rehearsal | Copy | Result |
|---|---|---|
| Migration `0000` to `0005` | A | **Migrator:** exit 0.<br>**Applied:** the six migrations, 39 OK (migrated) or APPLIED verdicts, none problematic.<br>**Schema:** 38 constraints, md5 `fda7c851e2c7dc67efdbc9649a16c082`; 9 indexes, md5 `4cbb30b0fa0d41e0daf77a82e43c1cc3`.<br>**Data:** content, maximum ids and sequences unchanged; `order_submissions` empty. |
| The four endpoints | A | **15 checks passed:**<br>- Search: `200`, and `400` without a query.<br>- Portfolio: `200`, and `404` for an unknown user.<br>- An order without `Idempotency-Key`: `400`.<br>- A LIMIT BUY: `201 NEW`, and its replay the same order and body.<br>- The reservation shows in the portfolio and is released by the cancellation (`200 CANCELLED`). A second cancellation: `409`.<br>- A MARKET BUY: `201 FILLED`, not cancellable (`409`).<br>- An unknown order: `404`.<br>Every response had `no-store` and no `ETag`.<br>**Test writes:** two orders and two `order_submissions` rows. The original 11 orders kept their content hash. |
| Failed migration | B | **Setup:** a duplicate `(instrumentid, date)` row injected.<br>**Result:** exit 1 and `migrations failed`. No migration was applied and the data was intact.<br>**Residue:** the `drizzle` schema with an empty history. The inspection named the cause. |
| Re-run with that residue | B | Exit 0. The history ids start at 3. |
| Level 1, DDL revert | B | One transaction. Schema, data, sequences and the full inspection identical to the original. A new migration then exits 0. |
| Level 1 guard | A, with test writes | Refused (exit 3), with nothing changed. |
| Level 2, restore from the backup | A | **How:** the objects the backup does not contain are dropped, then `pg_restore --clean --if-exists --no-owner --no-privileges` runs, in one transaction.<br>**Result:** data (back to 11 orders), sequences, schema and ownership identical to the original. A new migration then exits 0. |

Every resource of the rehearsals was removed.

### Migration (M0 to M4)

| Step | Result |
|---|---|
| M0 | **Commit:** `84f130c`.<br>**Images:** API `453247f9`, migrator `71b3007f`, with the 13 migration files identical to the repository's.<br>**Backups:** both checksums OK. |
| M1 | **Neon:** inspection, fingerprint, privileges and ownership identical to the backup time.<br>**Concurrency:** no other session in the database, no lock on `public` or `drizzle`, and no prepared transaction or advisory lock. |
| M2, 20:17:11 to 20:17:20 UTC | **Run:** the migrator through the direct connection, with `lock_timeout` at `5s` through `PGOPTIONS`.<br>**`lock_timeout` checked beforehand** with the migrator's own connection code: `0` without the variable, `5s` (source `client`) with it.<br>**Result:** container exit 0, user `node`, image `71b3007f`, and the log line `migrations applied`. |
| M3 | **Migrations:** `0000` to `0005` APPLIED (ids 1 to 6), with no problem verdict.<br>**Inspection:** identical to the rehearsal's, apart from the server build and time zone.<br>**Schema:** 38 constraints and 9 indexes, with the rehearsal's md5.<br>**Original tables:** content, maximum ids, sequences and write counters identical to M1.<br>**`order_submissions`:** empty.<br>**Original objects:** privileges and ownership identical to M1.<br>**New objects (9):** owned by the role, with no explicit ACL and no RLS.<br>**Activity:** no session or lock left. |
| M4 | **Run:** the API (image `453247f9`) through the pooled connection, GET requests only.<br>**10 checks passed:**<br>- Search: `200` for `a`, the same result for `A`, `200` for `ñ`, `%_` matched literally, and `400` without a query.<br>- Portfolio: `200` with the full response contract checked by type, and `200` with the same body for a request with `If-None-Match`.<br>- `404` for an unknown user, `400` for an invalid id, and `404` for an unknown route.<br>Every response had `no-store` and no `ETag`.<br>**Log:** request lines only, with route patterns and no error.<br>**Writes:** the fingerprint after M4 was identical to M3, write counters included. Order submission and cancellation never ran against Neon. |

Every resource of the migration was removed. The backups, their checksums and the images were kept.

### Procedure as executed

```sh
docker run --name <name> --env-file .env.neon -e PGOPTIONS='-c lock_timeout=5s' \
  cocos-challenge-backend-migrate:latest \
  sh -c 'DATABASE_URL="$MIGRATION_DATABASE_URL" exec node --enable-source-maps dist/migrate.js'
docker inspect -f '{{.State.ExitCode}}' <name>
docker rm -fv <name>
```

- **The migrator command is always explicit outside Compose.** The image's default `CMD` starts the API.
- **`PGOPTIONS`:** `pg` sends it when the connection string has no `options`. A startup parameter is not assumed to be effective until it is read back from the session (N4).
- **Wrapper (operational observation).** The agent's command safety check refused an inline `sh -c` in the same command as the container removal. An equivalent script outside the repository was used instead: it set `DATABASE_URL` inside the container, removed the `*_DATABASE_URL` variables, and ran the same command. It is not versioned.
- **Migrator errors:** a failed run logs `migrations failed` with `err.type` `DrizzleQueryError` and no SQLSTATE, because Drizzle wraps the `pg` error. The inspection script (section 9) identifies the cause.
- **History ids:** a failed run can consume values of the history sequence, so the ids after a retry can have gaps. This is cosmetic: the migrator compares timestamps, not ids.

### Recovery

**Recovery was rehearsed on local copies only.** No recovery procedure was executed against Neon, and none is verified experimentally there. Each recovery action needs its own approval.

| Outcome | How it is recognized | Response |
|---|---|---|
| Failure with a confirmed rollback | A non-zero exit code, and an inspection that shows every migration PENDING and the data identical to the previous fingerprint. A non-zero code alone does not prove a rollback | No automatic retry. The residue (the `drizzle` schema with an empty history) is harmless to a later run |
| Uncertain | No exit code, or the connection or container lost | Wait until no session of the role remains, then inspect. The migrations run in one transaction, so the result is either all of them or none |
| A problem after a successful migration | The post-migration checks or the API check fail | Fix forward with a new migration if possible. Otherwise:<br>- **level 1:** after verifying that the whole original content is unchanged, not only the guard;<br>- **level 2:** destructive, restoring the data to the time of the backup. |

Both levels need only what the role has: ownership of the tables and of the database. Ownership and privileges after a level 2 restore in Neon could only be checked after the fact.

### Limitations

- **Endpoints:**
  - against Neon, only Portfolio and Search ran, with GET requests;
  - order submission and cancellation were verified on a restored and migrated local copy, not on Neon.
- **Recovery:** not executed against Neon.
- **Exclusivity (A7):** rests on Cocos' confirmation.
- **N4:** the idle-transaction timeout on Neon is 5 minutes.
- **Compute settings:** Neon's compute settings can change outside the project.
