# Final engineering review (full)

- **Date:** 2026-12-10
- **Reviewed state:** `main` at `f988fb0`, with a clean working tree before and after the review. Production code last changed in `b2e7c10` (H2), whose `npm run verify` passed with 1459 tests in 73 files ([hardening plan](../specs/hardening/plan.md), section 9). Every later commit changes documentation only.
- **Status:** Report approved (2026-12-10). No blocking findings. No Critical, High or Medium findings, and no regression. FV-03 is an accepted limitation. Update of 2026-12-10 (V2): FV-01, FV-02, FV-04 and FV-05 resolved. FV-01, FV-04 and FV-05 change documentation and `.gitignore` only; FV-02 changes the unversioned `.env.neon` and its documentation, verified through both Neon connections, read-only. Update of 2026-12-10 (V3, V4): the final verification, including the Postman run, is completed and recorded in [final-verification.md](final-verification.md); the "Pending" section below reflects the state at the time of the review.

This document is the single source of the findings of the final review (`/engineering-review full`, step 3.4, V1 of the [hardening plan](../specs/hardening/plan.md)). Other documents point here instead of repeating them. A finding's status is updated here when it is resolved.

## Scope and method

**In scope:** the whole application, focused on residual risks, regressions and compliance with the [challenge](../challenge.md) (hardening plan, section 6.1):
- functional compliance with the challenge, [requirements.md](../requirements.md) and the approved decisions in [assumptions.md](../assumptions.md);
- financial correctness against [invariants.md](../domain/invariants.md);
- concurrency, atomicity and idempotency;
- error handling and uncertain transaction outcomes;
- security and exposure of sensitive data;
- architectural boundaries (ADR 0001);
- persistence and migrations;
- test coverage of the requirements;
- reproducibility;
- consistency between implementation and documentation;
- the changes made during Hardening (H1, H2, H3), the update of the persistent local stack (3.2b) and the Neon migration (3.3);
- the re-evaluation of dependencies and of TLS, and the security of the delivery.

**Out of scope:** the approved exclusions (authentication, market simulation, pagination, rate limiting); the per-feature reviews and their mutation campaigns, which are not repeated; the final `npm run verify`, the clean clone and the Postman run, which belong to V3.

**Reuse of earlier audits.** The 36 findings of the earlier audits were checked for their final status, not reviewed again:
- 32 in the five reviews: [foundation-review.md](foundation-review.md) (20), [portfolio-review.md](portfolio-review.md) (5), [search-instruments-review.md](search-instruments-review.md) (2), [submit-order-review.md](submit-order-review.md) (4) and [cancel-order-review.md](cancel-order-review.md) (1);
- 4 in [neon-inspection.md](neon-inspection.md) (N1 to N4).

Every one has a final status: resolved, accepted limitation or discarded. None is pending.

**Method:** read-only with respect to the project. The production code, configuration, migrations and tests were read and checked against the documents. Suspicions were reproduced only in isolated scripts outside the repository. No dependency was installed or updated, no database was connected to, and the persistent stack, the backups and the images were left unchanged.

Severity scale: Critical, High, Medium, Low, Informational.

## Findings

| Id | Title | Category | Severity | Decision (2026-12-10) | Status |
|---|---|---|---|---|---|
| FV-01 | The README does not document how to run the API against Neon | Documentation, delivery | Low | Approved for resolution: document the command | Resolved in V2 |
| FV-02 | The Neon connection strings use `sslmode=require`, which `pg` treats as `verify-full` | Configuration, TLS | Informational | Approved for resolution: explicit `sslmode=verify-full` on both Neon connections, keeping `channel_binding=require` | Resolved in V2 |
| FV-03 | An error after the response headers were sent bypasses the log serializer | Security, logging | Informational | Accepted limitation: no change to production code | Accepted |
| FV-04 | Current documents still refer to Phase 3 as pending | Documentation | Informational | Approved for resolution: update the current references, preserving historical records | Resolved in V2 |
| FV-05 | `.claude/settings.local.json` is not ignored by Git | Secret hygiene | Informational | Approved for resolution: add it to `.gitignore` | Resolved in V2 |

