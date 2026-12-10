# Final verification of the delivery candidate

- **Date:** 2026-12-10
- **Candidate:** `6054b24f4269eec63ca4caabe2a30b0bfd581512` on `main`.
- **Status:** V3 and V4 approved (2026-12-10). Every criterion passed. V3-02 is an accepted observation. OD-01 is an operational deviation, accepted with no remediation required. Update of 2026-12-10 (step 3.5): V3-01 and V3-03 resolved in the README, documentation only.

This document is the single source of the evidence of the final verification: step 3.4 of the [hardening plan](../specs/hardening/plan.md), section 6.2. V3 covers the clean clone, the automated verification, Docker and the production artifact. V4 covers the manual Postman run. The engineering review that preceded them (V1, and its corrections in V2) is recorded in [full-review.md](full-review.md). Other documents point here instead of repeating this evidence.

## V3 — Clean clone and automated verification

**Preconditions:**
- the working tree was clean at the candidate;
- both backups passed `sha256sum -c`;
- the `:pre-hardening` images were present;
- the Docker resources were inventoried before any change.

**Clean clone:**
- **Source:** the local repository, so that the unpublished commits are included; not GitHub.
- **Location:** a temporary directory outside the working tree.
- **Commands:** `git clone --no-hardlinks`, then `git checkout --detach` of the candidate.
- **Files:** the 224 files on disk were exactly the 224 tracked files, with LF line endings. There was no `node_modules`, `dist`, `.env`, backup or credential; the only `.env*` file was the versioned `.env.example`.

**Environment:** Node.js 24.23.0, npm 11.21.3, Docker Engine 29.7.2, Docker Compose 5.4.0.

| Command | Exit code | Result |
|---|---|---|
| `npm ci` | 0 | 431 packages installed |
| `npm run verify` | 0 | Typecheck, lint, format check, tests and build passed. **1459 tests passed in 73 files**, none failed or skipped |
| `npm audit --omit=dev` | 0 | **0 vulnerabilities**, in 96 production dependencies |

- **Format check:** Prettier excludes Markdown (`.prettierignore`), so the documentation is outside it.
- **`package-lock.json`:** unchanged, with the same SHA-256.
- **Clone after the run:** only the ignored `dist/` and `node_modules/` were added.
- **Testcontainers:** left no container, volume or network.
- **Development advisories:** the 11 moderate advisories are re-evaluated in [full-review.md](full-review.md), "Dependencies".

## V3 — Docker and database

**Images:**
- **Build:** `docker compose -p <disposable> build --no-cache`, exit 0.
- **Base images:** the pinned tags resolved to `node:24.23.0-alpine3.25@sha256:c20202e3…` and `postgres:18.7-trixie` (`sha256:64c8b0d3…`).
- **Cache:** only BuildKit's Dockerfile frontend and the `WORKDIR` step were reported as cached. No `COPY`, `npm ci` or build step came from the cache.

**Startup:**
- **Isolation:** a disposable Compose project on alternative ports, through `API_PORT` and `DB_PORT`, with its own volume and network.
- **Database:** initialized from `database/database.sql` on the empty volume.
- **Migrator:** exit 0, with the log line `migrations applied`. It finished before the API started.

**Database after the migrations:**
- **Inspection script** ([scripts/db/inspect-existing-database.sql](../../scripts/db/inspect-existing-database.sql)): every verdict OK, OK (migrated) or APPLIED.
  - Migrations `0000` to `0005` were applied.
  - No other object was found.
  - The 19 data checks found 0 violations.
- **Schema:** 38 constraints and 9 indexes. Their md5 equal the ones recorded for Neon ([neon-inspection.md](neon-inspection.md)). No constraint was left unvalidated, and no index was invalid.
- **Data:** users 4, instruments 66, orders 11, marketdata 126, with each sequence at its maximum id. **`order_submissions` was empty.**

## V3 — Production artifact

| Check | Result |
|---|---|
| Versions | Node.js 24.23.0, npm 11.21.3, Alpine 3.25.0, PostgreSQL 18.7 (`18.7-1.pgdg13+5`) |
| User | `node` (uid 1000) in the API and migrator containers. `/app` is owned by root, and `node` cannot write to it |
| Commands | API: `node --enable-source-maps dist/main.js`, as process 1. Migrator: `node --enable-source-maps dist/migrate.js`, set by Compose |
| Source maps | 73, one per compiled file, with no embedded sources |
| Contents of `/app` | `package.json`, `package-lock.json`, `.npmrc`, `dist`, `database/migrations` and `node_modules` only. No sources, tests, documentation, `.env` files, backups or `.git` |
| Dependencies | No development dependency. Only the accepted type declarations (`@types/node`, `@types/pg`, `undici-types`) |
| Ports | `127.0.0.1` only |
| Provenance | The 146 compiled files and the migration files in the image are identical to the clean clone's |

