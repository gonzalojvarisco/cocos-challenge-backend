# Search Instruments — Specification

- **Status:** Completed (2026-12-09). Approved (2026-12-08); Specify and Clarify completed; Q15 to Q19 resolved (section 8). Implemented (`3d5f8a5`, `6455b17`); Verify completed ([search-instruments-review.md](../../audits/search-instruments-review.md)), with SR-01 and SR-02 resolved (`d4d04bc`); Postman `Search` folder run against the local API (README, "Postman collection").
- **Feature:** search the tradable instruments by ticker or name.
- **Requirements:** FR-2.1 to FR-2.4 ([requirements.md](../../requirements.md)).
- **Invariants:** none. The search reads only `instruments`; it reads no orders, balances or prices.

This document states **what** the search returns and how it behaves. How it is built (query, collation, pattern escaping, persistence access and tests) is decided in the plan. Rules are referenced by id and not restated; their rationale lives in [assumptions.md](../../assumptions.md).

## 1. Purpose

> "La respuesta deberá devolver el listado de activos similares a la busqueda realizada dentro del mercado (tiene que soportar busqueda por ticker y/o por nombre)." ([challenge.md](../../challenge.md))

## 2. Scope

**In scope**
- One read-only endpoint, with no user and no state: a text query over the instruments' ticker and name.

**Out of scope**
- Pagination and accent-insensitive matching (D15).
- Prices or market data in the results (Q16).
- Ranking by relevance (Q17).
- Authentication `[C]`.

Amounts, exact arithmetic and the JSON number check of ADR 0002 do not apply: the response has no monetary values, and ids are `INT`.

## 3. Rules