### FV-01 — How to run the API against Neon is not documented

- **Location:** `README.md`, "Neon database" (lines 268–286); `src/infrastructure/config/env.ts`, line 14.
- **Evidence (by inspection):** the API reads only `DATABASE_URL`, while `.env.neon` holds `NEON_DATABASE_URL` and `MIGRATION_DATABASE_URL`. The README names both connections and points to the migrator's command, but gives no command for the API. The API check against Neon (M4, [neon-inspection.md](neon-inspection.md)) mapped the variable inside the container; that mapping is not documented.
- **Impact:** whoever holds the connection strings cannot reproduce the check against Neon without guessing the mapping, and may pass a connection string as a command-line argument, against the project's handling of secrets.
- **Recommendation:** a command like the migrator's, resolving the variable inside the container, for example `docker run --rm -p 127.0.0.1:3000:3000 --env-file .env.neon cocos-challenge-backend-api:latest sh -c 'DATABASE_URL="$NEON_DATABASE_URL" exec node --enable-source-maps dist/main.js'`. Documentation only.
- **Resolution (V2):** the README, "Neon database", documents the command, with the variable resolved inside the container, and states that the local port must be free: another port is published if port 3000 is in use, for example by the Compose stack. Documentation only.

### FV-02 — `sslmode=require` on the Neon connections

- **Location:** both variables of `.env.neon` (unversioned; their values were not read). `node_modules/pg-connection-string/index.js` 2.14.1, lines 139–150 and 219–232.
- **Evidence (verified locally with synthetic URLs, no real host):**
  - `sslmode=require` and `sslmode=verify-full` produce the same TLS configuration (`ssl: {}`): the certificate and the host name are verified, with Node's default CA store;
  - only `require`, `prefer` and `verify-ca` emit a `SECURITY WARNING` through `process.emitWarning`: once per process, on stderr, outside pino;
  - the warning announces that `pg` 9 and `pg-connection-string` 3 will give `require` the libpq meaning, which does not verify the certificate;
  - `uselibpqcompat=true&sslmode=require` already produces `rejectUnauthorized: false`;
  - `channel_binding` is kept as an unknown key and ignored by `pg`, which uses channel binding only with the client option `enableChannelBinding` ([neon-inspection.md](neon-inspection.md), "TLS and connection parameters").
- **Impact today:** none on security. `pg` is pinned to 8.23.1, and the API and the migrator already verify the certificate: CP2 connected with that behavior to both endpoints. The residual effects are an unstructured stderr line and the change of meaning on a future major upgrade.
- **Recommendation:** an operational configuration change, not a code change:
  - `sslmode=verify-full` in both variables of `.env.neon`, keeping `channel_binding=require`, which libpq honors and `pg` ignores;
  - no `sslrootcert` in those URLs: `pg-connection-string` reads it as a file path, so `sslrootcert=system` would break the `pg` connection. libpq tools keep receiving a CA bundle separately, as in step 3.3;
  - a note in the README with the recommended form of the connection strings.

  Confirming the change against Neon needs a connection, which has its own authorization.
