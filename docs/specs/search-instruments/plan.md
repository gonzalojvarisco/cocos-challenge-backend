# Search Instruments — Technical plan

- **Status:** Completed (2026-12-09). Approved (2026-12-08), including T1–T9 and the precisions on validation, persistence and testing. Implemented in units 1 and 2 (`3d5f8a5`, `6455b17`); Verify completed ([search-instruments-review.md](../../audits/search-instruments-review.md)), with SR-01 and SR-02 resolved (`d4d04bc`); Postman `Search` folder run against the local API (README, "Postman collection").
- **Baseline:** commit `989217e`; [spec.md](spec.md) (Approved).
- **Scope:** how the approved specification is built. Rules are referenced by id (`D#`, `Q#`, `AC-SR-*`) and not restated.

## 1. Summary

`GET /instruments?query={text}` validates the query, then calls the `SearchInstruments` use case. The use case asks a dedicated port for the instruments whose ticker or name contains the text, and removes the cash instrument with the domain's `isCashInstrument`. The Drizzle adapter runs one parameterized query on the general database client, with the predefined collation `pg_c_utf8` (D40) and an escaped pattern. A presenter maps the result to the response.

No new dependency, migration, index or schema change. No explicit transaction.

## 2. Technical decisions

| Id | Decision | Alternatives rejected |
|---|---|---|
| T1 | A dedicated port, `InstrumentSearch`, with one method, `search(text)`. | Extending `InstrumentRepository`: its implementations are bound to a `TransactionBinding` and exist only inside the portfolio read transaction (portfolio plan, T1). Either the search would open a transaction for one query, or the class would have two lifecycles. |
| T2 | `DrizzleInstrumentSearch` uses the general client (`database.db`) in autocommit: one statement, no explicit transaction. | `ReadTransactionRunner`: `BEGIN` and `COMMIT` with no benefit, because a single statement already reads one consistent snapshot. |
| T3 | Matching is `(column COLLATE pg_c_utf8) ILIKE pattern` on `ticker` and on `name`, joined with `OR`. The collation is explicit and applied to the column. | The database's default collation: its result depends on the platform (spec, section 7). `lower()` with `LIKE`: equivalent and less direct. `casefold()`: full case folding, beyond the simple case mapping of D40. |
| T4 | `escapeLikePattern` in the adapter replaces `\` with `\\` first, then `%` with `\%` and `_` with `\_`. The pattern is `%` + escaped text + `%`, bound as a query parameter. PostgreSQL's default escape character, the backslash, is used, with no `ESCAPE` clause. | An explicit `ESCAPE '\'`: redundant, and its literal depends on `standard_conforming_strings`. Escaping in the use case: a SQL detail in the application layer. |
| T5 | The use case excludes the cash instrument with `isCashInstrument` (D39), keeping the order of the results. | `type IS DISTINCT FROM 'MONEDA'` in SQL: it duplicates the domain definition in SQL, and the easy form, `type <> 'MONEDA'`, also drops NULL types. Filtering in the application may read the rows of type `MONEDA` that match the text; the schema does not make that instrument unique, so their number is not bounded by the schema. |
| T6 | `ORDER BY id ASC` in SQL (Q17). | None. |
| T7 | A zod schema on `req.query`, through `parseRequest`. `z.object` ignores unknown parameters (VAL-01, decided for this endpoint). Messages are static. The Express `simple` parser is kept. | `z.strictObject`: contradicts rule 10 of the spec. Manual validation: no advantage. |
| T8 | A presenter with an explicit field mapping: `id`, `ticker`, `name`, `type`. Ids are `INT`, so the JSON number check of ADR 0002 is not needed. | Reusing `integerToJsonNumber`: adds nothing for an `INT`. |
| T9 | No new error types and no new logging. A database failure reaches the existing error handler as a generic `500`. The access log records the route pattern `/instruments` only. The serializer allowlist (SEC-01) keeps the parameters of a `DrizzleQueryError`, including the search text, out of the logs; a test proves it. | None. |

