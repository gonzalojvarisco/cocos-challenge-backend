# Phase 3, Hardening & Delivery — Assessment and plan

- **Status:** Approved (2026-12-10). Steps 3.1 (Assessment & Planning), 3.2 (Hardening: H1, H2, H3), 3.2b (persistent local stack), 3.3 (Database & Neon), 3.4 (Final Verification) and 3.5 (Delivery) completed. Phase 3 is completed (2026-12-10).
- **Baseline:** commit `131c83b` (Phase 2 completed).
- **Scope:** the open items left by Phases 1 and 2, the Neon migration, the final verification and the delivery. Findings are referenced by id and not restated: each one stays recorded in its audit ([docs/audits/](../../audits/)), in [architecture.md](../../architecture.md), section 14, or in [ADR 0003](../../adr/0003-persistence-and-migrations.md).

No new feature, endpoint, dependency, migration or authentication. The functional, financial and transactional guarantees of Phase 2 do not change.

## 1. Steps and gates

| Step | Content | Section |
|---|---|---|
| 3.1 Assessment & Planning | This plan | 2 |
| 3.2 Hardening | Units H1 and H2 | 3 |
| 3.2b Persistent local stack | Controlled update, after H2 and before H3 | 4 |
| 3.2 Hardening | Unit H3, which closes the Hardening decisions | 3 |
| 3.3 Database & Neon | Migration of the provided database | 5 |
| 3.4 Final Verification | `/engineering-review full`, then the criteria and evidence | 6 |
| 3.5 Delivery | Checklist and push | 7 |

The order is H1 → H2 → 3.2b → H3 → 3.3 → 3.4 → 3.5.

Each step, each unit and each commit needs explicit approval. The following operations need their own authorization, independent of the approval of this plan and of each other:

- updating the persistent local stack (section 4);
- connecting to Neon, for any purpose;
- creating a Neon branch;
- migrating any persistent data (the local volume, a Neon branch, the original Neon database);
- the push to `origin`.

## 2. Assessment outcome

| Item | Origin | Decision | Where |
|---|---|---|---|
| E-01 Final README | README ("completed in Phase 3") | Resolve | H3 (limitations), 3.4 (verified results), 3.5 |
| E-02 Neon migration | ADR 0003, Q6, A7, N2 | Resolve | 3.3 |
| N3 API through the Neon pooler | This assessment (section 5.1) | Verify during 3.3 | 3.3 |
| E-03 Final verification | This assessment | Resolve | 3.4 |
| E-04 Status of every open item in the docs | This assessment | Resolve | H3, then 3.3 to 3.5 for their own steps |
| E-05 Push | This assessment | Resolve, only with explicit authorization | 3.5 |
| PF-02, SO-04 and the cancellation responses | portfolio-review, submit-order-review, cancel-order-review | Resolve: `Cache-Control: no-store` on every response, `ETag` disabled | H1 |
| ERR-02 | foundation-review | Resolve | H1 |
| OPS-02 | foundation-review | Resolve | H2 |
| Docker base images | architecture.md §14 | Resolve: exact version tags, not digests | H2 |
| ADR 0006 wording on index use | architecture.md §14 | Resolve (documentation only) | H3 |
| PF-01, `marketdata.close` part (D38) | portfolio-review | Accepted limitation. No migration `0006`. SO-02 is kept | H3 |
| Instrument search under pool exhaustion (`500`, not `503`) | ADR 0005 §5, architecture.md §14 | Accepted limitation | H3 |
| `statement_timeout` | architecture.md §14 | Accepted limitation | H3 |
| SEC-02 | foundation-review | Accepted limitation; no role scripts, no permission changes in PostgreSQL or Neon | H3 |
| OPS-03 | foundation-review | Accepted limitation | H3 |
| Type declarations in the production image | architecture.md §14 | Accepted limitation | H3 |
| Development dependency advisories | architecture.md §14 | Accepted limitation, re-evaluated in 3.4 | H3, 3.4 |
| OPS-04 | foundation-review | Discarded: BuildKit reuses the layers of the second build | H3 |
| Q-01 | foundation-review | Discarded: a refactoring with no functional value | H3 |
| CN-01 | cancel-order-review | Stays an accepted limitation; no action | — |
| `.claude/skills/engineering-review` | Repository | Kept in the repository | — |
| Version tag | This assessment | Not created for now | — |

The assessment found no real vulnerability in the delivered scope. Production dependencies had 0 advisories (`npm audit --omit=dev`, 2026-12-10), and no Neon host or credential appears in the Git history.

## 3. Hardening units (3.2)

H1 and H2 come first. The persistent local stack update (section 4) follows H2 and precedes H3, so that H3 closes the Hardening decisions once every Hardening change is in place.

### H1 — HTTP responses

**Content:**
- **PF-02, SO-04 and the cancellation responses:**
  - a middleware sets `Cache-Control: no-store` on every response;
  - it is registered in `createApp` before the JSON parser, so parser errors (`400`, `413`, `415`), `404` for unknown routes and `500` carry it as well;
  - `app.set('etag', false)` removes the weak `ETag`.
- **ERR-02:**
  - the access log in `request-context.ts` also covers a request whose connection closes before the response is finished;
  - it logs exactly one line per request, with the same allowlisted fields, and marks the aborted ones.

**Tests:**
- Functional tests of the headers on the four endpoints, on success and on error, including a parser error and an unknown route: `Cache-Control: no-store` is present and `ETag` is absent.
- A functional test of an aborted request:
  - it is held in flight with the existing synchronization helpers (`Gate`), with no sleeps;
  - it is aborted from the client;
  - exactly one log line is written, marked as aborted, with no request content.
- The existing tests stay green.

**Postman:**
- one representative header assertion per folder (Portfolio, Search, Submit Order, Cancel Order);
- in H1, the collection is only checked as valid JSON and formatted. The full manual Collection Runner run is reserved for 3.4.

**Documentation:**
- the PF-02, SO-04 and ERR-02 records in their audits, with the resolving commit;
- the README, only where it describes response headers or logging.

