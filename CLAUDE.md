# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Node.js REST API for the Cocos backend challenge: portfolio, asset search, order submission and cancellation.

The project is built with Spec-Driven Development. Your role is senior backend engineer and engineering assistant, not an autonomous code generator.

This file evolves with the project. Update it as each step is approved.

**Current status:**
- Phase 1: completed (steps 1.1 to 1.4).
- Phase 2: completed. Portfolio: implemented and verified (`docs/audits/portfolio-review.md`). Search Instruments: implemented and verified (`docs/audits/search-instruments-review.md`; SR-01 and SR-02 resolved, no deferred findings). Submit Order: implemented, verified and closed (`docs/specs/submit-order/implementation.md`; `docs/audits/submit-order-review.md`: SO-01 to SO-03 resolved, SO-04 deferred to Phase 3 within PF-02). Cancel Order: implemented, verified and closed (`docs/specs/cancel-order/plan.md`, section 12; `docs/audits/cancel-order-review.md`: no findings above Informational, CN-01 accepted and documented in the spec; VAL-01 resolved).
- Phase 3 — Hardening & Delivery: completed (`docs/specs/hardening/plan.md`): 3.1 Assessment & Planning; 3.2 Hardening (H1 `4df5c5d` and `62b3226`, H2 `b2e7c10`, H3); 3.2b the persistent local stack update (`2eb9c2a`); 3.3 Database & Neon: Neon migrated to `0005` on 2026-12-10 and verified (`docs/audits/neon-inspection.md`); 3.4 Final Verification: `/engineering-review full` and its corrections (`docs/audits/full-review.md`), then the clean clone of the candidate `6054b24` and two Postman runs of 96 tests each (`docs/audits/final-verification.md`); 3.5 Delivery: the final README, with V3-01 and V3-03 resolved, and `main` published on GitHub on 2026-12-10, in a public repository.
- The project is technically finished and published. The technically verified state is the candidate `6054b24`; every later commit changes documentation only.
- No implementation or verification task is pending. Any new work needs its own authorization.

Kept until a later decision: both backups (the persistent stack and Neon), their checksums, the `:pre-hardening` image tags and the persistent local stack.

In the persistent local stack, orders 12 to 17 and their identities come from an accidental Postman run. They are accepted and kept (OD-01, `docs/audits/final-verification.md`), so do not assume that database holds the seed only.

Connecting to Neon, migrating persistent data and the push each need their own authorization (plan, section 1).

## Documents

Consult each document only when it is relevant to the current task; do not load documentation you do not need. Do not duplicate their content.

| Document | Role | Rule |
|---|---|---|
| `docs/challenge.md` | Original challenge statement: the source of truth | **Never edit.** Flag inconsistencies in `docs/assumptions.md`. |
| `docs/requirements.md` | Requirements (FR, NFR), edge cases and acceptance criteria (`AC-*`) | Keep it in sync with approved decisions. |
| `docs/assumptions.md` | Decisions (`D#`), assumptions (`A#`), inconsistencies (`I#`, `DB#`) and open questions (`Q#`), each with a status | Only `Approved` entries may be used in specs or code. |
| `docs/domain/invariants.md` | Financial invariants (`INV-*`) and concurrency and failure scenarios (`CS-*`) | States guarantees only; mechanisms belong to the ADRs and the plans. |
| `docs/architecture.md` | Layers, source layout, flows and cross-cutting concerns; summarizes the ADRs | Keep it in sync with the ADRs. |
| `docs/specs/<feature>/spec.md` | Feature specification, including its Clarify outcomes | Created in the Specify step. |
| `docs/specs/<feature>/plan.md` | Technical plan, with the task breakdown inside it (no separate `tasks.md`) | Created in the Plan step. Deviations approved during Implement are added in their own section, never folded back into the decisions. |
| `docs/specs/<feature>/implementation.md` | Implementation record: verifications, findings, mutations, evidence and limitations | Only when Implement needs one (Submit Order). |
| `docs/audits/<review>.md` | Technical reviews: scope, findings with evidence and severity, resolution decisions, status and verification | Single source of each review's findings. Update a finding's status when it is resolved. |
| `docs/adr/NNNN-<title>.md` | Relevant architectural decisions and significant schema changes, with alternatives and trade-offs | Not required for every migration. |
| `database/database.sql` | Original schema and seed: the baseline | **Never modify, overwrite or delete.** |
| `database/migrations/` | Schema changes, managed with Drizzle Kit | Never edit an applied migration; add a new one. |
| `README.md` | Setup, usage and delivery notes | Initial version in step 1.4; completed in Phase 3. |