## 3. Architecture and flow

```
GET /instruments?query=…
 └─ searchInstrumentsHandler (http)
     ├─ parseRequest(searchQuerySchema, req.query)       section 6
     ├─ SearchInstruments.execute(text) (application)
     │    ├─ InstrumentSearch.search(text)  ← DrizzleInstrumentSearch (infrastructure), one query
     │    └─ remove isCashInstrument(...)    (domain, D39)
     └─ presentInstruments(...) → 200 { instruments: [...] }
 errors → existing error handler: 400 validation-failed, 500 internal-error
```

Dependencies point inward: `http` depends on the application, never on `infrastructure`. The adapter is wired only in `composition-root.ts`.

## 4. Components and files

**New**

| File | Responsibility |
|---|---|
| `src/application/ports/instrument-search.ts` | The `InstrumentSearch` port |
| `src/application/use-cases/search-instruments.ts` | `SearchInstruments`: the search, then the exclusion of the cash instrument |
| `src/infrastructure/persistence/repositories/drizzle-instrument-search.ts` | `DrizzleInstrumentSearch` and `escapeLikePattern` |
| `src/http/schemas/search-schemas.ts` | `searchQuerySchema` |
| `src/http/presenters/search-presenter.ts` | `presentInstruments` |
| `src/http/controllers/search-controller.ts` | `searchInstrumentsHandler` |
| `src/http/routes/search-routes.ts` | `searchRouter`: `GET /instruments` |

**Changed:** `src/composition-root.ts` (wiring), and the documents of section 11.

**Public API**

```ts
// application/ports/instrument-search.ts
export interface InstrumentSearch {
  /** Instruments whose ticker or name contains `text` (D14, D40), by id ascending. The cash instrument is not excluded here. */
  search(text: string): Promise<readonly Instrument[]>;
}

// application/use-cases/search-instruments.ts
export class SearchInstruments {
  constructor(search: InstrumentSearch);
  /** `text` is validated and trimmed. Excludes the cash instrument (D15, D39). */
  execute(text: string): Promise<readonly Instrument[]>;
}

// infrastructure/persistence/repositories/drizzle-instrument-search.ts
export function escapeLikePattern(text: string): string;
export class DrizzleInstrumentSearch implements InstrumentSearch {
  constructor(db: Database); // the Drizzle client type of database.ts
}

// http
export const searchQuerySchema; // { query: string }, trimmed
export function presentInstruments(instruments: readonly Instrument[]): InstrumentsResponse;
export function searchInstrumentsHandler(searchInstruments: SearchInstruments): RequestHandler;
export function searchRouter(searchInstruments: SearchInstruments): Router;
```

## 5. Query and persistence

```sql
SELECT id, ticker, name, type
FROM instruments
WHERE (ticker COLLATE pg_c_utf8) ILIKE $1
   OR (name COLLATE pg_c_utf8) ILIKE $2      -- both: '%' || escaped text || '%'
ORDER BY id ASC
```

- Built with the Drizzle query builder and `sql` fragments that reference the columns of `schema.ts`. No request text is concatenated into SQL.
- A NULL column makes its `ILIKE` NULL, and the `OR` treats it as no match (AC-SR-09). One `SELECT` returns each row once, even when both columns match (AC-SR-06).
- A sequential scan, as ADR 0006 expects for this table; no index.
- `pg_c_utf8` requires a `UTF8` database. The Neon database is `UTF8` ([neon-inspection.md](../../audits/neon-inspection.md)).

## 6. Validation, errors and logging

`searchQuerySchema` applies the order of the spec, section 4. Each step runs only when the previous ones pass, so a request gets the error of the first rule it breaks and no other:

1. `query` is a string: missing, or an array from a repeated parameter, is refused.
2. No character of the Unicode category `Cc` (`/\p{Cc}/u`), checked before trimming.
3. `String.prototype.trim()`.
4. Not empty.
5. At most 255 code points (`[...text].length`, not UTF-16 units).