### H2 — Image and environment

**Content:**
- **OPS-02:** `--enable-source-maps` in the `CMD` of the `Dockerfile`, and in the `migrate` command of `docker-compose.yml`.
- **Base images, pinned to exact version tags in three places:**
  - `node:24.x.y-alpine` in both `Dockerfile` stages;
  - `postgres:18.x` in `docker-compose.yml`;
  - `postgres:18.x` in `test/support/postgres-global-setup.ts`.
- **Tag selection:**
  - the latest available patch release of each major version at the time of H2, confirmed to exist before it is used;
  - the PostgreSQL tag must not be older than the minor version of the persistent local volume, which is read in section 4, step 1.
- **Documentation:** the README sections that name the tags (running the scripts without Node, "Verified environment"), and architecture.md, sections 9 and 14.

**Verification:**
- `npm run verify` against the pinned PostgreSQL image;
- the image built in a disposable Compose project (`docker compose -p <disposable>`, alternative ports), removed afterwards with `down -v --rmi local`;
- a controlled error inside the built image shows stack frames in `src/`;
- the image still runs as the `node` user, with no development dependency other than the accepted type declarations.

### H3 — Closure of the Hardening decisions (documentation only)

**Content:**
- **ADR 0006:** the index use is stated as possible ("the queries are written so that PostgreSQL can use the index"), not as observed. With the seed volumes the planner may choose a sequential scan.
- **The accepted limitations of section 2,** each recorded once in its own source:
  - **SEC-02,** in [foundation-review.md](../../audits/foundation-review.md), as *Accepted limitation*, not *Resolved*. The record includes the minimum privileges recommended for a production deployment:
    - an application role with no ownership, and `CONNECT` and `USAGE` on the schema;
    - on `users`: `SELECT`, plus `UPDATE` on at least one column, which PostgreSQL requires for `SELECT … FOR UPDATE`;
    - on `instruments` and `marketdata`: `SELECT`;
    - on `orders`: `SELECT`, `INSERT` and column-level `UPDATE (status)`, with no `DELETE`;
    - on `orders_id_seq`: `USAGE`;
    - on `order_submissions`: `SELECT` and `INSERT`;
    - nothing on the `drizzle` schema and no DDL;
    - migrations under a separate owner role.

    It also records that the role provided for Neon owns the tables, which is not least privilege either, and that changing it is outside the challenge (ADR 0003).
  - **The `marketdata.close` part of PF-01,** in [portfolio-review.md](../../audits/portfolio-review.md):
    - the code already fails closed: `NaN` gives `500`, and zero or negative gives "no price";
    - a constraint on reference data written outside the API could reject future loads;
    - SO-02 is kept.

    D38 in assumptions.md and the note in ADR 0006 are aligned.
  - **Instrument search under pool exhaustion,** in ADR 0005 §5.
  - **`statement_timeout`, the type declarations and the development advisories,** in architecture.md §14.
  - **OPS-03 (accepted), and OPS-04 and Q-01 (discarded),** in foundation-review.md.
- **architecture.md:** section 14 gives each item its final status with a link to its record. Section 16 marks the Hardening items as closed. The Neon migration, the final verification and the delivery stay **pending**.
- **README:** a short "Known limitations" section, with one line per limitation and a link to its record. It does not restate them.
- **CLAUDE.md:** the status and the pending items, in a separate commit.

H3 never declares 3.3, 3.4 or 3.5 completed.

### Proposed commits (each needs approval)

| Unit | Commits |
|---|---|
| H1 | `fix(http): disable caching of API responses` (middleware, `ETag`, tests, Postman assertions); `fix(logging): log requests aborted by the client` |
| H2 | `build(docker): pin base images and enable source maps` |
| H3 | `docs(hardening): record hardening decisions and accepted limitations`; `docs: update CLAUDE.md for hardening` |

## 4. Persistent local stack update (3.2b, after H2 and before H3)

This is the `cocos-challenge-backend` project, with the `postgres-data` volume and the API on `:3000`. It was built before Submit Order and has migrations `0000` to `0002`. The update needs explicit authorization.

**Rules:**
- the volume and its data are preserved;
- `database.sql` never runs again: the volume is not empty, so the init scripts are skipped;
- no `down -v`, no `docker volume rm`, no prune;
- no pre-existing container or volume is removed.

**Procedure:**
1. **Read-only inspection:**
   - the server version (`SELECT version()`), which bounds the PostgreSQL tag chosen in H2;
   - row counts per table;
   - the Drizzle history;
   - the constraints and indexes.
2. **Backup, defined and checked before any migration:**
   - `pg_dump` of the database to a file outside the repository;
   - restored once into a disposable PostgreSQL container of the pinned tag, removed with `docker rm -fv`;
   - row counts and history compared with step 1.
   - The fate of the dump file after the step is decided before it is created.
3. **Compatibility of the pinned PostgreSQL image:**
   - same major version, and a minor version not older than the one in step 1, so the on-disk format is compatible;
   - the `db` container is recreated on the same volume, and its healthcheck and version are checked before anything else runs.
4. **Migration:** the rebuilt `migrate` service applies `0003` to `0005`, then the rebuilt `api` starts.
5. **Inspection after the migration:**
   - the history contains `0000` to `0005`;
   - the constraints and the `order_submissions` table exist;
   - the row counts of the existing tables are unchanged.
6. **API check on `:3000`:** status codes and response shapes only, with no individual financial data printed.

**Failure:**
- a failure of the migrator does not prove that nothing changed;
- the effective state is inspected first, as in step 5;
- the recovery action (fix forward, or restore from the dump) is then proposed and needs its own approval.

## 5. Database & Neon (3.3)

### 5.1 Pending confirmations

