# ADR 0003 — Persistence and migrations

- **Status:** Accepted (2026-12-07). The procedure was verified in practice in step 1.4; see the checklist. Amended (2026-12-08): empty and pre-initialized databases follow different paths (procedure step 4, and "Pre-initialized databases"). Amended (2026-12-08): development and tests move to PostgreSQL 18, the version of the provided Neon database (finding N1); see "Re-verification on PostgreSQL 18". Updated on 2026-12-10 (Phase 3): the provided Neon database was migrated following this procedure; see "Resolution (Phase 3)". The decisions are unchanged.
- **Date:** 2026-12-07
- **Related:** NFR-8, DB6, A7, Q6, CLAUDE.md (immutable files)

## Context

- **Stack:** PostgreSQL, accessed with `pg` and Drizzle ORM. Migrations with Drizzle Kit (agreed). The major version was 17 until 2026-12-08, and is now 18, the version of the provided Neon database.
- **Baseline:** `database/database.sql` creates the tables and inserts seed data. It must never be modified.
- **Column names:** the baseline stores camelCase columns in lowercase (DB6).
- **Migration history:** Drizzle Kit needs a snapshot of the current schema to generate correct diffs, and applied migrations must never be edited.
- **Tests:** they create their own data and must not depend on the seed.
- **Requirement:** a brand-new empty database must be initialized reproducibly, without duplicating the baseline DDL.
- **Provided database:** the challenge provides a PostgreSQL instance on Neon that is already initialized with `database.sql` (A7). Migrations must reach it without running `database.sql` again.

## Options

| Option | Advantages | Costs |
|---|---|---|
| **A. Apply the baseline first, then Drizzle migrations on top.** The first Drizzle migration captures the baseline snapshot but executes nothing. | `database.sql` stays the single source of the baseline, with no duplicated DDL. Migrations are always tested on top of the real baseline. | The baseline bootstrap is a separate step from the migrations, and it must be documented and scripted. |
| B. Copy the baseline DDL into migration `0000` and move the seed into a seed script | One mechanism for the whole schema. | Duplicates the DDL of `database.sql`, and the seed must be extracted from a file that cannot be modified. |
| C. Handwritten SQL migrations without Drizzle Kit | Full control. | Contradicts the agreed stack, and loses diff generation and the schema snapshot. |

## Decision

Option A.

## Version and procedure verification

Research done on 2026-12-07 against the documentation, then checked in practice in step 1.4 (see the checklist).

**Versions:**
- The latest **stable** Drizzle Kit line is **0.31.x** (0.31.11 at the time of writing). The **1.0** line is still in release candidates (rc.6) and changes the migration layout: one folder per migration, and no `meta/_journal.json`.
- **Decision:** pin the latest stable 0.31.x of `drizzle-kit`, and the `drizzle-orm` version it pairs with, to an exact version. Do not use the 1.0 release candidates.

**Baseline shortcuts not relied on.** The current documentation describes `drizzle-kit pull --init`, which marks the pulled schema as already applied. A 2024 maintainer proposal describes `migrate --no-init`. Neither is confirmed for 0.31.x, and users reported `--no-init` as unrecognized. The procedure therefore uses only long-standing features: `generate` with its snapshots, and the migrator's history table.

**Procedure:**
1. **Schema:** write `src/infrastructure/persistence/schema.ts` mirroring the baseline. It may be bootstrapped with `drizzle-kit pull` against a database built from `database.sql`, then adjusted by hand, for example `instrumentId: integer('instrumentid')`.
2. **Baseline migration:** run `drizzle-kit generate` to produce `0000_baseline`. Its **snapshot** records the baseline schema. Before the migration is ever applied, replace its SQL body with a comment-only no-op that explains that `database.sql` creates the baseline. This is not an edit of an applied migration: it has never run.
3. **Schema changes:** every later change is a regular `generate` from `schema.ts`, diffed against that snapshot.
4. **Initializing a database.** The path depends on whether the baseline already exists:
   - **Empty database:** apply `database.sql`, then run the migrator. The migrator records `0000_baseline` as applied without running any DDL, then applies `0001+`.
     - **Local:** the PostgreSQL image runs `database.sql` from `/docker-entrypoint-initdb.d`, and the `migrate` service runs the migrator.
     - **Tests:** the Testcontainers setup does the same, then truncates the data tables.
   - **Pre-initialized database** (the baseline already exists, as in the provided Neon instance): run **only the migrator**, after the checks in "Pre-initialized databases". **Never run `database.sql` again:** its `CREATE TABLE` statements have no `IF NOT EXISTS`, and psql without `ON_ERROR_STOP` would keep going and insert the seed a second time.
   - **Production image:** in both paths, migrations run with the programmatic migrator of `drizzle-orm`; `drizzle-kit` stays a development dependency.