Business rules, formulas and their rationale live in `docs/assumptions.md`. In specs and plans, reference them by id (for example `D3`) instead of restating them.

## Workflow

**Phase 1, Foundation:**
- 1.1 Functional analysis: `docs/requirements.md`, `docs/assumptions.md`.
- 1.2 Financial invariants: `docs/domain/invariants.md`.
- 1.3 Architecture and database design: `docs/architecture.md`, `docs/adr/`.
- 1.4 Scaffolding:
  - project setup, `.gitattributes` normalizing line endings to LF, initial `README.md`;
  - the ADR 0003 verification checklist.

**Phase 2, iterate per feature:** Specify → Clarify → Plan → Implement → Verify → Commit.

**Postman collection:** a feature that adds or changes endpoints updates `postman/` before it closes: its own folder, with tests of status, response structure and Problem Details. Avoid hardcoded financial values that depend on database state. Run the collection against the local API before the closing commit and record how it was verified in the README.

**Phase 3, Hardening & Delivery** (`docs/specs/hardening/plan.md`): 3.1 Assessment & Planning → 3.2 Hardening: H1 → H2 → 3.2b persistent local stack update → H3 → 3.3 Database & Neon → 3.4 Final Verification, starting with `/engineering-review full` → 3.5 Delivery.

**Engineering review** (`.claude/skills/engineering-review/SKILL.md`, manual invocation only): run `/engineering-review <feature>` in the Verify step of each feature, and `/engineering-review full` in Phase 3. The review is read-only; once its report is approved, its findings are recorded in `docs/audits/`.

Gates (mandatory):
- No implementation before the feature's spec and plan are approved.
- No moving to the next step or phase, and no commit, without explicit approval.
- Resolve the open questions (`Q#`) that affect a feature in its Clarify step, before planning it.

## Agent rules

- Keep explicit requirements, assumptions and recommendations separate. Never invent business rules or treat a recommendation as decided. Record anything new as `Pending` in `docs/assumptions.md` and ask.
- For important decisions, present alternatives with trade-offs and a recommendation.
- Prioritize simplicity, correctness, security and maintainability. Avoid over-engineering and speculative abstractions.
- A new dependency outside the agreed stack requires justification and approval.
- **Do not assume values, identifiers or behaviors from the seed data in `database/database.sql`.** It is a basic baseline meant to be improved. Tests create their own data.
- Document each seed or schema inconsistency as a `DB#` entry and evaluate it individually. Do not assume every one needs a migration.
- Every implementation includes its tests. A change in behavior updates the affected docs in the same change.

## Architecture

Pragmatic hexagonal architecture, combining functional programming with selective object orientation.

| Layer | Form | Responsibility |
|---|---|---|
| Domain | Classes for entities with behavior and invariants; pure functions for business rules and calculations | Business logic. No framework or persistence imports. |
| Application | Use-case classes | Orchestrate the domain through ports. |
| Ports | TypeScript interfaces | Contracts the application depends on. |
| Infrastructure | Classes (repositories, output adapters) | Implement the ports with Drizzle/PostgreSQL. |
| Input adapters | Functions (routes, controllers, middlewares) | HTTP mapping and zod validation. Call the use cases. |