| Id | Question | Status |
|---|---|---|
| Q6 | Console access to the Neon project; whether branches and point-in-time restore are available | **Resolved (2026-12-10):** no console access, only the connection string. No branches, snapshots or point-in-time restore |
| A7 | That no other application uses the database | **Confirmed (2026-12-10)** by Cocos: the instance is assigned exclusively to the candidate |
| N2 | The migrator uses a direct connection, not the pooler | **Resolved (2026-12-10):** `MIGRATION_DATABASE_URL` in `.env.neon`, unversioned; verified, then used by the migrator |
| N3 | The API passes `idle_in_transaction_session_timeout` as a startup parameter (`database.ts`); the Neon pooler might reject it | **Verified (2026-12-10):** not rejected, but ignored, pooled and direct. Accepted limitation, recorded as **N4** in [neon-inspection.md](../../audits/neon-inspection.md), where N3 was already taken |
| Backup | Branch or point-in-time restore, or `pg_dump` | **Decided (2026-12-10):** `pg_dump`, custom format, through the direct connection; recovery rehearsed on disposable local copies |

### 5.2 Handling of credentials

- `.env.neon` is never read, printed or loaded automatically. It reaches a disposable container only through `--env-file`.
- Connection strings never appear in a command-line argument, a log or a terminal output:
  - commands name variables, never values;
  - a different variable is mapped inside the container (`sh -c '… DATABASE_URL="$MIGRATION_DATABASE_URL" …'`, with no tracing);
  - output is limited to status lines, counts and versions.
- **Inspected:** the API and the migrator log errors through an allowlist that never includes messages other than the static `ApplicationError` ones (ADR 0008). Connection errors therefore cannot reach the logs with a host or a password.
- No credential, personal data or individual financial data is written to the repository or the documentation.

### 5.3 Procedure

Each step needs approval.

1. **Preconditions:**
   - Q6 and A7 answered;
   - N2 variable available;
   - the backup strategy decided;
   - H1 and H2 committed. The migration uses the final image.
2. **Read-only inspection** of the original database, immediately before, with `scripts/db/inspect-existing-database.sql`. It already covers `0003` to `0005`.
3. **Recovery procedure, defined in writing and rehearsed before the original database is migrated.** Creating a branch is not by itself a verified restore.
   - **With branches:**
     - create a branch of the original database;
     - rehearse the documented restore mechanism once, on the branch or from a point in time;
     - check the counts and the history after the rehearsal.
   - **Without branches:**
     - `pg_dump` of the original database to a file outside the repository;
     - restore it once into a disposable PostgreSQL 18 container, and compare the counts and the history.
4. **Branch path (if available):**
   - run the migrator against the branch;
   - verify there the four endpoints, including the writes (order submission and cancellation), and N3;
   - every write stays in the branch.
5. **Migration of the original database:**
   - only the migrator, through the direct connection;
   - no test writes, ever.
6. **Inspection after the migration:**
   - history `0000` to `0005`, and the constraints and indexes;
   - row counts unchanged.

   On a failure, the effective state is inspected before any recovery is proposed (section 4, "Failure").
7. **Read-only API check against the original database:**
   - Portfolio and Search only;
   - status codes and response shapes, with no individual data printed;
   - N3, if the branch path was not available.
8. **Record** in [neon-inspection.md](../../audits/neon-inspection.md) and the README:
   - date, versions and results;
   - exactly which endpoints were verified, and whether on a branch or on the original database;
   - "the four endpoints against Neon" is never claimed when only Portfolio and Search ran on the original database.

**If N3 fails,** the options are presented for approval, and neither is applied without it:
- the direct connection for the API;
- moving the setting to a transaction-local `set_config`, as `lock_timeout` already is. This is a small code change with its own test.

## 6. Final Verification (3.4)

### 6.1 Engineering review

`/engineering-review full` runs first, invoked manually by the user, before the final verification of the delivery candidate. Its scope is proportionate and focused on:

- the changes introduced during Hardening;
- cross-cutting security and architectural consistency;
- the preservation of the financial and transactional guarantees;
- configuration, dependencies and reproducibility;
- consistency between the documentation and the implementation.

It reuses the evidence of the five existing audits (Foundation, Portfolio, Search Instruments, Submit Order, Cancel Order). It does not repeat the per-feature reviews or earlier mutation campaigns without a concrete justification.

Its report follows the skill: it is approved before its findings are recorded in `docs/audits/`, and any correction is proposed and approved separately before the final verification.

### 6.2 Criteria

- **Tests:** `npm run verify` green: typecheck, lint, format, every test and the build. At least the 1438 tests of the Phase 2 close, plus the H1 tests.
- **Dependencies:**
  - `npm audit --omit=dev` reports 0 vulnerabilities;
  - the development advisories are re-evaluated, and the decision is recorded.
- **Clean clone of the delivery candidate commit:**
  - the local repository is cloned, not GitHub, so that the unpublished commits are included, into a temporary directory;
  - the candidate hash is checked out;
  - `docker compose -p <disposable> up --build` runs on alternative ports;
  - the four endpoints answer;
  - the user runs the full Collection Runner, the only full manual run of Phase 3;
  - then `down -v --rmi local`.
- **Image:**
  - it runs as `node`;
  - source maps are enabled;
  - there are no development dependencies beyond the accepted type declarations.
- **Neon:** the result of 3.3, as recorded there.
- **Documentation:**
  - no item left as "Phase 3" without a status;
  - every audit finding has its final status;
  - links are valid.
- **Secrets:** no credential or Neon host in the tree or in the Git history, and `.env.neon` untracked.
- **README:** records only results actually verified, with their date.
## 7. Delivery (3.5)

- [x] README final: running with Compose, locally and without Node; tests; endpoints; Postman; decisions; known limitations; the Neon status; the verified environment.
- [x] Audits, architecture.md sections 14 and 16, and the ADRs with their final statuses.
- [x] CLAUDE.md with Phase 3 completed, in a separate commit, with its diff shown first. Updated to "delivery prepared" in the preparation, and to "completed" in the closing commit after the push.
- [x] `git status` clean, Conventional Commits, `git diff --check` clean. Checked with every commit of the delivery.
- [x] Neon migrated and documented, or documented as not migrated.
- [x] The push of `main` to `origin`, only with explicit authorization. No version tag.
- [x] The repository on GitHub accessible to the evaluators: public, readable without authentication. Communicating the delivery to Cocos is outside the repository.