- **HTTP:** Portfolio and Search were checked directly, read-only.
  - **Portfolio:** `200` with the response contract, `404 user-not-found` and `400 validation-failed`.
  - **Search:** `200` with and without matches, and `400 validation-failed`. The results are ordered by `id`, exclude the cash instrument, and each one contains the text searched for.
  - **Headers:** every response had `Cache-Control: no-store`, no `ETag` and no `X-Powered-By`. Errors are `application/problem+json`.
- **Logging:** pino JSON, one line per request, with the route pattern and the `errorCode`. There are no identifiers, query strings, bodies or credentials, and no warning or error line.
- **Not repeated:** the evidence of H1, H2 and 3.3 is reused, and those experiments were not run again.

## V3 — Findings

| Id | Severity | Finding | Decision | Status |
|---|---|---|---|---|
| V3-01 | Low | **README, the commands that run the API and the migrator against Neon.** They use `cocos-challenge-backend-api:latest` and `cocos-challenge-backend-migrate:latest` (the migrator's full command is in [neon-inspection.md](neon-inspection.md), "Procedure as executed"). Compose sets no `image:` for these services, so the name comes from the Compose project, which is the clone's directory name: a clone in another directory builds other names, and the commands fail. Confirmed by inspection (`docker compose config`), not run, because running it connects to Neon. | Document a build with an explicit image name, independent of the directory. Dockerfile and Compose unchanged. The evidence record stays as executed | Resolved (3.5): the README builds `cocos-challenge-backend:local` with `docker build`, the same final stage with no build arguments, and uses it in both commands |
| V3-02 | Informational | npm 11.21.3 warns that the install scripts of 5 development packages (`esbuild` in three versions, `protobufjs`, `ssh2`) are not covered by `allowScripts`. Every exit code was 0, and the tools that depend on them work | No change to `allowScripts` or the dependencies | Accepted observation |
| V3-03 | Informational | The README records the last Postman run as 92 tests; the collection now has 96 | Update the README with the effective results of V4 | Resolved (3.5): the README records the verified results of the candidate, including 96 tests per run and 192 of 192 |

## V4 — Postman

**Collection:** `postman/Cocos Challenge.postman_collection.json` at the candidate, checked by its structure:
- **Requests:** 31.
- **Tests per run:** 96, if every request gets its expected status.
  - 62 assertions of the requests themselves;
  - 19 of the collection-level Problem Details test, one per response with status 400 or above;
  - 15 of the Submit Order folder, three per `201`.
- **Per folder:** Portfolio 13, Search 14, Submit Order 41, Cancel Order 28.
- **Note:** no request-level test is nested in a condition or a loop.

**Runs:** two, both manual, by the user, with the Collection Runner. Both used the same collection and environment, pointed at the disposable stack.

| Run (UTC, from the export) | Requests | Tests | Iterations | Result |
|---|---|---|---|---|
| 22:41:59.681 | 31 | 96 passed, 0 failed | 1 | finished |
| 22:44:29.331 | 31 | 96 passed, 0 failed | 1 | finished |

**Total: 192 of 192 tests passed.** A third run, against another stack, is not counted (OD-01).

**Limitation of the exports:**
- They hold aggregate results only, and their `results` array is empty.
- They do not show the individual assertions or the effective URL.

**Server-side corroboration:**
- **Request lines:** the disposable API logged exactly 31 lines for each run, at 22:41:59.98–22:42:03.40 and 22:44:29.66–22:44:33.47 UTC.
- **Status codes:** each run returned `200`×4, `201`×8, `400`×8, `404`×5, `409`×3, `415`×1 and `422`×2, with the expected `errorCode` on each request.
- **Log contents:** no idempotency key appears in the log.

## V4 — Effects on the disposable database

Checked read-only, in one `REPEATABLE READ READ ONLY` transaction, and compared with the state recorded before the runs.

| Order ids, run 1 / run 2 | Request (user 1, instrument 47) | Status |
|---|---|---|
| 12 / 18 | `MARKET` BUY 1 | `FILLED` |
| 13 / 19 | `MARKET` SELL 1 | `FILLED` |
| 14 / 20 | `LIMIT` BUY 1 at 1.00 | `NEW` |
| 15 / 21 | `LIMIT` SELL by amount 10.50 at 2.00: 5 shares | `NEW` |
| 16 / 22 | `LIMIT` BUY 1 at 0.01 | `CANCELLED` |
| 17 / 23 | `MARKET` BUY 1 | `FILLED` |

- **Orders:** 23, with `orders_id_seq` at 23. The 11 original orders are identical: their content md5 equals the one recorded before the runs.
- **Prices:** every new `MARKET` order is priced at the instrument's latest close. Each run's orders carry its timestamps.
- **Idempotency identities:** 12, one per new order, with 12 distinct UUID keys. None is attached to an original order.
  - Each identity belongs to the same user as its order, and its status equals the order's.
  - The exceptions are orders 16 and 22: they are `CANCELLED`, and their identities still record `NEW`.
  - Only orders 15 and 21 record an amount.
- **Write counters:** `orders` has exactly 2 updates (the two cancellations) and 0 deletes. Every other table shows only its original inserts.
- **Users 2 to 4:** no order and no identity.
- **Unchanged:**
  - users, instruments and marketdata, by their content md5;
  - the schema, by the same 38 constraints and 9 indexes with their md5;
  - the migration history: 6 rows, never written.
- **Financial integrity:**
  - **Method:** each of the 12 decisions was derived again, independently, in SQL. The derivation applies the rules of `deriveAccountState` and `evaluateOrder` to the user's history before that order, in the order `datetime, id` (D35).
  - **Result:** all 12 match the stored status. Every accepted order was covered, so there was no overspending or overselling. The final available cash and the available shares of instrument 47 are not negative.

## OD-01 — Postman run against the persistent local stack

- **Classification:** Operational deviation. Accepted, no remediation required.
- **What happened:** a third, unexported run reached the persistent local API on port 3000.
  - **Time:** 22:39:49.165–22:39:52.575 UTC, before the two exported runs.
  - **Logs:** 31 request lines, with the same sequence and status distribution as a run of the collection.
- **Effect on the persistent database:**
  - six new orders (ids 12 to 17, user 1, the same pattern as above, with order 16 `CANCELLED`) and six idempotency identities;
  - `orders_id_seq` at 17.
- **What was preserved:**
  - The 11 original orders are identical, by their content md5.
  - Users, instruments, marketdata, the schema and the migration history did not change.
  - The containers and images of the stack did not change.
  - Before this run, according to the write counters, the persistent database held only the original orders and no identity.
- **Probable cause:** an environment whose `baseUrl` pointed at port 3000 was selected. This was not confirmed: the server side cannot tell which environment or collection copy was used.
- **Not an implementation defect:** the API behaved as specified. The collection writes to whatever API its environment selects, as the README warns.
- **Decision:** keep the data. No corrective DML, restore or any other change was made to the persistent database.
- **Counting:** this run is not counted among the 192 tests passed.

## Criteria of the hardening plan, section 6.2

| Criterion | Result |
|---|---|
| Tests | `npm run verify` passed on the clean clone: 1459 tests in 73 files, at least the 1438 of the Phase 2 close plus the H1 tests |
| Dependencies | `npm audit --omit=dev`: 0 vulnerabilities. Development advisories re-evaluated ([full-review.md](full-review.md)) |
| Clean clone | Verified. The images were built with `--no-cache` before `up`. Two runs instead of one (hardening plan, section 10) |
| Image | Runs as `node`, with source maps enabled, and only the accepted type declarations |
| Neon | As recorded in step 3.3 ([neon-inspection.md](neon-inspection.md)), and TLS in FV-02 ([full-review.md](full-review.md)). Not connected to during V3 and V4 |
| Documentation | Every finding of the earlier audits has its final status ([full-review.md](full-review.md)). The final README is step 3.5 (V3-01, V3-03) |
| Secrets | The clean clone's history, 108 commits, has no Neon host. Its only connection strings with credentials are the local Compose ones and two test fixtures. `.env.neon` is ignored and untracked |
| README | Records only verified results. Its update with V3 and V4 is step 3.5 |

## Cleanup and kept resources

- **Removed:** the disposable Compose project, with `down -v --rmi local`: its 3 containers, its volume, its network and its 2 application images.
- **Unchanged,** compared with a snapshot taken after OD-01:
  - every other container, volume, network and image;
  - the persistent stack's data, schema and per-table write counters.
- **BuildKit cache:** not pruned. No global cleanup command was used.
- **Kept until the end of the project:** both backups, with their checksums verified again, and the `:pre-hardening` images.
- **Clean clone:** kept until this record is approved.

## Not executed, and why

- **README "Run locally":** needs port 5432, which the persistent stack uses.
- **README "Run the scripts without Node on the host":** would write to an existing shared volume. `npm run verify` ran on the host instead.
- **README Neon commands:** no connection to Neon was authorized.
- **Mutation campaigns:** not repeated (hardening plan, section 6.1).