**Checklist for step 1.4.** Each item passes, or this ADR is revised. All items passed on 2026-12-07, with `drizzle-kit` 0.31.11, `drizzle-orm` 0.45.4 and PostgreSQL 17:
- [x] The installed `drizzle-kit` is the latest stable 0.31.x, pinned exactly.
- [x] `generate` produces `0000_baseline` with a snapshot that matches the baseline (tables, columns, types, foreign keys). The generated foreign keys keep the names PostgreSQL gave them in the baseline (`*_fkey`).
- [x] The migrator applies the no-op `0000_baseline` on a database built from `database.sql`, and records it. The no-op body is comments plus `SELECT 1;`, so the migration has one executable statement.
- [x] After a schema change, `generate` emits only the diff, never a `CREATE TABLE` for a baseline table (`0001_orders_integrity`, `0002_marketdata_integrity`). A further `generate` reports no changes.
- [x] `check()`, `unique()` and multi-column `index()` are emitted by `generate`. `check()` is supported in 0.31.11, so no custom migration is needed.
- [x] **From scratch:** initializing an empty PostgreSQL 17 database (baseline, then migrations) succeeds, both in Compose and in Testcontainers.
- [x] **Repeated runs:** running the migrator again on an already migrated database is a no-op with no errors. Recreating from scratch a second time yields the same schema.
- [x] **Development and test consistency:** Compose and Testcontainers use the same PostgreSQL major version (17), the same `database.sql` and the same migrations folder. The `pg_dump --schema-only` of the Compose database and of a database built with the test procedure (`test/support/database.ts`) are identical.
- [x] **Sequences:** after the baseline and after the migrations, the next value of every `SERIAL` sequence is greater than `max(id)` of its table (ADR 0006).

The checks that can run without Compose stay as permanent integration tests in `test/integration/persistence/migrations.test.ts`.

**Re-verification on PostgreSQL 18** (2026-12-08). The step 1.4 checklist above is the record for PostgreSQL 17 and stays unchanged.
- **Reason:** the provided Neon database runs PostgreSQL 18.7 (finding N1 of [docs/audits/neon-inspection.md](../audits/neon-inspection.md)). Development and tests move to the same major version, so the migrations are verified on the version they will run on.
- **Version used:** PostgreSQL **18.7** (`postgres:18`, `18.7-1.pgdg13+5`), the same minor version as Neon.
- **Data directory:** PostgreSQL 18 images keep data in `/var/lib/postgresql/18/docker` and declare their volume at `/var/lib/postgresql`. Their entrypoint refuses to start if it finds data, or a mount, at the old `/var/lib/postgresql/data`. Compose therefore mounts a new volume, `postgres-data`, at `/var/lib/postgresql`. Any PostgreSQL 17 volume (`db-data`) is left untouched and is never deleted automatically, not even by `docker compose down -v`, which only removes the volumes the Compose file declares.
- **Migrations:** unchanged. `generate` still reports no changes.

Applicable items of the checklist, all passing on PostgreSQL 18.7:
- [x] **From scratch:** in Testcontainers (`npm run verify`) and in Compose, from a new, empty volume: `database.sql` runs once, `migrate` exits 0, and the API starts.
- [x] **Repeated runs:** running `migrate` again is a no-op; the history keeps three entries, with the hashes of `0000` to `0002`. Recreating from scratch a second time yields the same schema (integration test).
- [x] **Persistence:** after recreating the containers (`down` without `-v`, then `up`), PostgreSQL skips initialization, and a fingerprint of data, history, constraints and indexes is identical.
- [x] **Development and test consistency:** the `pg_dump --schema-only` (18.7) of the Compose database and of a database built with the test procedure are identical, ignoring the random `\restrict` token that `pg_dump` adds to each dump.
- [x] **Sequences:** ahead of `max(id)` after the baseline and after the migrations (integration test, and the inspection script on the Compose database).
- [x] **Inspection script:** on the migrated Compose database, the version verdict is `OK` and no item has a problem verdict.

## Pre-initialized databases