## 8. Out of scope

- Authentication and authorization (D46).
- New endpoints, including a health endpoint (OPS-03), and new features.
- New dependencies, migrations or indexes.
- Role separation in PostgreSQL or Neon (SEC-02).
- Refactorings with no hardening value (Q-01).

## 9. Verification record

Filled in per unit and step, with its evidence.

### H1 — HTTP responses (2026-12-10)

**Implementation:**
- `src/http/middlewares/no-store.ts`: sets `Cache-Control: no-store`. It is registered in `createApp` after `requestContext` and before `express.json`.
- `src/http/app.ts`: `app.set('etag', false)`.
- `src/http/middlewares/request-context.ts`: one line per request, from `'finish'` or `'close'`, whichever comes first, behind a once-guard.
  - `request completed` carries the status and the error code, as before.
  - `request aborted` carries the request id, method, route pattern and duration, with no status and no error code.
  - Nothing reacts to the disconnection: no transaction or business logic is cancelled.
- `postman/Cocos Challenge.postman_collection.json`: the test `response is not cacheable (PF-02)`, added at the end of the existing script of one request per folder: "Get the portfolio of an existing user", "Search with matches", "MARKET BUY by quantity" and "Cancel a NEW order". It checks `Cache-Control: no-store` and that there is no `ETag`.
- **Documentation:**
  - ADR 0008, update on aborted requests;
  - architecture.md, sections 8 (caching) and 9 (logging);
  - PF-02 in portfolio-review.md, SO-04 in submit-order-review.md and ERR-02 in foundation-review.md, marked resolved by this unit.

**Tests added (21):**
- **`test/functional/http/response-caching.test.ts` (18):**
  - every kind of response, through a test-only router: `200` and `201` from a route; `400 validation-failed`; `400 malformed-json`, `413` and `415` from the JSON parser; `400 malformed-url` from the router; `404 route-not-found`; `422`, `404`, `409` and `503` from application errors; `500` thrown synchronously and asynchronously;
  - a request with an entity tag in `If-None-Match` gets the full `200`;
  - the four endpoints on the real composition root and PostgreSQL: the portfolio (`200`, `404`), search (`200`, `400`), order submission (`201`, `400`) and cancellation (`200`, `409`).
- **`test/functional/http/request-logging.test.ts` (3):**
  - **a request held at a `Gate` whose client destroys the socket:** exactly one `request aborted` line, with the route pattern and with no status or error code. The handler's later response writes nothing more;
  - **a request cut while its JSON body is read, before any route:** one `request aborted` line on `(unmatched)`, without the parser's `400`;
  - **a finished response:** one `request completed` line, although its `'close'` follows its `'finish'`.
  - The synchronization uses `Gate`, the response's own `'close'` and `waitForEntry`, with no sleeps. The logs never contain the email or the price used in the requests.

**Postman:**
- all 36 scripts of the collection compile, checked with `node:vm`;
- a structural comparison with the previous file shows that only the four `exec` arrays changed, each keeping its earlier lines as they were;
- `prettier --check` passes; JSON is not excluded.
- The collection was not run: the full manual run is reserved for 3.4. A run is now expected to report 96 tests: the 92 before H1 plus these 4. Not verified yet.

**Targeted mutations** were made on a disposable copy of the repository, with the two test files. The control run on that copy passed 27 of 27. A mutant counts as KILLED only on an assertion failure.

| Mutant | Verdict | Failed tests |
|---|---|---|
| M1 no `noStore` middleware | KILLED | 18 |
| M2 `noStore` after the JSON parser | KILLED | 3: the parser's `400`, `413` and `415` |
| M3 `ETag` left enabled | KILLED | 18 |
| M4 no `'close'` listener | KILLED | 2. The held-request test failed by an assertion. The body-cut test failed by the wait deadline of `waitForEntry`: that is not an independent detection by assertion |
| M5 no once-guard | KILLED | 1: the finished-response test logs twice |
| M6 status in the aborted line | KILLED | 2 |
| M7 `'close'` treated as finished | KILLED | 2. As in M4: the held-request test failed by an assertion; the body-cut test failed by the wait deadline, not an independent detection by assertion |

**Verification:**
- **Tests:** `npm run verify` passed with exit code 0: typecheck, lint, `format:check`, tests and build.
  - Before H1: 1438 tests in 72 files.
  - After H1: 1459 tests in 73 files.
- **Formatting:** Markdown files are excluded by `.prettierignore` (`*.md`), so Prettier verified nothing about the documentation; it was checked with `git diff --check` only.
- **Discarded first run:** an earlier `verify` run failed at `eslint`, because of a temporary probe file briefly placed in the working tree. It was removed, and the run above was made on the final state.
- **Disabling the `ETag` does not remove every `304`.** The behavior of `If-None-Match: *` is preserved: it still gets a `304` with no body for an existing resource, as RFC 9110, section 13.1.2, prescribes for `GET`. It carries `Cache-Control: no-store`, and nothing is cached. Requests conditional on an entity tag, and `If-Modified-Since`, get the full `200`.
- **Scope of `Cache-Control: no-store`:** every response handled by Express. It does not cover responses generated by Node's HTTP parser before Express runs. **Limitation:** requests that Node's HTTP parser refuses (for example, a malformed request line) get Node's own `400`, with no `Cache-Control` and no access line. They carry no content.
- **Commit:** recorded in H3, with the resolution hashes of PF-02, SO-04 and ERR-02.

### H2 — Image and environment (2026-12-10)

**Versions in use before H2:**
- Local `node:24-alpine`: Node.js 24.23.0 on Alpine 3.25.0, digest `c20202e3…`. The persistent API container runs the same versions.
- Local `postgres:18`: PostgreSQL 18.7 (`18.7-1.pgdg13+5`, Debian 13), digest `64c8b0d3…`.
- Persistent server, read-only `SELECT version()`: PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5), `server_version_num` 180007.