- **Source layout (ADR 0001):**
  - `src/domain`
  - `src/application` (`use-cases/`, `ports/`)
  - `src/infrastructure` (output adapters)
  - `src/http` (input adapters)
  - `src/composition-root.ts`
  - `test/{unit,integration,functional,support}`

  The details are in `docs/architecture.md`.
- Dependencies point inward: the domain and the application never depend on Express, Drizzle, `pg` or zod, and `http` never imports `infrastructure`. An ESLint import rule enforces it; `test/unit/architecture` proves the rule.
- Dependency injection is manual, wired in a single composition root. Do not add a DI container.
- Apply SOLID where it adds value; do not force patterns.
- **Financial writes** (order submission, cancellation) go only through `TransactionRunner.runForUser`. It locks the user first, and every read, validation and write shares that transaction (ADR 0005). `TransactionRunner` is an application port; its Drizzle implementation lives in infrastructure.
- **Transaction lifecycle:** every application transaction (order submission, order cancellation and portfolio reads) runs through `TransactionLifecycle` (`src/infrastructure/persistence/transaction-lifecycle.ts`), which issues `BEGIN`, `COMMIT` and `ROLLBACK` itself and decides whether a connection is reused or discarded. Never use Drizzle's `db.transaction()`. Within those transactions, `503` is answered only when no connection was obtained or, for financial writes, for `55P03`/`40P01` after a confirmed rollback; a commit-phase failure is always `500` (ADR 0005 §6, D45). This classification does not cover instrument search: it runs one statement outside any transaction on the general client, and still answers `500` when the pool is exhausted (an accepted limitation, hardening plan section 2).
- **Portfolio reads** run all their queries in one `REPEATABLE READ READ ONLY` transaction, through `ReadTransactionRunner.runReadOnly`. Its repositories exist only inside that transaction; none is bound to the general client (ADR 0005, portfolio plan T1).
- **Instrument search** is one statement on the general client, through the `InstrumentSearch` port, with the explicit collation `pg_c_utf8` (D40). The use case excludes the cash instrument with `isCashInstrument`.
- **Account state** is always derived from `orders` in the domain. No materialized balances, positions or reservations (ADR 0004).
- **Money:** never use `number` for money. Use the `domain/shared` types (`bigint` cents and exact fractions) and round only in presenters (ADR 0002).

## Stack

- Node.js 24 LTS, TypeScript in `strict` mode (ESM, `NodeNext`), Express 5, npm.
- `tsx` for development, `tsc` for type checking and the build, and Node running the compiled JavaScript in production.
- PostgreSQL 18 through `pg` and Drizzle ORM, the same major version as the provided Neon database. Migrations with Drizzle Kit, pinned to the latest stable 0.31.x; not the 1.0 release candidates (ADR 0003).
- zod for input validation. `pino` for logging (ADR 0008). Errors use RFC 9457 Problem Details.
- Tests:
  - Vitest as the test runner.
  - Supertest for functional API tests.
  - Testcontainers for tests that need PostgreSQL. The required functional test of order submission runs against a real database.
- ESLint and Prettier. Docker and Docker Compose for the local environment.
- Pin every dependency to an exact version, commit `package-lock.json`, and install with `npm ci` in Docker and continuous integration.
- Docker base images are pinned to exact tags (`node:24.23.0-alpine3.25`, `postgres:18.7-trixie`) in `Dockerfile`, `docker-compose.yml` and `test/support/postgres-global-setup.ts`. Change them together.

## Commands

```sh
npm ci                                   # install (exact versions from package-lock.json)
docker compose up --build                # db (baseline from database.sql) + migrate + api on :3000
npm run dev                              # API in watch mode; needs .env (copy .env.example) and a database
npm run verify                           # typecheck, lint, format:check, all tests, build
npm run test:unit                        # no Docker needed
npm run test:integration                 # Testcontainers (PostgreSQL 18); Docker needed
npm run test:functional                  # Supertest + Testcontainers; Docker needed
npx vitest run <file> -t "<test name>"   # a single test
npm run db:generate -- --name <name>     # new migration from schema.ts
npm run db:migrate                       # apply migrations to DATABASE_URL
```