Added 2026-12-08. It applies to the Neon instance provided by the challenge, which already holds the tables and data of `database.sql` (A7).

**Environments:**
- **Docker Compose** (local development): empty database, `database.sql`, then migrations.
- **Testcontainers** (automated tests): empty database, `database.sql`, then migrations; the tests truncate the data and create their own.
- **Neon** (final validation and delivery): pre-initialized database; migrations only. Never used by automated tests.

**Migrator behavior** (read in the `drizzle-orm` 0.45.4 source):
- It creates the `drizzle` schema and the `drizzle.__drizzle_migrations` table if they are missing, **outside** the migration transaction. They remain even if the migrations later fail.
- It reads only the newest history entry, by `created_at`, and applies every migration whose timestamp is **newer**. Hashes are stored but never compared.
- It applies all pending migrations in **one transaction**: if a statement fails, no migration is applied and the history is unchanged.
- There are no down migrations.

On a database built only from `database.sql`, the history is empty: the migrator records the no-op `0000_baseline`, then applies `0001+`.

**Risks.** The status comes from the inspection of 2026-12-08 ([docs/audits/neon-inspection.md](../audits/neon-inspection.md)). "Not observed" holds for that date only: the inspection is repeated immediately before migrating.

| Id | Risk | Verification or mitigation | Status (2026-12-08) |
|---|---|---|---|
| R1 | Running `database.sql` again fails on the existing tables or, without `ON_ERROR_STOP`, duplicates the seed. | Never run it on a pre-initialized database (procedure step 4). | Open: a permanent rule. |
| R2 | The history is compared by timestamp only. An existing history with a newer entry makes the migrator skip ours **silently**; a different migration with the same timestamp goes unnoticed. | Inspection section 7: `SKIPPED`, `HASH DIFFERS`, entries not in this repository. | Not observed: no migration history. |
| R3 | Existing data violates `0001` or `0002` (NULLs, values outside the checks, duplicate `(instrumentid, date)`). The migration fails and rolls back. | Inspection section 9, counts per check. A violation is a data decision for the project owner, recorded before migrating. The seed of `database.sql` says nothing about the actual instance. | Not observed: 0 violations in 16 checks. |
| R4 | Schema drift: the instance differs from `database.sql` (types, nullability, extra objects, constraints or indexes with our names). | Inspection sections 3 to 6. | Not observed: no drift, no extra objects. |
| R5 | Privileges: the role may be unable to create the `drizzle` schema, alter tables it does not own, or use the sequences. | Inspection sections 2, 7 and 8. | Not observed: the privileges are enough. `CREATE SCHEMA` was not executed (read-only). |
| R6 | External resource, assumed exclusive but not confirmed (A7). There are no down migrations, and `0001` and `0002` change what the database accepts. | Backup and recovery before applying, including the migration history. Console access is pending (Q6). | Open: A7 unconfirmed, Q6 pending. |
| R7 | Neon operation: TLS, autosuspend and cold starts, connection limits, a server version other than the one used in development and tests. The provided connection string uses Neon's connection pooler, so whether migrations can run through it, or need a direct connection, is still open. The migrator runs some statements outside its transaction. | Inspection section 1 reports the version. The inspection works through the pooler, because it runs entirely in one transaction. The rest is checked in Phase 3 against Neon's documentation. | Open. Version: mitigated; development and tests use PostgreSQL 18.7, the same as Neon (N1 resolved). Connection: deferred to Phase 3 (N2). |

**Inspection script:** `scripts/db/inspect-existing-database.sql`.
- **Read-only:** one `READ ONLY` transaction that is rolled back, with statement and lock timeouts. The script stops if the session is not read-only. Sequences are read from `pg_sequences`; `nextval()` and `setval()` are never called.
- **Output:** only metadata, booleans and counts. No rows, no personal or financial values, and no role, host or database names.
- **Comparison:** structural and semantic, not the text of a dump. It compares types, nullability, constraint kinds, columns and references, check definitions normalized across versions, `NOT VALID` constraints, and index columns, uniqueness and validity. Each item is reported as baseline, migrated or pending.
- **Verdicts:** `OK`, `OK (baseline)`, `OK (migrated)` and `PENDING` are expected. Any other verdict needs a decision before migrating.
- **Verification (2026-12-08), on disposable containers only:**
  - baseline only (PostgreSQL 17): baseline nullability, `0001` and `0002` pending, no history;
  - migrated (PostgreSQL 17): everything `OK (migrated)` and `APPLIED`;
  - PostgreSQL 18 with injected drift, invalid data, a sequence behind `max(id)`, a foreign history entry and a restricted role: every problem reported;
  - no writes: a fingerprint of the data, sequences and catalog was identical before and after the runs.