**Tags selected:** `node:24.23.0-alpine3.25` and `postgres:18.7-trixie`.
- Checked in the registry with `docker buildx imagetools inspect`: each resolves to exactly the digest already in use (`c20202e3…` and `64c8b0d3…`). Pinning them changes no image: no downgrade, no upgrade.
- The floating `node:24-alpine` already pointed to Node.js 24.24.0, published on 2026-12-09 and never verified here. Pinning prevents a fresh build from picking it up silently.
- The tags pin the Node.js patch version and the Alpine minor version, and the PostgreSQL minor version and the Debian release.
- Tags, not digests: a tag is not immutable, and an upstream rebuild of the same versions could change its content (accepted in section 2).
- The persistent volume runs on the same PostgreSQL image (`64c8b0d3…`), so the pinned tag is compatible with it. This was confirmed by its version, not by running it (3.2b).

**Implementation:**
- `Dockerfile`: both stages `FROM node:24.23.0-alpine3.25`; `CMD ["node", "--enable-source-maps", "dist/main.js"]`.
- `docker-compose.yml`: `db` uses `postgres:18.7-trixie`; the `migrate` command is `node --enable-source-maps dist/migrate.js`.
- `test/support/postgres-global-setup.ts`: `postgres:18.7-trixie`.
- `scripts/db/inspect-existing-database.sql`: the usage comment names the same PostgreSQL tag.
- **Documentation:**
  - the README: running the scripts without Node, the Testcontainers image, and the pinned tags in "Verified environment". The historical records of steps 1.4 and of the move to PostgreSQL 18 are unchanged;
  - architecture.md, section 11. Section 14 is closed in H3.
- `npm start` and `npm run db:migrate` are unchanged: OPS-02 concerns the images.

**Disposable stack** (`docker compose -p cocos-h2-check`, ports 3001 and 5433), built from scratch:
- **Build:** the build used `node:24.23.0-alpine3.25@sha256:c20202e3…`, and `up` exited with code 0.
- **Versions:** the API container runs Node.js v24.23.0 on Alpine 3.25.0; the `db` container runs PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).
- **User:**
  - the API's PID 1 runs as `node` (`uid=1000`): `node --enable-source-maps dist/main.js`;
  - the migrator runs as `node` with `node --enable-source-maps dist/migrate.js` and exited with code 0.
- **Migrations from scratch:** 6 rows in `drizzle.__drizzle_migrations`, whose `created_at` values equal the `when` of the journal entries `0000_baseline` to `0005_order_submissions`, and `order_submissions` exists.
- **Image contents:** 73 `.js` files with 73 `.js.map` files in `dist`, no `src` directory. Each map points to `../src/*.ts`.
- **API:** `200` for a search and for an existing portfolio, `404` for an unknown user, each with `Cache-Control: no-store` and no `ETag`. Only status lines and headers were printed.

**Source maps (OPS-02):**
- **The migrator with an invalid `DATABASE_URL`,** in a container with no network: the uncaught `ConfigError` points to `/app/src/infrastructure/config/env.ts:59:11` and `/app/src/migrate.ts:10:16`. The control run without the flag points to `/app/dist/infrastructure/config/env.js:39:15`. The message names the variable, never its value.
- **The API with the database stopped:** a search answers the generic `500`. The `unexpected error` log has 4 frames in `/app/src/…` (for example `search-instruments.ts:15:19` and `search-controller.ts:16:25`) and none in `/app/dist/`. Drizzle's own frames map to its sources under `node_modules`.
- **SEC-01 preserved:**
  - the error carries only `type`, `stack` and `cause`, with no `message`;
  - the API log contains no connection string, credential, host lookup, SQL or query string.

**Cleanup:**
- `down -v --rmi local` removed the stack's two images, its volume and its network.
- A before-and-after snapshot of containers, volumes, images and networks differs only by the tag `postgres:18.7-trixie`. That tag points to the existing image `64c8b0d3…` and adds no data. It is kept: Testcontainers uses it.
- The persistent stack (`cocos-challenge-backend-*`, still on `postgres:18`, same image), the volumes `cocos-challenge-backend_postgres-data`, `cocos-node-modules` and `3684d691…`, and the other containers were not touched.

**Verification:**
- `npm run verify` passed with exit code 0: typecheck, lint, `format:check`, tests and build. The Testcontainers database now uses the pinned tag.
  - Before H2: 1459 tests in 73 files.
  - After H2: 1459 tests in 73 files. H2 adds no tests.
- `docker-compose.yml` and the TypeScript file are checked by Prettier. The Dockerfile, the SQL script and the Markdown files are not, and were checked with `git diff --check` only.
- Postman and the earlier mutations were not run again.
- **Commit:** recorded in H3.

### 3.2b — Persistent local stack update (2026-12-10)

Section 4, run on the `cocos-challenge-backend` Compose project at `b2e7c10`, with the trial migration of step 6 made mandatory. No credential, personal path or individual financial value is recorded here.

**Inspection before the update (read-only):**
- **Resources:**
  - `db-1` on `postgres:18`, image `64c8b0d3…`, the same image ID as `postgres:18.7-trixie`, with the volume `cocos-challenge-backend_postgres-data`;
  - `api-1` and `migrate-1` on the images built on 2026-12-09 (`12cd7db3…`, `e3cb9f09…`);
  - the network `cocos-challenge-backend_default`.
- **Server:** PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5).
- **`scripts/db/inspect-existing-database.sql`,** in its read-only transaction:
  - migrations `0000` to `0002` APPLIED and `0003` to `0005` PENDING;
  - columns, constraints and indexes OK, or PENDING for `0003` to `0005`;
  - no interfering object, and the 4 sequences OK;
  - **preconditions of `0003` to `0005`:** the 19 data checks found 0 violations, `NaN` prices included;
  - row counts: users 4, instruments 66, orders 11, marketdata 126.
- **A read-only fingerprint, which prints no rows:**
  - per table: the count, the maximum id and an md5 of the ordered content;
  - the migration history, the sequence values, the insert, update and delete counters, and the other client sessions.

  The sequences equalled the maximum ids, no update or delete was recorded, and no other client was connected.