Every failure is a `400 validation-failed` whose `errors` name `query`, with a static message per rule that never contains the input.

Invalid percent-encoding is never an error by itself: the parser turns it into text (spec, section 6). That text is then validated like any other, so it can yield a `400` when it breaks a rule, but never a `500`.

No application error, no `404`. Unexpected failures, including an unavailable database, become a generic `500` in the existing error handler. Logging follows ADR 0008 with the existing components (T9).

## 7. Testing

All tests create their own data and never read the seed. They reuse `startApplication`, `createInstrument`, `initializeDatabase`, `truncateDataTables` and `memoryLogger`.

**Files**

| Level | File | Covers |
|---|---|---|
| Unit | `test/unit/infrastructure/persistence/like-pattern.test.ts` | `escapeLikePattern`: each special character, the order of the replacements, plain text unchanged |
| Unit | `test/unit/http/schemas/search-schemas.test.ts` | The validation order and every rule; one error per request |
| Unit | `test/unit/http/presenters/search-presenter.test.ts` | Exact fields; `null` kept |
| Unit | `test/unit/application/search-instruments.test.ts` | Exclusion of the cash instrument (several `MONEDA` rows, `moneda`, NULL type); order kept |
| Integration | `test/integration/persistence/instrument-search.test.ts` | The query against PostgreSQL 18, including a database whose default collation is `C` |
| Functional | `test/functional/search/search-contract.test.ts` | The HTTP contract, the real Express parser, Problem Details |
| Functional | `test/functional/search/search-logging.test.ts` | Logs on the real logger |

**Collation independence (AC-SR-08).** The integration test creates a temporary database in the Testcontainers server with `TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER libc LOCALE 'C'`, initializes it with `initializeDatabase`, and runs `DrizzleInstrumentSearch` on it:
- the search must match `Compañía` with `COMPAÑÍA` and `Energía` with `ENERGÍA`, and must not match `Compania` with `Compañía` or `Energia` with `Energía`;
- **control assertions** in the same database: an `ILIKE` without the explicit collation does **not** match `Compañía` with `COMPAÑÍA`. If the environment stops reproducing the difference, the test fails instead of passing silently;
- the database's connections are closed and the database is dropped in `finally` blocks and in `afterAll`, even when a test or the setup fails.

**SQL injection.** `' OR 1=1 --`, `%' OR '1'='1` and `'; DROP TABLE instruments; --` are searched as text: no extra rows, and the table is intact.

**Order.** The tests create instruments so that `id` order differs from the order of tickers and names, and the integration test also moves an earlier row to the end of the table with an `UPDATE`. The physical order is not relied on: mutation testing must show that removing `ORDER BY` makes a test fail (below).

**Traceability**

| AC | Unit | Integration | Functional |
|---|---|---|---|
| AC-SR-01 | | ✔ | ✔ |
| AC-SR-02 | | ✔ | ✔ |
| AC-SR-03 | use case | | ✔ |
| AC-SR-04 | schema | | ✔ |
| AC-SR-05 | | ✔ | ✔ |
| AC-SR-06 | | ✔ | |
| AC-SR-07 | escape | ✔ | ✔ |
| AC-SR-08 | | ✔ (default and `C` databases) | |
| AC-SR-09 | presenter | ✔ | ✔ |
| AC-SR-10 | use case | | ✔ |
| AC-SR-11 | | ✔ | ✔ |
| AC-SR-12 | presenter | | ✔ |
| AC-SR-13 | schema | | ✔ |
| AC-SR-14 | schema (array) | | ✔ (real parser) |
| AC-SR-15 | schema (with characters outside the BMP) | | ✔ |
| AC-SR-16 | schema (C0, DEL, C1, at the ends) | | ✔ (`%00`, `pa%0A`) |
| AC-SR-17 | | | ✔ |
| AC-SR-18 | | | ✔ (real logger) |
| AC-SR-19 | | | ✔ (database closed; the log does not contain the text either) |
| AC-SR-20 | | | ✔ (`%FF`, `%ED%A0%80`, `%`, `%zz`) |