- **Resolution (V2):**
  - **Documentation:** the README, "Neon database"; [architecture.md](../architecture.md), section 11; and a note in [neon-inspection.md](neon-inspection.md).
  - **Configuration:** `.env.neon` was changed, with the user's authorization, by a local script that never printed its content. Its checks:
    - the file is ignored by Git;
    - there was exactly one `sslmode=require` in each of the two variables, and none elsewhere;
    - they were replaced with `sslmode=verify-full`, and the file was written in place;
    - reverting only those two parameters gives the original bytes back, so every other component, parameter, line ending and permission is unchanged.
  - **Check 1, without network** (a disposable container with no network, the API image, `pg` 8.23.1):
    - both variables carry `sslmode=verify-full` and `channel_binding=require`, and neither carries `sslrootcert`, `uselibpqcompat`, `sslcert` or `sslkey`;
    - they correspond: same scheme, user, password, endpoint apart from `-pooler`, port, database and parameters;
    - `pg`'s parser enables TLS without disabling `rejectUnauthorized`, and emits no `sslmode` warning;
    - a synthetic `sslmode=require` URL still emits it, which shows that the check detects it.
  - **Check 2, read-only, through each connection, pooled and direct,** with `pg` configured as in the API (the connection string only):
    - TLSv1.3 (`TLS_AES_256_GCM_SHA384`);
    - the certificate chain verified (`authorized`, no authorization error);
    - the SNI name and the certificate both match the connection host, and the certificate does not match an unrelated host name (negative control);
    - `SELECT 1` in a `READ ONLY` transaction, then `ROLLBACK`, on PostgreSQL 18.7;
    - no `sslmode` warning.

    Only verdicts were printed: no URL, host, credential or message.
  - **Channel binding** is still not used by `pg`: an accepted limitation, unchanged.

### FV-03 — Errors after the headers were sent bypass the log serializer

- **Location:** `src/http/middlewares/error-handler.ts`, lines 48–51; `node_modules/express/lib/application.js` 5.3.0, lines 615–618; `node_modules/finalhandler/index.js` 2.1.1, lines 112–124.
- **Evidence (reproduced experimentally):** when the response headers were already sent, the error handler calls `next(err)`. Express's final handler then schedules `logerror`, which writes the whole error with `console.error` unless the environment is `test`, and destroys the socket. An isolated script outside the repository, with the project's `errorHandler` and logger and `NODE_ENV=production`, sent the headers and then threw an error with a marker in its message:
  - the marker appeared on stderr;
  - pino wrote no line.
- **Reachability:** no path reaches this branch in the current implementation. The four handlers build the whole response body before `res.json`: presenters convert every value to a JSON number or a string, and any error of theirs is raised before the headers are sent. Nothing writes to the response before that.
- **Potential risk:** if a future handler streamed its response, or failed after starting it, the message of an error such as `DrizzleQueryError`, which contains the query parameters, would reach stderr, the class of SEC-01 ([foundation-review.md](foundation-review.md)).
- **Decision:** accepted limitation. Production code is not changed. If the branch ever becomes reachable, log through the logger with the allowlist serializer and destroy the response instead of calling `next(err)`, with its regression test.

### FV-04 — Current references to Phase 3 as pending

- **Location:**
  - `README.md`, line 5: "Phase 3 (Hardening & Delivery) is pending";
  - [requirements.md](../requirements.md), line 26: "Optional (deferred to Phase 3)" for the Postman collection, delivered in Phase 2;
  - [search-instruments/plan.md](../specs/search-instruments/plan.md), line 209: compatibility of `pg_c_utf8` with Neon "is verified in Phase 3"; it was verified in step 3.3 (M4).
- **Not affected:** the "Out of scope" lists of the feature plans, such as [submit-order/plan.md](../specs/submit-order/plan.md), section 15, are historical records; their final statuses are in [architecture.md](../architecture.md), section 14.
- **Affected:** the documentation criterion of the hardening plan, section 6.2: no item left as "Phase 3" without a status.
- **Resolution (V2):** the README status line is current; requirements.md states that the Postman collection was delivered in Phase 2; the search plan keeps its risk and adds a note on its verification in step 3.3. The historical records are unchanged. The final README remains part of E-01 (hardening plan, section 2).

### FV-05 — `.claude/settings.local.json` is not ignored

- **Location:** `.gitignore`.
- **Evidence:** `git check-ignore` does not cover `.claude/settings.local.json`. The file does not exist, and commits name their paths explicitly, so the likelihood is low.
- **Resolution (V2):** `.gitignore` ignores `.claude/settings.local.json`. `git check-ignore` matches it, and `.claude/skills/engineering-review/SKILL.md` stays tracked and not ignored.

