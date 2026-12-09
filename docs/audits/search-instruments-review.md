# Search Instruments technical review

- **Date:** 2026-12-09
- **Reviewed state:** `main` at `da193a3`, with a clean working tree. Search commits: `17d1057`, `989217e`, `70706e6`, `642d3f9`, `3d5f8a5`, `6455b17`, `da193a3`.
- **Status:** Report approved. No blocking findings. SR-01 and SR-02 resolved before the close of the feature.

This document is the single source of the review's findings. Other documents point here instead of repeating them. A finding's status is updated here when it is resolved.

## Scope and method

**In scope:** the search feature (`/engineering-review search-instruments`), checked against [spec.md](../specs/search-instruments/spec.md) and [plan.md](../specs/search-instruments/plan.md):
- the `InstrumentSearch` port, the `DrizzleInstrumentSearch` adapter, the `SearchInstruments` use case, the HTTP schema, presenter, controller and route, and the composition root;
- their unit, integration and functional tests;
- FR-2.1 to FR-2.4, AC-SR-01 to AC-SR-20, D14, D15, D39, D40, ADR 0006 and ADR 0008;
- the earlier findings that apply to the feature ([foundation-review.md](foundation-review.md), [portfolio-review.md](portfolio-review.md));
- regressions in the portfolio feature.

**Out of scope:** features not implemented yet (order submission and cancellation), the approved exclusions (authentication, pagination, accent-insensitive matching) and the Neon database.

**Method:** reading the real code, then checking suspected defects on a disposable copy of the repository, against a temporary PostgreSQL 18 container (Testcontainers):
- `npm run verify` on the copy of `da193a3`;
- two targeted mutations, each removing `COLLATE pg_c_utf8` from one column only.

Severity scale: Critical, High, Medium, Low, Informational.

## Findings

| Id | Title | Category | Severity | Resolution | Status |
|---|---|---|---|---|---|
| SR-01 | Collation independence is verified for `name` only, not for `ticker` | Testing | Low | During the feature, before its close: tests only | Resolved |
| SR-02 | `architecture.md` section 4 states that no repository is bound to the general client | Documentation | Informational | During the feature, at its close | Resolved |

### SR-01 — Collation independence verified for `name` only

- **Location:** `test/integration/persistence/instrument-search.test.ts`, the block "on a database whose default collation is C". It only creates instruments with non-ASCII names; their tickers (`CMP`, `ENR`, `CPN`, `EGN`) are ASCII.
- **Evidence (reproduced):** on the disposable copy, removing `COLLATE pg_c_utf8` from the `ticker` column only (`${instruments.ticker} ILIKE ${pattern}`) **survives**: every search integration and functional test passes. The same mutation on `name` is caught by AC-SR-08. The implementation-time mutation that removed the collation from both columns was caught through `name` only.
- **Affected:** D40 and AC-SR-08, which apply to the ticker and the name alike.
- **Impact:** a later change could drop the explicit collation from the ticker unnoticed. On a database whose default collation is `C`, a ticker with non-ASCII letters would then stop matching case-insensitively. Limited: tickers are usually ASCII codes (`VARCHAR(10)`), and the current code is correct, because both columns go through the same `contains()`.
- **Recommended correction:** tests only. In the block of the `C` database, add an instrument whose ticker has non-ASCII letters, and verify:
  - the match in both letter-case directions: a lowercase query finds an uppercase ticker, and an uppercase query finds a lowercase one;
  - that the match comes from the ticker only: the instrument's name does not contain the query;
  - accent sensitivity is not required by this finding; AC-SR-08 already covers it through `name`.
- **Regression check:** repeat the targeted mutation that removes `pg_c_utf8` from `ticker` only; it must be caught. The mutation on `name` must still be caught.
- **Decision:** Resolve during the feature, before its close.
- **Resolution:** Resolved with a test in the block of the `C` database, "AC-SR-08: matches a non-ASCII ticker in both letter-case directions, by the ticker alone (SR-01)":
  - the tickers `ÑANDÚ` and `ícaro` are found by `ñandú` and `ÍCARO`;
  - their ASCII names do not match either query, which a count under `pg_c_utf8` confirms, so the match comes from the ticker alone;
  - a control count shows that, on this database, `ILIKE` without `pg_c_utf8` misses both tickers.

  The targeted mutation that removes `pg_c_utf8` from `ticker` only is now caught by this test. The evidence that it survived during the review is kept under Verification.

### SR-02 — "No repository is bound to the general client"