**Backup:**
- **How:** `pg_dump` 18.7 in custom format (`-Fc`), run inside the `db` container over its local socket, with no credential on any command line.
- **Where:** a dedicated folder outside the repository, whose access list grants only the user, `SYSTEM` and the administrators.
- **File:** 17,413 bytes, SHA-256 `fc28987d03f0c1526b6ceab7a0f86902d997df99028d64777b6267497b9e0ab5`, stored beside it; `sha256sum -c` reports OK.
- **Readable:** `pg_restore --list` reads its 45 table-of-contents entries.
- **No writes during the dump:** the fingerprint was identical before and after it.

**Restore rehearsal:**
- **Setup:** a disposable `postgres:18.7-trixie` container with no network, the backup mounted read-only.
- **Restore:** `pg_restore --exit-on-error --single-transaction` exited with code 0.
- **Comparison:** the full inspection output (all 10 sections) and the fingerprint (counts, maximum ids, content hashes, history and sequences) were identical to the source.
- **Cleanup:** the container and its anonymous volume were removed.

**Update, by checkpoint:**
1. **Preconditions:** HEAD `b2e7c10`, a clean tree, and the backup checksum OK.
2. **Previous images kept:** tagged `cocos-challenge-backend-api:pre-hardening` and `cocos-challenge-backend-migrate:pre-hardening`.
3. **PC1:** `docker compose stop api` exited with code 0, the container exited with code 0, and no client session was left.
4. **PC2:** the fingerprint was identical to the backup's. It was checked again, with the same result, immediately before `db` was recreated.
5. **PC3:** `docker compose build migrate api` exited with code 0. The new images, API `453247f9…` and migrator `71b3007f…`, are built on `node:24.23.0-alpine3.25@sha256:c20202e3…`.
6. **Trial migration on a copy of the data:**
   - the backup was restored into a disposable `postgres:18.7-trixie` on its own internal network, and the copy was identical to the persistent database;
   - the new migrator, run with `node --enable-source-maps dist/migrate.js`, ended with container exit code 0;
   - `0003` to `0005` were APPLIED, and every constraint and index was "OK (migrated)": `orders_price_check` is `price > 0 AND price <> 'NaN'`, and `orders_userid_id_key` and the `order_submissions` constraints are present;
   - the counts, maximum ids, content hashes and sequences of the four tables were unchanged, so no new identity was generated;
   - only the history changed, from 3 to 6 entries, and `order_submissions` was empty;
   - its containers, anonymous volume, network and one-time credentials were removed.
7. **PC4:** `docker compose up -d --no-deps --no-build db` recreated `db-1` on `postgres:18.7-trixie` (image `64c8b0d3…`), on the same volume.
   - It was healthy, on PostgreSQL 18.7.
   - Its log reports "Database directory appears to contain a database; Skipping initialization": the seed did not run again.
   - The full fingerprint, write counters included, was identical to the backup's.
8. **PC5:** `docker compose up --no-deps --no-build migrate`.
   - The container exit code, read with `docker inspect` rather than inferred from Compose, was 0. The container ran image `71b3007f…`, user `node`, and logged `migrations applied`.
   - The full inspection reported no PENDING, MISSING or REVIEW line, and was identical to the trial's.
   - Content and sequences were identical to the backup's; only the history changed, from 3 to 6 entries.
9. **PC6:** `docker compose up -d --no-deps --no-build api` was run only after PC5.
   - The API logged `server listening`. Its PID 1 is `node --enable-source-maps dist/main.js`, user `node`, Node.js v24.23.0 on Alpine 3.25.0, image `453247f9…`, published on `127.0.0.1:3000`.

**Final state of the database:**
- PostgreSQL 18.7 on `postgres:18.7-trixie`, the volume preserved, and migrations `0000` to `0005` applied.
- **Row counts:** users 4, instruments 66, orders 11, marketdata 126, order_submissions 0.
- The original content, the maximum ids and the sequences are unchanged.

**API (H1 behavior), with requests that write nothing:**
- a search and an existing portfolio answer `200`;
- an unknown user and an unknown route answer `404`;
- an order without `Idempotency-Key`, an invalid `orderId` and malformed JSON answer `400`;
- a request conditional on an entity tag answers `200`.

Every response carries `Cache-Control: no-store` and no `ETag`; only status lines and headers were printed. The 9 access lines hold route patterns only, and no error was logged. A fingerprint taken after these requests was identical to the one taken after the migration. No financial test write was made.

**Source maps:**
- **Checked here:** the flag in the running command, and 73 `.js` files with 73 `.js.map` files in the image.
- **Not reproduced here:** no controlled error was raised on the persistent API, because that would have meant stopping its database. The experimental reproduction is the one recorded in H2, on the same commit and the same build layers.

**Operational incident, with no data change:**
- **What happened:** the first trial run used `docker run` on the migrator image with no command. That image's default `CMD` starts the API, `node --enable-source-maps dist/main.js`; the migrator command is set by Compose (`command`) only. The container therefore started the API, logged `server listening`, and did not finish within the 180 s wait.
- **Inspection:** no client session on the trial database, and no migration applied.
- **Recovery:** the container was removed, the trial copy was confirmed unchanged (history at 3 entries), and the trial was repeated with the explicit command. The persistent database was not involved.

**Lesson for 3.3:** a migrator container run on its own, outside Compose, must be given the command `node --enable-source-maps dist/migrate.js` explicitly. Never assume that the image's default `CMD` runs the migrator.

**Docker resources after the update:**
- `db-1` runs on `postgres:18.7-trixie`, the same image as before;
- the `:latest` images of the API and the migrator are the new ones, and the previous ones are kept under `:pre-hardening`;
- volumes, networks and the other containers are unchanged;
- every disposable resource of the rehearsals was removed.

**Kept until the end of the project:** the backup, its checksum and the `:pre-hardening` tags.
- **Commit:** this record only. `npm run verify` and Postman were not run again: no code changed.

### H3 — Closure of the Hardening decisions (2026-12-10)