## Regressions and accepted limitations

**Regressions:** none.
- **H1:** `Cache-Control: no-store` is set before the JSON parser, so parser errors carry it too; the `ETag` is disabled; one access log line is written per request, including aborted requests. Covered by `test/functional/http/response-caching.test.ts` and `test/functional/http/request-logging.test.ts`.
- **H2:** the base images are pinned to the same tags in `Dockerfile`, `docker-compose.yml` and `test/support/postgres-global-setup.ts`, and source maps are enabled in the API and the migrator.
- **3.2b and 3.3:** documentation and data operations only; no code changed.

**Accepted limitations, unchanged and without new evidence to reopen them:**
- no authentication (D46);
- instrument search answers `500` when the pool is exhausted;
- no `statement_timeout`;
- no `CHECK` on `marketdata.close` (PF-01);
- SEC-02, extended to Neon;
- OPS-03, no health endpoint;
- CN-01;
- type declarations in the production image;
- the 11 moderate development advisories (below);
- N4;
- channel binding not used by `pg`;
- order submission and cancellation not verified against Neon;
- recovery not executed against Neon.

## Compliance with the challenge

| Challenge | Requirements | Evidence | Status |
|---|---|---|---|
| Portfolio: total value, available pesos, and the assets with quantity, market value and total return | FR-1.1–FR-1.9 | AC-PF-01 to AC-PF-39: `portfolio-values`, `portfolio-contract`, and the unit tests of `value-portfolio` and `account-state` | Met |
| Search by ticker and/or name | FR-2.1–FR-2.4 | AC-SR-01 to AC-SR-20: `search-contract` and the integration tests of `instrument-search`; `pg_c_utf8` verified against Neon (M4) | Met |
| MARKET and LIMIT orders, by quantity or by amount, no fractional shares | FR-3.1–FR-3.3 | AC-OR-01 to AC-OR-03 and AC-OR-13 to AC-OR-39: `submit-order-values` and `submit-order-contract` | Met |
| MARKET `FILLED` at the latest `close`; LIMIT `NEW` | FR-3.6 | AC-OR-01, AC-OR-04 and AC-OR-10 | Met |
| `REJECTED` for insufficient cash or shares, and persisted | FR-3.4, FR-3.5, FR-3.7 | AC-OR-05 to AC-OR-09 and AC-NF-05 | Met |
| Only `NEW` orders can be cancelled (scope extension D12) | FR-4.1–FR-4.5 | AC-CN-01 to AC-CN-15: `cancel-order-contract` and `cancel-order-portfolio` | Met |
| Holdings and cash from `orders` and `size`; `CASH_IN` and `CASH_OUT` | A6, D3 | `deriveAccountState` and its unit tests | Met |
| Functional test of order submission | NFR-6 | Seven functional suites of order submission on PostgreSQL 18 (Testcontainers) | Met |
| Document assumptions and database changes | NFR-7, NFR-8 | [assumptions.md](../assumptions.md), eight ADRs, six migrations; `database/database.sql` unchanged | Met |
| Postman collection (optional) | — | 31 requests. 92 tests verified on 2026-12-10; 96 expected after H1, not yet run | Pending (V3) |

| Non-functional | Evidence | Status |
|---|---|---|
| NFR-1 atomicity and NFR-10 technical failures | CS-10 and CS-16; the integration and unit tests of `TransactionLifecycle` | Met |
| NFR-2 financial consistency | CS-01, CS-02, CS-03, CS-07, CS-11 and CS-12 | Met |
| NFR-3 idempotency | CS-06, CS-15 and CS-17; `order_submissions` with its composite primary and foreign keys (ADR 0007) | Met |
| NFR-4 exact arithmetic | `Money` in `bigint` cents, `Fraction`, HALF_UP only in presenters (ADR 0002); AC-PF-10 | Met |
| NFR-9 financial invariants | Below | Met |

### Invariants