- **Maintenance:** each new migration updates the expectations in the script (sections 3, 4, 5, 7 and 9).

**Procedure for Neon** (Phase 3, Hardening & Delivery; each step needs approval):
1. The connection string lives only in `.env.neon` at the project root, as `NEON_DATABASE_URL`. Git and the Docker build context ignore the file, and nothing loads it automatically: it is passed explicitly with `--env-file`. The connection string is never printed or committed, and never appears in commands, logs or documents.
2. Resolve Q6: console access, branches and restore points.
3. Run the inspection script **immediately before migrating**; earlier results, such as those of 2026-12-08, do not replace it. Resolve and record every verdict that is not expected.
4. Define a backup and recovery strategy, and check it works. It covers the schema, the data and the migration history, including the `drizzle` schema the migrator creates outside its transaction.
5. Run only the migrator, never `database.sql`.
6. Run the inspection again: every item must be `OK (migrated)` or `APPLIED`.
7. Verify the API against Neon before delivery. The application reads `DATABASE_URL`; how it receives the Neon connection string is decided then, without loading `.env.neon` automatically.
8. Document the final procedure in the README.

Until then, nothing connects to Neon and no migration runs on it.

### Resolution (Phase 3, 2026-12-10)

The procedure above was followed in step 3.3 of the [hardening plan](../specs/hardening/plan.md). The evidence is recorded once, in [neon-inspection.md](../audits/neon-inspection.md), "Phase 3: backup, rehearsals and migration".

**Procedure steps:**
- **Steps 1 and 7, connections:** `.env.neon` holds the pooled `NEON_DATABASE_URL`, used by the API, and a direct `MIGRATION_DATABASE_URL`, used by the migrator and the backup (N2).
- **Step 2:** Q6 resolved. There is no console access, so branches and restore points were not used.
- **Steps 3 and 6:** inspections immediately before and after migrating.
- **Step 4:** a `pg_dump` backup. Recovery was rehearsed on disposable local copies, never against Neon.
- **Step 5:** only the migrator ran, never `database.sql`, applying `0000` to `0005`.
- **Step 7:** the API was verified against Neon with Portfolio and Search, read-only, through the pooled connection. Order submission and cancellation were verified only on a restored local copy.
- **Step 8:** the README records the result and links to the evidence.

**Risks (2026-12-10):**
- **R1:** respected.
- **R2 to R4:** not observed immediately before migrating: no history, no data violation, no drift.
- **R5:** the privileges were sufficient, and the migration succeeded.
- **R6:** A7 confirmed by Cocos, with a backup and a rehearsed recovery.
- **R7:**
  - the server version matches;
  - the migrator used a direct connection, with `lock_timeout` set through `PGOPTIONS`;
  - one startup parameter of the API is ignored by Neon: N4, an accepted limitation.

## Consequences

- Every test run checks that the migrations apply cleanly on top of the baseline.
- Truncation after the baseline removes the seed from tests, so no test can depend on it.
- Database tests share one container and run serially at first. If they become slow, the alternative is one database per Vitest worker, cloned from a migrated template.
- Upgrading to Drizzle Kit 1.0 later changes the migration layout and needs its own ADR.
- The provided Neon database receives migrations only, after a read-only inspection and a backup. That work is deferred to Phase 3.
- Every new migration also updates the expectations of the inspection script.

## Sources

- [drizzle-kit pull](https://orm.drizzle.team/docs/drizzle-kit-pull)
- [drizzle-kit migrate](https://orm.drizzle.team/docs/drizzle-kit-migrate)
- [Updated migration process (discussion #2624)](https://github.com/drizzle-team/drizzle-orm/discussions/2624)
- [Upgrade to v1](https://orm.drizzle.team/docs/upgrade-v1)
- [Indexes and constraints](https://orm.drizzle.team/docs/indexes-constraints)
- [drizzle-kit versions on npm](https://www.npmjs.com/package/drizzle-kit?activeTab=versions)
- `drizzle-orm` 0.45.4, `pg-core/dialect.js`, method `migrate`: the migrator behavior described in "Pre-initialized databases".