**Mutation testing**, during Implement, on a disposable copy of the repository with a control run first. Each mutation must make at least one test fail:
- remove `COLLATE pg_c_utf8`;
- stop escaping `\`, `%` or `_`, each on its own;
- remove `ORDER BY`, and order by `ticker` instead;
- remove the exclusion of the cash instrument; exclude it case-insensitively; exclude NULL types;
- trim before the `Cc` check; remove the trim;
- count the length in UTF-16 units;
- match only the ticker, or only the name.

**Postman, at the close of the feature** (CLAUDE.md, "Postman collection"): a `Search` folder with a search with matches, one without, a missing `query` and a repeated `query`. Tests check status, structure, Problem Details, that no item is of type `MONEDA`, and the `id` order. Text-match checks in JavaScript are limited to a representative ASCII query: `toLowerCase` is not assumed equivalent to PostgreSQL's Unicode case mapping. The collection is run against the local API before the closing commit, and the README records how.

## 8. Foundation findings that apply

Tracked in [foundation-review.md](../../audits/foundation-review.md), not repeated here:
- **VAL-01:** decided for this endpoint: unknown query parameters are ignored (T7). It stays open for order submission.
- **SEC-01:** its fix is relied on, and verified for this endpoint by AC-SR-19 (T9).
- **PERS-02** (pool timeouts) and **ERR-02** (aborted requests not logged): unchanged.

## 9. Implementation order and commits

| # | Commit | Content |
|---|---|---|
| 1 | `feat(persistence): search instruments by ticker or name` | Port, adapter, `escapeLikePattern`, its unit test and the integration tests |
| 2 | `feat(search): add the instrument search endpoint` | Use case, schema, presenter, controller, route, composition root, unit and functional tests, and the documents of section 11 |
| 3 | `docs: update CLAUDE.md after search implementation` | Status |

Each unit passes `npm run verify` before its commit is proposed. Verify (`/engineering-review search-instruments`) follows; the close adds the Postman folder, the README note and the status lines.

## 10. Out of scope

Pagination, accent-insensitive matching and prices (D15, Q16); an index on `instruments`; Unicode normalization (D40); changes to the Express query parser.

## 11. Documentation updated during Implement

- `docs/architecture.md`: section 2 (layout), section 4 (`SearchInstruments` uses `InstrumentSearch`), section 5 (search flow: `pg_c_utf8`, escaping of `\`, `%` and `_`, the cash instrument removed by the use case, `id` order).
- `README.md`: `GET /instruments` in the API section.
- `docs/audits/foundation-review.md`: VAL-01 decided for the search endpoint too.
- No ADR: the explicit collation is a query-level decision, recorded in D40, this plan and `architecture.md`. ADR 0006 is unchanged.

## 12. Risks

- `pg_c_utf8` requires a `UTF8` database and PostgreSQL 17 or later; otherwise the query fails with a `500`. The Neon database meets both; compatibility with it is verified in Phase 3. **Update (2026-12-10):** verified in step 3.3, through the API against Neon ([neon-inspection.md](../../audits/neon-inspection.md), M4).
- The limitations of D40: simple case mapping (`ß` and `SS`) and no normalization (NFC and NFD).
- A sequential scan per request: enough for the current size. With the explicit collation, a plain index on the columns would not serve the query either.
- A change of the Express default query parser would change section 6 of the spec; the functional tests of AC-SR-14 and AC-SR-20 detect it.
- Requests rejected by Node's HTTP server before Express are outside the Problem Details guarantee (spec, section 3).
- The escaping relies on the backslash being PostgreSQL's default escape character; the tests of AC-SR-07 cover it.
