# ADR 0003 — Persistence and migrations

- **Status:** Accepted conceptually (2026-12-07). The procedure below is verified in practice in step 1.4.
- **Date:** 2026-12-07
- **Related:** NFR-8, DB6, CLAUDE.md (immutable files)

## Context

- **Stack:** PostgreSQL 17, accessed with `pg` and Drizzle ORM. Migrations with Drizzle Kit (agreed).
- **Baseline:** `database/database.sql` creates the tables and inserts seed data. It must never be modified.
- **Column names:** the baseline stores camelCase columns in lowercase (DB6).
- **Migration history:** Drizzle Kit needs a snapshot of the current schema to generate correct diffs, and applied migrations must never be edited.
- **Tests:** they create their own data and must not depend on the seed.
- **Requirement:** a brand-new empty database must be initialized reproducibly, without duplicating the baseline DDL.

## Options

| Option | Advantages | Costs |
|---|---|---|
| **A. Apply the baseline first, then Drizzle migrations on top.** The first Drizzle migration captures the baseline snapshot but executes nothing. | `database.sql` stays the single source of the baseline, with no duplicated DDL. Migrations are always tested on top of the real baseline. | The baseline bootstrap is a separate step from the migrations, and it must be documented and scripted. |
| B. Copy the baseline DDL into migration `0000` and move the seed into a seed script | One mechanism for the whole schema. | Duplicates the DDL of `database.sql`, and the seed must be extracted from a file that cannot be modified. |
| C. Handwritten SQL migrations without Drizzle Kit | Full control. | Contradicts the agreed stack, and loses diff generation and the schema snapshot. |

## Decision

Option A.

## Version and procedure verification

Research done on 2026-12-07, against the documentation only; it is still to be checked in practice.

**Versions:**
- The latest **stable** Drizzle Kit line is **0.31.x** (0.31.11 at the time of writing). The **1.0** line is still in release candidates (rc.6) and changes the migration layout: one folder per migration, and no `meta/_journal.json`.
- **Decision:** pin the latest stable 0.31.x of `drizzle-kit`, and the `drizzle-orm` version it pairs with, to an exact version. Do not use the 1.0 release candidates.

**Baseline shortcuts not relied on.** The current documentation describes `drizzle-kit pull --init`, which marks the pulled schema as already applied. A 2024 maintainer proposal describes `migrate --no-init`. Neither is confirmed for 0.31.x, and users reported `--no-init` as unrecognized. The procedure therefore uses only long-standing features: `generate` with its snapshots, and the migrator's history table.

**Procedure:**
1. **Schema:** write `src/infrastructure/persistence/schema.ts` mirroring the baseline. It may be bootstrapped with `drizzle-kit pull` against a database built from `database.sql`, then adjusted by hand, for example `instrumentId: integer('instrumentid')`.
2. **Baseline migration:** run `drizzle-kit generate` to produce `0000_baseline`. Its **snapshot** records the baseline schema. Before the migration is ever applied, replace its SQL body with a comment-only no-op that explains that `database.sql` creates the baseline. This is not an edit of an applied migration: it has never run.
3. **Schema changes:** every later change is a regular `generate` from `schema.ts`, diffed against that snapshot.
4. **Initializing any database, empty or not:** apply `database.sql`, then run the migrator. The migrator records `0000_baseline` as applied without running any DDL, then applies `0001+`.
   - **Local:** the PostgreSQL image runs `database.sql` from `/docker-entrypoint-initdb.d`, and the `migrate` service runs the migrator.
   - **Tests:** the Testcontainers setup does the same, then truncates the data tables.
   - **Production image:** migrations run with the programmatic migrator of `drizzle-orm`; `drizzle-kit` stays a development dependency.

**Checklist for step 1.4.** Each item passes, or this ADR is revised:
- [ ] The installed `drizzle-kit` is the latest stable 0.31.x, pinned exactly.
- [ ] `generate` produces `0000_baseline` with a snapshot that matches the baseline (tables, columns, types, foreign keys).
- [ ] The migrator applies the no-op `0000_baseline` on a database built from `database.sql`, and records it.
- [ ] After a schema change, `generate` emits only the diff, never a `CREATE TABLE` for a baseline table.
- [ ] `check()`, `unique()` and multi-column `index()` are emitted by `generate`. Unique constraints and indexes are documented for this line; `check()` support in 0.31.x is unconfirmed. If it is not supported, the constraints go into a custom migration (`generate --custom`) and this ADR records it.
- [ ] **From scratch:** initializing an empty PostgreSQL 17 database (baseline, then migrations) succeeds, both in Compose and in Testcontainers.
- [ ] **Repeated runs:** running the migrator again on an already migrated database is a no-op with no errors. Recreating from scratch a second time yields the same schema.
- [ ] **Development and test consistency:** Compose and Testcontainers use the same PostgreSQL major version (17), the same `database.sql` and the same migrations folder. Comparing the resulting schema (tables, columns, constraints, indexes) between both environments shows no differences.
- [ ] **Sequences:** after the baseline and after the migrations, the next value of every `SERIAL` sequence is greater than `max(id)` of its table (ADR 0006).

## Consequences

- Every test run checks that the migrations apply cleanly on top of the baseline.
- Truncation after the baseline removes the seed from tests, so no test can depend on it.
- Database tests share one container and run serially at first. If they become slow, the alternative is one database per Vitest worker, cloned from a migrated template.
- Upgrading to Drizzle Kit 1.0 later changes the migration layout and needs its own ADR.

## Sources

- [drizzle-kit pull](https://orm.drizzle.team/docs/drizzle-kit-pull)
- [drizzle-kit migrate](https://orm.drizzle.team/docs/drizzle-kit-migrate)
- [Updated migration process (discussion #2624)](https://github.com/drizzle-team/drizzle-orm/discussions/2624)
- [Upgrade to v1](https://orm.drizzle.team/docs/upgrade-v1)
- [Indexes and constraints](https://orm.drizzle.team/docs/indexes-constraints)
- [drizzle-kit versions on npm](https://www.npmjs.com/package/drizzle-kit?activeTab=versions)