Documentation only: no code, test, configuration, dependency, migration or Postman change. Each decision is recorded once, in its own source; this record only lists where.

**Commits of Hardening:**

| Commit | Content |
|---|---|
| `4df5c5d` | H1: `Cache-Control: no-store` and no `ETag` (PF-02, SO-04, the cancellation responses) |
| `62b3226` | H1: the access log of aborted requests (ERR-02) |
| `b2e7c10` | H2: exact base image tags, and source maps for the API and the migrator (OPS-02) |
| `2eb9c2a` | 3.2b: the evidence of the persistent local stack update |

**Final classification:**

| Item | Final status | Recorded in |
|---|---|---|
| PF-02, with SO-04 and the cancellation responses | Resolved in `4df5c5d` | portfolio-review.md; submit-order-review.md; cancel-order-review.md (status) |
| ERR-02 | Resolved in `62b3226` | foundation-review.md; ADR 0008 |
| OPS-02 | Resolved in `b2e7c10` | foundation-review.md |
| Docker base images | Resolved in `b2e7c10` | architecture.md, section 14 |
| ADR 0006 wording on index use | Resolved (this unit) | ADR 0006, update of 2026-12-10 |
| SEC-02 | Accepted limitation, with the recommended minimum privileges, local and Neon | foundation-review.md, "SEC-02 — accepted limitation" |
| PF-01, `marketdata.close` part | Accepted limitation; SO-02 kept; no migration `0006` | portfolio-review.md; submit-order-review.md (SO-02); D38; ADR 0006 |
| Instrument search under pool exhaustion | Accepted limitation | ADR 0005, section 5; architecture.md, section 14 |
| `statement_timeout` | Accepted limitation | architecture.md, section 14 |
| OPS-03 | Accepted limitation | foundation-review.md |
| Type declarations in the production image | Accepted limitation | architecture.md, section 14 |
| CN-01 | Accepted limitation (unchanged) | cancel-order spec, section 4; cancel-order-review.md |
| Development dependency advisories | Accepted limitation, re-evaluated in 3.4 | architecture.md, section 14 |
| OPS-04 | Discarded: BuildKit reuses the layers | foundation-review.md |
| Q-01 | Discarded: no functional or hardening value | foundation-review.md |

**Documentation updated:**
- **The audits:** foundation, portfolio, submit order and cancel order, with their status lines.
- **ADR 0005,** section 5: a note on search.
- **ADR 0006:** the wording on index use, and an update section that attributes no `EXPLAIN` result.
- **D38** in assumptions.md: an update note; the decision is unchanged.
- **architecture.md:**
  - the status line;
  - section 14, each item with its final status;
  - section 16, with the hardening tasks closed, the persistent local stack, the Neon migration with its pending confirmations, and the final verification and delivery.
- **README:**
  - "Known limitations", one line each, with links;
  - the Compose note on an existing volume, verified in 3.2b.
- **CLAUDE.md,** in its own commit.

Historical decisions and records are kept; resolutions are added as notes or status updates.

**Checks:**
- `git diff --check`.
- Every relative link added or changed resolves to an existing file, and every `#` anchor resolves to an existing heading.
- No credential, personal path or individual financial value in the changed files.
- **Formatting:** Prettier excludes Markdown (`.prettierignore`), so it verified nothing in this unit.

**Still pending:**
- **3.3:** Q6, A7, N2, N3 and the Neon backup strategy.
- **3.4:**
  - `/engineering-review full`;
  - the final verification;
  - the manual Postman run: 96 tests expected per run, not yet verified;
  - the final re-evaluation of dependencies.
- **3.5:** the delivery and the push.

### 3.3 — Database & Neon (2026-12-10)

The Neon database was migrated to `0005` and verified. The evidence is recorded once, in [neon-inspection.md](../../audits/neon-inspection.md), "Phase 3: backup, rehearsals and migration". It covers the read-only inspection, the backup, the local rehearsals, the migration and the API check.

**Outcome:**
- **Preconditions:**
  - Q6 resolved with no console;
  - A7 confirmed by Cocos;
  - N2 verified and used;
  - N3 of section 5.1 recorded as N4, an accepted limitation.
- **Backup:** `pg_dump`, custom format, 14,497 bytes, with its SHA-256 beside it. Kept outside the repository until the end of the project.
- **Rehearsals,** on two disposable local copies:
  - the migration;
  - the four endpoints, 15 checks;
  - a failed migration with a confirmed rollback, and its re-run;
  - the DDL revert and its guard;
  - the restore from the backup.
- **Migration** (M0 to M4):
  - six migrations applied, with 38 constraints and 9 indexes identical to the rehearsal's;
  - original content, sequences, privileges and ownership unchanged;
  - `order_submissions` empty;
  - Portfolio and Search passed 10 checks through the pooled connection, with no write.
- **Not done against Neon:**
  - order submission and cancellation; they were verified only on the local copy;
  - any recovery procedure.

**Documentation updated:**
- [neon-inspection.md](../../audits/neon-inspection.md): the evidence, and findings N2 to N4;
- ADR 0003, resolution;
- ADR 0005, a note on N4;
- assumptions.md: Q6 and A7;
- foundation-review.md: the SEC-02 Neon privileges;
- architecture.md: the status line, and sections 6, 11 and 16;
- the README: the Neon section, the known limitations and the configuration;
- CLAUDE.md, in its own commit.

**Not run again:** `npm run verify` and Postman. No code changed.

**Still pending:**
- **3.4:**
  - `/engineering-review full`;
  - the final verification;
  - the manual Postman run: 96 tests expected per run, not yet verified;
  - the re-evaluation of dependencies, including an explicit `sslmode=verify-full` for the Neon connection strings.
- **3.5:** the delivery and the push.

### 3.4 — Final Verification (2026-12-10)