[invariants.md](../domain/invariants.md) lists 34 invariants. INV-P2 is conditional and does not apply: no state is precomputed (ADR 0004). The other **33 apply**. Each has its mechanism in [architecture.md](../architecture.md), section 15, and is verified by the acceptance criteria and scenarios below.

| Invariants | Mechanism | Verified by |
|---|---|---|
| INV-O1–INV-O6 | Domain functions, the result checks before the commit, the zod schemas, the `orders` constraints (ADR 0006) and repositories with no delete | Unit tests of `order-evaluation`, `order-cancellation`, `submitted-order` and `cancelled-order`; AC-OR-11; AC-CN-03; the migration tests |
| INV-B1–INV-B6 | `evaluateOrder` and `deriveAccountState` inside the per-user transaction | AC-OR-05 to AC-OR-09, AC-NF-05, AC-PF-12; CS-01, CS-02, CS-03, CS-07 |
| INV-M1–INV-M4 | The execution price and the quantity, computed once under the lock | AC-OR-01 to AC-OR-04; CS-11, CS-12 |
| INV-P1, INV-P3–INV-P6 | `deriveAccountState`, `valuePortfolio`, `detectFinancialInconsistency`; one `REPEATABLE READ READ ONLY` snapshot | AC-PF-01 to AC-PF-39; CS-09; `submit-order-portfolio` and `cancel-order-portfolio` |
| INV-A1–INV-A3, INV-I5 | `TransactionRunner` with the user's row lock (ADR 0005) | CS-04, CS-05, CS-08, CS-10, CS-13, CS-16 |
| INV-I1–INV-I4 | `order_submissions` in the same transaction (ADR 0007) | CS-06, CS-14, CS-15, CS-17; `submit-order-idempotency` |
| INV-N1–INV-N4 | `Money`, `Fraction` and `roundHalfUp` (ADR 0002) | Unit tests of `money`, `fraction`, `rounding` and `json-number`; AC-PF-10 |

### Concurrency and failure scenarios

The 17 scenarios run end to end over HTTP on PostgreSQL 18. In the concurrency suites, the competing requests are observed waiting on the user's lock (`pg_stat_activity`, `pg_blocking_pids`) before it is released.

| Scenarios | Test |
|---|---|
| CS-01, CS-02, CS-03, CS-06, CS-07, CS-08, CS-09, CS-11, CS-12, CS-14, CS-15, CS-17 | `test/functional/orders/submit-order-concurrency.test.ts` (CS-15 also in `submit-order-idempotency.test.ts`) |
| CS-04, CS-05, CS-13 | `test/functional/orders/cancel-order-concurrency.test.ts` |
| CS-10 | `test/functional/orders/submit-order-failures.test.ts` |
| CS-16 | `test/functional/orders/cancel-order-failures.test.ts` |

### Acceptance criteria

All **119** acceptance criteria are referenced in the tests. AC-NF-06 ("every `CS-*` scenario passes") is covered by the 17 scenarios. No test is skipped or focused (`.skip`, `.only`, `.todo`).

| Group | Defined | Referenced in tests | Where they are defined |
|---|---|---|---|
| AC-PF | 39 | 39 | [requirements.md](../requirements.md) and the [portfolio spec](../specs/portfolio/spec.md) |
| AC-SR | 20 | 20 | requirements.md and the [search spec](../specs/search-instruments/spec.md) |
| AC-OR | 39 | 39 | requirements.md and the [submit-order spec](../specs/submit-order/spec.md) |
| AC-CN | 15 | 15 | requirements.md and the [cancel-order spec](../specs/cancel-order/spec.md) |
| AC-NF | 6 | 5, plus AC-NF-06 through the scenarios | requirements.md |

## Dependencies