Database tests start one PostgreSQL container per Vitest project (`test/support/postgres-global-setup.ts`) and run files serially.

## Conventions

- **Language:** code, documentation and commit messages in English.
- **Naming:**
  - `kebab-case` for files and directories.
  - `camelCase` for variables and functions.
  - `PascalCase` for classes, interfaces and types.
  - `UPPER_SNAKE_CASE` for global constants.
- **Commits:** Conventional Commits, made directly on `main`. Commits are small, atomic and descriptive, so that the history shows how the project was built. Commit only after approval.
- **Traceability:** reference the acceptance criteria ids (`AC-*`) in test names. Reference decision ids (`D#`, `A#`) in code only when it adds clarity.
- **Imports:** ESM; relative imports end in `.js` (`NodeNext`). Type-only imports use `import type` (`verbatimModuleSyntax`).
- **Configuration:** read environment variables only through `loadConfig` (`src/infrastructure/config/env.ts`), validated with zod. Config errors name the variable, never its value.
- **HTTP input:** validate with `parseRequest(schema, input)` (`src/http/validation.ts`); it produces a `400 validation-failed`.
- **Logging errors:** always under the `err` key with a static message: `logger.error({ err }, 'unexpected error')`. Error serialization keeps only an allowlist (ADR 0008).
- **Error messages:** `ApplicationError` messages are static: never interpolate request values, financial or personal data, or infrastructure messages. They reach clients (4xx `detail`) and the logs.
- **Errors:** use cases throw the `ApplicationError` subclasses (`src/application/errors`); the error middleware maps them to Problem Details (`422`, `404`, `409`, `503`). Every problem has a stable kebab-case `code`. Unknown errors become a generic `500` with no internal detail.
- **Tests:** `test/unit` (no database), `test/integration` (infrastructure against PostgreSQL), `test/functional` (HTTP with Supertest), `test/support` (shared helpers). Database tests never read the seed: they truncate the data tables (`truncateDataTables`) and create their own data.
- **Migrations:** change `src/infrastructure/persistence/schema.ts`, then `npm run db:generate -- --name <name>`. Review the SQL, and keep foreign key and constraint names explicit (ADR 0006).

## Database gotchas

- The base schema declares camelCase columns without quotes, so PostgreSQL stores them in lowercase (`instrumentid`, `previousclose`; see `DB6`). Map them explicitly.
- `marketdata` has a `date` column, not the `datetime` the statement mentions (`I1`).
- `NUMERIC(10, 2)` silently rounds excess decimals: validate values before persisting them (ADR 0006, D42).
- Never insert explicit ids in fixtures, or the `SERIAL` sequences drift. Truncate with `RESTART IDENTITY` (ADR 0006).
- Order history is read in the order `datetime ASC, id ASC` (`D35`).
- Never log bodies, financial data or personal data (ADR 0008).
- The provided Neon database is pre-initialized: never run `database.sql` on it, never use it in tests, and run the read-only inspection script before any migration (ADR 0003).
- **Neon is migrated to `0005`.** `.env.neon` holds two connections:
  - `NEON_DATABASE_URL`, pooled, for the API;
  - `MIGRATION_DATABASE_URL`, direct, for the migrator, `pg_dump` and administrative inspections.
- **Neon may ignore startup parameters without an error.** It ignores `idle_in_transaction_session_timeout` (N4), but applies `PGOPTIONS`. Read a setting back from the session before relying on it (`docs/audits/neon-inspection.md`).
- Outside Compose, the default `CMD` of the migrator image starts the API. Run the migrator with `node --enable-source-maps dist/migrate.js` explicitly (hardening plan, section 9, 3.2b).