1. **Matching (D14):** an instrument matches when the query is a substring of its `ticker` or of its `name`. An instrument that matches on both is returned once.
2. **Letter case (D40):** matching ignores letter case under Unicode simple case mapping, for every letter, including accented letters and `ñ`. It does not depend on the database's default collation.
3. **Accents (D15, D40):** matching is accent-sensitive: `compania` does not match `Compañía`.
4. **Literal text:** every character of the query matches itself. `%`, `_` and `\` are not wildcards.
5. **NULL values:** an instrument with a NULL `ticker` can still match by `name`, and the other way round. One with both NULL never matches. NULL fields are returned as `null`.
6. **Cash instrument (D15):** the instrument whose `type` is exactly `MONEDA` is never returned, the same criterion as the portfolio (D39). A NULL `type`, or any other value (including `moneda`), is not excluded.
7. **Order (Q17):** `id` ascending.
8. **No pagination (D15):** every match is returned.
9. **Duplicate tickers:** `ticker` is not unique (ADR 0006); each instrument is returned on its own.
10. **Other query parameters:** ignored and never logged, as in the portfolio.

**Documented limitations (D15, D40):**
- Simple case mapping is one character to one character: multi-character equivalences, such as `ß` and `SS`, do not match.
- No Unicode normalization: a precomposed `é` (U+00E9) and `e` followed by a combining accent (U+0301) do not match.
- A request that Node's HTTP server rejects before it reaches Express (for example, raw non-ASCII bytes in the URL) is answered by Node with a plain `400`, outside the Problem Details guarantee. No correction is required.

## 4. API contract

### Request

`GET /instruments?query={text}` (Q15)

`query` is validated in this order (Q18):

1. It must be present and a single string. A repeated parameter arrives as an array and is invalid.
2. It must contain no character of the Unicode category `Cc` (C0, U+0000–U+001F; DEL, U+007F; C1, U+0080–U+009F). This is checked **before** trimming, so a control character at either end is refused, not trimmed.
3. Surrounding whitespace is removed with the semantics of `String.prototype.trim()`.
4. The result must not be empty.
5. The result must have at most 255 Unicode code points (the length of `instruments.name`).

The trimmed text is the search text. The query string is parsed by the Express `simple` parser (Express 5 default), which is kept as is. Section 6 lists its observed behavior.

### Successful response

`200 OK`, `Content-Type: application/json` (Q16).

```json
{
  "instruments": [
    { "id": 12, "ticker": "ABC", "name": "ABC S.A.", "type": "ACCIONES" }
  ]
}
```

The example's values are illustrative, not from the seed.

| Field | Type | Meaning |
|---|---|---|
| `instruments` | array | The matching instruments, by `id` ascending; empty when nothing matches (FR-2.4) |
| `instruments[].id` | integer | Instrument id |
| `instruments[].ticker`, `instruments[].name`, `instruments[].type` | string or `null` | As stored; `null` if stored as NULL |

### Errors

All errors are RFC 9457 Problem Details (`application/problem+json`) with a stable `code`.

| Case | Status | `code` | Body |
|---|---|---|---|
| `query` fails any rule of the request section | 400 | `validation-failed` | `errors` names `query`; the input is never echoed |
| Any unexpected failure, including an unavailable database | 500 | `internal-error` | Generic body |

There is no `404`: a search without matches is a valid result.

## 5. Scenarios

| Scenario | Result |
|---|---|
| Part of a ticker, any letter case | The instrument (AC-SR-01) |
| Part of a name, any letter case, including accented letters and `ñ` | The instrument (AC-SR-02, AC-SR-08) |
| Several matches | All of them, by `id` ascending |
| No match, or a match only on the `MONEDA` instrument | `200` with an empty list |
| Missing, empty, whitespace-only, repeated, too long or with a control character | `400 validation-failed` |

## 6. Query string edge cases

Observed on Express 5.3.0 with its `simple` parser (`node:querystring`), through raw HTTP requests:

| Request | `query` as received | Result under section 4 |
|---|---|---|
| no `query` | missing | 400 |
| `?query=` or `?query` | `""` | 400 |
| `?query=a&query=b` | `["a", "b"]` | 400 |
| `?query[]=a`, `?query[x]=a` | missing: brackets are not interpreted, so `query[]` is another, unknown parameter | Ignored; 400 because `query` is missing |
| `?query=a&query[]=b` | `"a"` | Search for `a` |
| `?QUERY=pa` | missing: parameter names are case-sensitive | 400 |
| `?query=a+b` | `"a b"` | Search for `a b` |
| `?query=%C2%A0pa%E2%80%83` | NBSP, `pa`, EM SPACE | Search for `pa` |
| `?query=%00`, `?query=a%09b`, `?query=pa%0A` | U+0000, TAB, LF | 400 |
| `?query=%25`, `?query=%5F`, `?query=%5C` | `%`, `_`, `\` | Literal search |
| `?query=%`, `?query=%zz` | `"%"`, `"%zz"`, left undecoded | Literal search |
| `?query=%FF`, `?query=%ED%A0%80` | U+FFFD replacement characters | Search for U+FFFD |
| Raw non-ASCII bytes in the URL | Never reaches Express | Plain `400` from Node (section 3, limitations) |

Invalid percent-encoding is **not** guaranteed to be read literally: the parser may replace it with U+FFFD. It is guaranteed never to cause a `500` by itself (AC-SR-20).

## 7. Technical evidence (Clarify, 2026-12-08)

**Verified** on disposable environments, before implementation:
- **Parser:** the behavior in section 6, on the project's Express 5.3.0.
- **Letter case (D40):** on PostgreSQL 18.7, `ILIKE` with the predefined collation `pg_c_utf8` matched `Compañía` with `COMPAÑÍA` and `Energía` with `ENERGÍA` in both directions, and did not match `Compania` with `Compañía` or `Energia` with `Energía`. The result was the same in a database whose default collation is `en_US.utf8` and in one whose default is `C`. Under the database default alone, the `C` database matched ASCII letters only.
- **Escaping:** under `pg_c_utf8`, the escaped patterns `\%`, `\_` and `\\` matched those characters literally.
- **NULL:** a NULL operand of `ILIKE` yields NULL, which a filter treats as no match.
- **Documentation:** PostgreSQL 18 states that `pg_c_utf8` uses Unicode simple case mapping, is available on all platforms for the `UTF8` encoding, is deterministic and sorts by code point, and that its behavior is stable within a major version ([collation](https://www.postgresql.org/docs/18/collation.html)). `ILIKE` is case-insensitive according to the active locale ([pattern matching](https://www.postgresql.org/docs/18/functions-matching.html)). The Neon database runs PostgreSQL 18.7 with `UTF8` encoding ([neon-inspection.md](../../audits/neon-inspection.md)); its default collation was not recorded.

**Pending implementation** (decided in the plan): the query and where the collation is applied, pattern escaping, persistence access, validation of `query`, and the tests that prove each acceptance criterion, including one able to detect a search that depends on the database's default collation.

## 8. Clarify outcomes

| Id | Decision | Recorded in |
|---|---|---|
| Q15 | `GET /instruments?query={text}` | Section 4 |
| Q16 | `{ "instruments": [...] }` with `id`, `ticker`, `name` and `type`; no prices | Section 4 |
| Q17 | `id` ascending: deterministic, independent of NULL tickers and of the database collation | Section 3 |
| Q18 | Single string; no `Cc` character, checked before trimming; `String.prototype.trim()`; not empty; at most 255 code points; other parameters ignored; the Express `simple` parser kept | Sections 4 and 6 |
| Q19 | Case-insensitive under Unicode simple case mapping for every letter, accent-sensitive, independent of the database's default collation | D40 |

## 9. Acceptance criteria

AC-SR-01 to AC-SR-05 in [requirements.md](../../requirements.md) apply as written. The criteria below add the contract, validation and edge-case expectations of this spec. All of them use data created by the tests.

- **AC-SR-06** — A query matching both the ticker and the name of an instrument returns it once.
- **AC-SR-07** — `%`, `_` and `\` in the query match literally: a query of `%` does not return every instrument.
- **AC-SR-08** — Letter case is ignored under Unicode simple case mapping, including accented letters and `ñ`, and accents are not: `Compañía` matches `COMPAÑÍA` and `Energía` matches `ENERGÍA`; `Compania` does not match `Compañía` and `Energia` does not match `Energía`. The result does not depend on the database's default collation.
- **AC-SR-09** — An instrument with a NULL ticker is found by its name, and one with a NULL name by its ticker. NULL fields are returned as `null`.
- **AC-SR-10** — An instrument with a NULL type, or with a type other than exactly `MONEDA`, is not excluded.
- **AC-SR-11** — Results are ordered by `id` ascending, and duplicate tickers are returned as separate instruments.
- **AC-SR-12** — A successful response is `200` with an `instruments` array whose items have exactly `id`, `ticker`, `name` and `type`.
- **AC-SR-13** — Surrounding whitespace, as removed by `String.prototype.trim()` (including Unicode spaces such as U+00A0), is ignored; a query that is empty after trimming is refused as invalid.
- **AC-SR-14** — A repeated `query` parameter is refused as invalid. Bracket notation (`query[]=…`) is not interpreted: it is an unknown parameter and is ignored.
- **AC-SR-15** — The length is counted in Unicode code points after trimming: 255 code points are accepted, 256 are refused.
- **AC-SR-16** — A query with a character of the Unicode category `Cc` anywhere, including at its ends and U+0000, is refused with `400`, never `500`. Control characters are checked before trimming.
- **AC-SR-17** — Validation errors are `400 validation-failed` Problem Details whose `errors` name `query` and never echo it.
- **AC-SR-18** — The query text does not appear in the logs. Other query parameters are ignored.
- **AC-SR-19** — An unexpected failure answers a generic `500 internal-error`.
- **AC-SR-20** — Invalid percent-encoding in `query` never causes a `500` by itself.

## 10. Delivery

At the close of the feature, the Postman collection gets a `Search` folder (CLAUDE.md, "Postman collection"): a search with matches, one without, and an invalid query, with tests of status, structure and Problem Details that do not depend on the data in the database.