| Check | Result |
|---|---|
| `npm audit --omit=dev` | **0 vulnerabilities** in production dependencies |
| `npm audit` | **11 moderate**, 0 high, 0 critical: the same chains and advisories recorded in [architecture.md](../architecture.md), section 14 |
| Fixes within the stable lines | **None.** `drizzle-kit` 0.31.11, the pinned version, is the latest stable and still depends on `@esbuild-kit/esm-loader`. `@testcontainers/postgresql` 12.2.2, the pinned version, is the latest, and `testcontainers` 12.2.2 requires `archiver ^7.0.1`. `npm audit` proposes only major downgrades: `drizzle-kit` 0.18.1 and `@testcontainers/postgresql` 10.10.4 |
| `pg`, `pg-connection-string` | 8.23.1 and 2.14.1, the latest releases |
| `npm outdated` | Development only: TypeScript 7.0.2, `@types/node` 26 and `eslint-config-prettier` 10.2.0. No security relevance; not updated before the delivery |
| Lockfile | Version 3, exact pins, no mismatch with `package.json`; `npm ls` succeeds |

**Decision (2026-12-10):** the 11 moderate development advisories stay an accepted limitation. None reaches the production image, and there is no compatible upstream fix. No dependency was updated, and `npm audit fix` was not run.

## TLS

| Option | With `pg` 8.23.1 | With `pg` 9 | Kind of change |
|---|---|---|---|
| `sslmode=require` (current) | Certificate and host name verified; warning on stderr | Encrypts without verifying | — |
| `sslmode=verify-full` | The same as today, with no warning | Unchanged | Operational configuration (`.env.neon`), plus a README note |
| `uselibpqcompat=true&sslmode=require` | Does not verify the certificate | — | Rejected |

Decision: FV-02. Channel binding in `pg` (`enableChannelBinding`) would need a code change and stays out of scope.

## Security of the delivery

- **Secrets in the tree and in the history:** the tracked tree and every blob of the 103 commits were scanned for 11 categories:
  - Neon hosts and passwords;
  - non-local `postgres://` URLs;
  - private keys;
  - AWS, GitHub and Anthropic tokens;
  - JWTs;
  - personal email addresses;
  - personal Windows paths;
  - assignments of passwords, secrets, keys or tokens.

  **No match.** The only mentions of Neon's pooler are descriptive text in [neon-inspection.md](neon-inspection.md). Only locations were printed, never values.
- **Sensitive file names:** the only one ever added is `.env.example`, with local development defaults.
- **`.env.neon`:** present only in the local working tree. It is ignored by `.gitignore` (`.env.*`) and by `.dockerignore`, and no script, test or configuration loads it.
- **Postman:** the versioned environment holds only a local URL and identifiers.
- **Backups and images:** both backups are outside the repository, and their checksums verify. The `:pre-hardening` images are present.
- **`.claude/settings.local.json`:** not ignored (FV-05).

## Verification

**Executed:**
- `npm audit`, `npm audit --omit=dev`, `npm outdated`, `npm view` of the affected chains, `npm ls`, and the comparison of `package-lock.json` with the exact pins;
- the secret scan of the tree and the history, and `git check-ignore` of the sensitive paths;
- the parsing of `sslmode` by `pg-connection-string`, with synthetic URLs;
- the reproduction of FV-03 in an isolated script outside the repository;
- the checksums of both backups, read-only;
- the reading of the domain, application, persistence, HTTP, configuration, Docker and migrations;
- the mapping of the acceptance criteria and scenarios to the tests.

**Not executed, and why:**
- `npm run verify`: reserved for V3; no code changed since its last passing run;
- the clean clone of the delivery candidate and the Postman run: V3;
- any connection to Neon during V1: not authorized. In V2, only the two read-only connections of FV-02 were made, with their own authorization;
- mutation campaigns: not repeated (hardening plan, section 6.1).

Behaviors described here without a reproduction were verified by inspection only.

## Pending

- **V2:** FV-01, FV-02, FV-04 and FV-05 resolved.
- **V3, the final verification:**
  - `npm run verify`;
  - the clean clone of the delivery candidate;
  - the Postman Collection Runner, 96 tests expected per run.
- **3.5:** the delivery and the push.

**Recommendation:** proceed to the final verification (V3).