Step 3.4 ran in four parts, each approved before the next one:
- **V1:** `/engineering-review full`, with the re-evaluation of dependencies and TLS. Recorded in [full-review.md](../../audits/full-review.md) (`fd55d3c`).
- **V2:** the corrections FV-01, FV-02, FV-04 and FV-05 (`fe8f2c7`, `80e6cf8`, `6bf3169`, `6054b24`). FV-03 was accepted.
- **V3:** the clean clone of the candidate `6054b24`, the automated verification, Docker and the production artifact.
- **V4:** the manual Postman run.

The evidence of V3 and V4 is recorded once, in [final-verification.md](../../audits/final-verification.md).

**Outcome:**
- **V3:** every criterion of section 6.2 passed.
  - `npm run verify` passed on the clean clone, with 1459 tests in 73 files.
  - `npm audit --omit=dev` found 0 vulnerabilities.
  - The images were built with no application cache, and the six migrations were applied.
  - The production artifact was verified.
- **V4:** two runs of the Collection Runner, each with 31 requests and 96 tests passed, so 192 of 192. The effects on the disposable database are the expected ones, and the 12 financial decisions were verified independently.
- **Findings:**
  - V3-01 and V3-03, documentation only, are left for 3.5.
  - V3-02 is an accepted observation.
  - OD-01, a run against the persistent local stack, is an operational deviation, accepted with no remediation required.
- **Cleanup:** the disposable stack was removed. The persistent stack, the backups and the `:pre-hardening` images are kept.

**Not run again:** the H1, H2 and 3.3 experiments, and the mutation campaigns. No code changed.

**Still pending, 3.5:**
- the final README, including V3-01 and V3-03;
- the delivery and the push.

### 3.5 — Delivery preparation (2026-12-10)

Documentation only, on top of the verified candidate `6054b24`. No code, test, dependency, lockfile, migration, Dockerfile, Compose file or Postman file changed.

**Assessment items:**

| Item | Status |
|---|---|
| E-01 Final README | Resolved. The README is organized for the evaluator. It distinguishes the three endpoints the challenge requires from the cancellation extension (D12), and records the verified results of the candidate |
| E-02 Neon migration | Resolved in 3.3 |
| E-03 Final verification | Resolved in 3.4 ([final-verification.md](../../audits/final-verification.md)) |
| E-04 Status of every open item | Resolved: V3-01 and V3-03 resolved, V3-02 an accepted observation; the plan, architecture.md and CLAUDE.md updated |
| E-05 Push | Pending: needs its own authorization |

**Findings resolved:**
- **V3-01:** the README builds one image with an explicit name, `docker build -t cocos-challenge-backend:local .`, and uses it to run both the API and the migrator against Neon.
  - The image is the same one Compose builds: the same Dockerfile, its final stage, with no build arguments. Checked by inspection.
  - The migrator's explicit command, `PGOPTIONS`, the mapping of the connection variables inside the container, the localhost-only port, the TLS settings and the warning about writes to Neon are kept.
  - The commands as executed in 3.3 stay in [neon-inspection.md](../../audits/neon-inspection.md).
- **V3-03:** the README records the verified results of the candidate, with 96 Postman tests per run and 192 of 192.

**Not run again:** `npm run verify`, Postman, the image build and the audits, because every change is documentation only.

**Still pending, 3.5:**
- the push of `main` to `origin`, with its own authorization;
- the repository on GitHub, accessible to the evaluators;
- CLAUDE.md with Phase 3 completed, after the push.

### 3.5 — Delivery (2026-12-10)

E-05 is resolved: the project was published on GitHub on 2026-12-10.

- **Preconditions:**
  - `main` at `7a5718f`, with a clean working tree;
  - `origin` set to the project's GitHub repository;
  - the diff with the candidate `6054b24` was documentation only.
- **Fetch:** `origin/main` was still at `428168a`. `main` was 32 commits ahead and 0 behind, with no divergence, so the push was a fast-forward. The remote had no tags.
- **Push:** `git push origin main` went from `428168a` to `7a5718f` and exited with 0. It published 32 commits, with no force and no tag.
- **Remote verification:**
  - The remote `main` and `HEAD` are both at `7a5718f`, the same as the local `HEAD`. The branches are 0 ahead and 0 behind, and the working tree is clean.
  - The repository is public: its page, the raw README and an anonymous `git ls-remote` all answer without authentication.
  - The README served by GitHub is identical to the local one.
  - The remote has no tags.
- **Scope:** this step publishes the repository. Communicating the delivery to Cocos happens outside the repository and is not recorded here.
- **Closing commits:** this record and CLAUDE.md, documentation only, follow the push and are published with a second fast-forward push.

**Phase 3 is completed.** The technically verified state is the candidate `6054b24`. Every later commit changes documentation only. Both backups, their checksums, the `:pre-hardening` images and the persistent local stack are kept until a later decision.

## 10. Deviations approved during implementation

Step 3.3 (section 5.3), each approved before it was applied:
- **No branch path (step 4).** Q6: no console. Order submission and cancellation were verified on a restored and migrated local copy, not on a Neon branch.
- **Recovery (step 3).** The restore was rehearsed into disposable local copies only, as section 5.3 provides for the case without branches. Added to the plan:
  - a DDL revert (level 1), with a guard against new data;
  - a restore from the backup (level 2);
  - a failed migration with a confirmed rollback, and its re-run.
- **`lock_timeout` for the migrator (step 5).** `PGOPTIONS='-c lock_timeout=5s'` in the migrator's container, verified effective on the direct connection before the migration. No code or Neon setting changed.
- **N3 (section 5.1).** It was not rejected, as feared, but ignored. Accepted as limitation N4. The API keeps the pooled connection, and neither option of "If N3 fails" was applied.

Step 3.4 (section 6.2), approved with the results of V3 and V4:
- **Image build (clean clone).** `docker compose -p <disposable> build --no-cache`, then `up`, instead of `up --build`, so that no application layer came from the build cache.
- **Two Postman runs instead of one.** The user ran the Collection Runner twice against the disposable stack: 96 of 96 tests each, 192 of 192 in total. A third, unexported run reached the persistent local stack. It is recorded as OD-01, an accepted operational deviation with no remediation, and is not counted ([final-verification.md](../../audits/final-verification.md)).