- **Location:** `docs/architecture.md`, section 4, the paragraph on `ReadTransactionRunner`.
- **Evidence (inspection):** the sentence ends "no repository is bound to the general client (portfolio plan, T1)". `DrizzleInstrumentSearch` lives in `infrastructure/persistence/repositories/` and uses the general client by design (search plan, T2). The use-case table of the same section and CLAUDE.md describe it correctly; that sentence is absolute.
- **Impact:** a reader may conclude that every class in `repositories/` must be bound to a transaction, or that the search breaks the portfolio plan's T1.
- **Recommended correction:** scope the sentence to the portfolio: "no portfolio repository is bound to the general client (portfolio plan, T1)".
- **Verification:** review of the diff.
- **Decision:** Resolve at the close of the feature, with the status lines.
- **Resolution:** Resolved. The sentence now reads "no portfolio repository is bound to the general client (portfolio plan, T1)".

## Earlier findings that apply

Tracked in their own reports, not repeated here, and not closed by this review:
- **PF-02** (no `Cache-Control`, weak `ETag`; [portfolio-review.md](portfolio-review.md)): applies to `/instruments` too, with lower impact, because instruments are public market data. Stays Deferred to Phase 3.
- **PERS-02** (pool timeouts; [foundation-review.md](foundation-review.md)): when the pool is exhausted, a search waits without a limit, as the portfolio does. Stays Deferred.
- **VAL-01** (`z.object` drops unknown fields): decided for the search endpoint by this feature; open for the order endpoints.
- **SEC-01** (query data in logged errors): its fix covers the search. AC-SR-19 verifies it; during implementation, a mutation that logged every error message showed that the Drizzle error does carry the SQL and its parameters, and the test caught it.

## Reviewed without findings

- **Architecture:** dependencies point inward (enforced by lint and the architecture test); a dedicated port that leaves the portfolio's transaction-bound repositories unchanged; manual dependency injection in the composition root; no persistence logic in the use case; no speculative abstractions.
- **Persistence:** one statement in autocommit; `(column COLLATE pg_c_utf8) ILIKE` with a bound pattern; `ORDER BY id`; NULL columns never match; no request text concatenated into SQL.
- **Security:** SQL injection attempts tested at integration and functional level; `\`, `%` and `_` escaped; input bounded to 255 code points with no `Cc` character; static messages that never echo the input; the access log holds the route pattern only; error logs hold no message, SQL or parameter; no new dependency.
- **Business rules:** the cash instrument excluded with `isCashInstrument`, every occurrence; NULL and `moneda` types kept; order kept; no pagination (D15); D40 verified on a database whose default collation is `C`, with control assertions, except for the ticker (SR-01, since resolved).
- **Validation:** the order of the spec, stopping at the first failure; trimming after the `Cc` check; length in code points; the Express `simple` parser unchanged.
- **HTTP contract:** `200 { instruments }` with exactly four fields, NULLs kept; RFC 9457 errors for `400` and `500`; the parser cases of spec section 6 tested against the real parser.
- **Regressions:** the portfolio feature is unchanged outside the composition root, and its tests pass.

## Verification

- **`npm run verify`** on a disposable copy of `da193a3`: type check, lint, format check, 613 tests in 41 files (unit, integration, functional) and build: all pass.
- **Targeted mutations** on the same copy: `COLLATE pg_c_utf8` removed from `ticker` only: survived (SR-01); from `name` only: caught by AC-SR-08.
- **Mutation testing, run during implementation (not repeated in this review),** on disposable copies with a control run first: unit 1, 15 mutations, all caught; unit 2, 24 mutations, 22 caught, and 2 equivalent survivors (the redundant `abort: true` flags of the schema), accepted.
- The repository, the persistent volumes and the local database were left unchanged.
- **After the SR-01 and SR-02 corrections** (resolution evidence; the results above are kept as the review's evidence):
  - targeted mutations on a disposable copy of the corrected working tree, with a control run first (35 search integration and functional tests, all passing): `COLLATE pg_c_utf8` removed from `ticker` only: caught by the SR-01 test; from `name` only: caught by AC-SR-08; from both columns: caught by both tests;
  - `npm run verify` on the corrected working tree: type check, lint, format check, 614 tests in 41 files and build: all pass.

## Limitations

- **Neon:** not exercised (forbidden until Phase 3); `pg_c_utf8` on Neon is not verified (search plan, section 12).
- **Postman:** scheduled for the close of the feature; not reviewed.
- **Load and pool exhaustion:** not tested; see PERS-02.
- **By inspection only:** the `ETag` on `/instruments` (PF-02), and the requests that Node's HTTP server rejects before Express (accepted in spec section 3).
- **Accepted risks:** the limitations of D40 (simple case mapping, no Unicode normalization) and a sequential scan per request.
