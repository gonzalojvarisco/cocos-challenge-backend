# Cancel Order — Specification

- **Status:** Completed (2026-12-10). Approved (2026-12-10); Specify and Clarify completed; Q2 and Q24 to Q28 resolved (section 9). Section 4 refined with the [plan](plan.md) (P1, body detection). Implemented in units 1–3 (`7d6c5f2`, `937509e`, `435f981`); the evidence is in the plan, section 12. Verify completed ([cancel-order-review.md](../../audits/cancel-order-review.md)): no findings above Informational; CN-01 accepted and documented in section 4. Postman `Cancel Order` folder (`3c7a55b`) run against the local API (README, "Postman collection").
- **Feature:** cancel a `NEW` order of a user.
- **Origin:** an approved scope extension (D12, I3). The statement defines the `CANCELLED` status and the rule that only `NEW` orders can be cancelled, but lists no cancellation endpoint.
- **Requirements:** FR-4.1 to FR-4.5, NFR-1, NFR-2, NFR-9, NFR-10 ([requirements.md](../../requirements.md)).
- **Invariants:** INV-O5, INV-O6, INV-B3, INV-B5, INV-B6, INV-M3, INV-I5 and the scenarios CS-04, CS-05, CS-13 and CS-16 ([domain/invariants.md](../../domain/invariants.md)).

This document states **what** order cancellation does and how it behaves. How it is built (the use case, ports, persistence, locking details and tests) is decided in the plan. Rules are referenced by id and not restated; their rationale lives in [assumptions.md](../../assumptions.md).

## 1. Purpose

A user cancels one of their `NEW` orders. Its status becomes `CANCELLED`, and nothing else about it changes (D20). Account state is derived from `orders` (ADR 0004), so that change alone releases the order's reservation (D3).

**Ownership is not authorization.** The request names the user in its path, and the order must belong to that user (D46). This keeps each operation within one user's data. It is not authentication or authorization, which stay out of scope: any client can name any user.

## 2. Scope

**In scope:**
- validation of the path, and of the absence of a body;
- the ownership check (D46);
- the transition `NEW → CANCELLED` and the release of the reservation (FR-4.1, FR-4.3);
- the refusal of every other status (FR-4.2);
- repeated cancellations and the failure contract (D47, D45);
- atomicity and per-user serialization (D18, D25), with CS-04, CS-05, CS-13 and CS-16.

**Out of scope:**
- by approved decisions:
  - authentication and authorization;
  - creating `CASH_IN` and `CASH_OUT` movements (D12);
  - market simulation: `NEW` orders never fill by themselves (A3);
  - automatic retries (ADR 0005);
- by this specification, because no requirement asks for them:
  - reading or listing orders;
  - cancelling several orders at once, or part of an order;
  - changing any other attribute of an order;
  - a cancellation reason or time (D20 allows only the status to change);
  - an `Idempotency-Key` or any other stored identity for cancellations (D47);
  - new tables or migrations.

## 3. Rules

1. **Cancellable orders (FR-4.1):** any order of the user whose status is `NEW`, whatever its side and type. This includes historical orders that the API cannot create today: a `NEW` `MARKET` order, a `NEW` `CASH_IN` or `CASH_OUT`, or a `NEW` order on the cash instrument.
2. **Transition (INV-O5, D20):** `NEW → CANCELLED`.
   - Only the status changes. The id, instrument, side, type, size, price and `datetime` stay as stored (INV-O6).
   - No other order changes.
   - The submission identity bound to the order (ADR 0007) does not change.
3. **Effect (D3, INV-M3, INV-B5):** exactly the order's reservation is released:
   - a `NEW` `BUY`: reserved cash − size × price;
   - a `NEW` `SELL`: reserved shares of its instrument − size;
   - a `NEW` `CASH_IN` or `CASH_OUT`: nothing, because it reserves nothing (A6).

   The cash balance, the holdings and the total account value do not change.
4. **No availability check (D30):** a cancellation reduces no balance, so it is never refused because of balances, not even when the user is in financial inconsistency (D31).
   - Releasing a reservation can reduce an existing inconsistency, but it is not required to resolve it: the user may still be inconsistent afterwards because of historical data (D29).
   - The cancellation guarantees only that its own reservation is released, exactly.
5. **Other statuses (FR-4.2):** `FILLED`, `REJECTED` and `CANCELLED` are terminal. A cancellation of such an order is refused, and nothing changes.
6. **Ownership (D46):** the order must belong to the user in the path. An order of another user is answered as an unknown order.
7. **Decided under the lock (ADR 0005 §1–2):** the order's owner and status are read under the user's lock, in the transaction that changes the status. Nothing read before the lock decides the outcome.

## 4. API contract

### Request

`POST /users/{userId}/orders/{orderId}/cancel` (Q24)

```
POST /users/1/orders/12/cancel HTTP/1.1
```

| Element | Rule |
|---|---|
| `userId` (path) | Canonical decimal, from 1 to 2147483647, as in the portfolio (Q12) |
| `orderId` (path) | The same rule: the range of `orders.id` |
| Body | None (Q28) |
| Query string | Ignored and never logged, as in the other endpoints |
| Headers | None is required. `Idempotency-Key` is not used: if sent, it is ignored, like any other header (D47) |

**No body (Q28, VAL-01).** Decided from the message framing headers, never from the parsed body ([plan](plan.md), P1):
- Valid: a request with neither `Transfer-Encoding` nor `Content-Length`, or with `Content-Length: 0`.
- Refused with `400 validation-failed`, with one error on `body`:
  - a request with `Content-Length` greater than 0, whatever its content (`{}`, any other JSON value, or content that is not JSON) and whatever its `Content-Type`;
  - a request with `Transfer-Encoding`, even when its content turns out to be empty.
- The errors of the global parser come first (see "Order of precedence"). The global parser is not changed.

### Successful response

`200 OK`, `Content-Type: application/json` (Q25), with the cancelled order:

```json
{
  "id": 12,
  "userId": 1,
  "instrumentId": 47,
  "side": "BUY",
  "type": "LIMIT",
  "status": "CANCELLED",
  "quantity": 10,
  "price": 900.5,
  "datetime": "2026-12-09T15:04:05.123Z"
}
```

| Field | Type | Meaning |
|---|---|---|
| `id` | integer | The order id |
| `userId`, `instrumentId` | integer | As stored |
| `side` | string | As stored: `BUY` or `SELL`, or `CASH_IN` or `CASH_OUT` for a historical cash movement |
| `type` | string | As stored: `MARKET` or `LIMIT` |
| `status` | string | Always `CANCELLED` |
| `quantity` | integer | The stored `size` |
| `price` | number | The stored price |
| `datetime` | string | The creation time, unchanged, in ISO 8601 UTC |

- The fields have the same names as in the order-submission response, but this is a contract of its own:
  - `side` and `status` take values that the submission response does not allow;
  - a `MARKET` order can appear here with status `CANCELLED`.

  Which components can be shared with order submission without weakening its guarantees is decided in the plan.
- The response carries no balances: the portfolio is their source. There is no `Location` header.
- **Precision of `datetime` (CN-01, [cancel-order-review.md](../../audits/cancel-order-review.md)):** PostgreSQL stores `orders.datetime` as a `timestamp` with microsecond precision. The API reads it as a JavaScript `Date`, whose resolution is the millisecond, so the response represents the stored value to the millisecond. A sub-millisecond part, which could come from a write outside the API, is truncated in the response only. The cancellation never writes `datetime`: the stored value stays unchanged, whatever its precision. Accepted as a documented limitation.
- A stored value that the domain refuses is invalid stored data: `500 internal-error`, and nothing changes.

### Errors

All errors are RFC 9457 Problem Details (`application/problem+json`) with a stable `code`. Messages are static: they never contain a value from the request (ADR 0008).

| Case | Status | `code` |
|---|---|---|
| Body over 10 KB | 413 | `payload-too-large` |
| Unsupported `charset` or `Content-Encoding` | 415 | `unsupported-encoding` |
| Malformed JSON | 400 | `malformed-json` |
| Unknown route or method | 404 | `route-not-found` |
| Invalid path, or a body with content | 400 | `validation-failed` |
| Unknown user | 404 | `user-not-found` |
| Unknown order, or an order of another user (D46) | 404 | `order-not-found` |
| Order already `CANCELLED` (D47) | 409 | `order-already-cancelled` |
| Order `FILLED` or `REJECTED` | 409 | `order-not-cancellable` |
| Retryable technical failure (D45, D47) | 503 | `temporarily-unavailable` |
| Any other failure | 500 | `internal-error` |

**Validation errors:** the path and the body are validated together, and every error is reported in one response. `errors[].path` takes only the values `userId`, `orderId` and `body`.

**Order of precedence.** The first failure wins:
1. The global JSON parser runs before routing, for every path and method: `413`, `415 unsupported-encoding`, `400 malformed-json`.
2. Routing: `404 route-not-found`.
3. Validation of the path and the body: `400 validation-failed`.
4. The user: `404 user-not-found`.
5. The order: `404 order-not-found`.
6. The status: `409 order-already-cancelled` or `409 order-not-cancellable`.
7. The cancellation: `200`.

A technical failure from step 4 onwards is answered with `503` or `500` (section 5). A `503` can also come before the transaction starts, when no database connection is obtained.

## 5. Repeated cancellations and failures (D47)

- **No stored identity.** The order's state resolves a repetition:
  - the first cancellation of a `NEW` order answers `200`;
  - any later one answers `409 order-already-cancelled`, and nothing changes. The reservation is released once (INV-I5).
- **`503 temporarily-unavailable`** is answered only for a recoverable failure before the transaction starts, or with a confirmed rollback: a lock timeout, a deadlock, or no database connection.
  - It guarantees that this attempt changed nothing.
  - It does not say that the order is still `NEW`: an earlier attempt may have cancelled it.
  - It carries no `Retry-After` header (API-01).
- **`500 internal-error`** makes no claim about the outcome. A `500` does not imply that nothing changed. The transaction may have been:
  - rolled back;
  - committed, with the response failing afterwards;
  - ended with an unknown `COMMIT` outcome, for example when the connection drops during the commit.
- **Resolution:** after a `503`, a `500` or no response, the client sends the same request again. Every answer to the retry is definite:
  - `200`: this retry cancelled the order;
  - `409 order-already-cancelled`: the order was cancelled, by an earlier attempt or by another request;
  - `409 order-not-cancellable` or `404`: the order could not be cancelled.

  In the first two cases the order ends `CANCELLED`, with its reservation released once.
- **The original submission after a cancellation (D41, ADR 0007):** a replay with the same key and content returns the original `201` body, with its original status `NEW`. The same key with different content is `409 idempotency-key-reused`. The cancellation does not change the identity.

## 6. Concurrency and atomicity

- **Atomicity (D18, NFR-1):** the status changes completely or not at all.
  - A failure with a confirmed rollback leaves the order `NEW`, with its reservation.
  - When the `COMMIT` outcome is unknown, section 5 applies.
- **Serialization (D25, ADR 0005):** the cancellations and submissions of a user are serialized by that user's lock. The outcome equals some sequential execution of them.
- **Portfolio reads (D23, D24):** after a `200`, the next portfolio read reflects the release. A concurrent read sees the order `NEW` or `CANCELLED`, never anything in between.
- **Other users (D26):** a cancellation never changes another user's state.
- **Scenarios verified in this feature** ([domain/invariants.md](../../domain/invariants.md), section 8; AC-NF-06): CS-04, CS-05, CS-13 and CS-16. They start from consistent data. Their bounds (AvailableCash ≥ 0, AvailableShares ≥ 0) are not promised for a user whose history is already inconsistent; for such a user, D29, D30 and INV-B6 apply.

## 7. Edge cases

| Case | Result | Rule |
|---|---|---|
| An order of another user | `404 order-not-found`; the order is unchanged | D46 |
| An unknown order | `404 order-not-found` | FR-4.4 |
| An unknown user | `404 user-not-found`, whatever the order | Precedence |
| An order already `CANCELLED` | `409 order-already-cancelled` | FR-4.2, D47 |
| A `FILLED` or `REJECTED` order | `409 order-not-cancellable` | FR-4.2 |
| A historical `NEW` `MARKET` order | Cancelled; its reservation is released | FR-4.1, D3 |
| A historical `NEW` `CASH_IN` or `CASH_OUT` | Cancelled; no balance changes | FR-4.1, A6 |
| A user in financial inconsistency | Cancelled; exactly its reservation is released; the user may stay inconsistent | D29, D30, D31 |
| A body `{}`, any other JSON, or non-JSON content | `400 validation-failed` on `body` | Q28 |
| No body, or `Content-Length: 0` | Valid | Q28 |
| `Transfer-Encoding`, even with empty content | `400 validation-failed` on `body` | Q28, plan P1 |
| `Idempotency-Key` sent | Ignored | D47 |
| The original submission replayed after the cancellation | The original `201` body, status `NEW` | D41, ADR 0007 |
| A cancellation concurrent with a submission that needs the reservation | CS-04, CS-13 | D25 |

## 8. Logging (ADR 0008)

Never logged: the request content, the query string and the order's values. The access log holds the route pattern only. Unexpected errors are logged through the allowlist serializer (SEC-01).

## 9. Clarify outcomes

| Question | Outcome |
|---|---|
| Q2 | D46: the path names the user, and ownership is checked under that user's lock. Not authentication |
| Q24 | `POST /users/{userId}/orders/{orderId}/cancel` |
| Q25 | `200 OK` with the cancelled order |
| Q26 | D46: an order of another user is `404 order-not-found` |
| Q27 | D47: repetition resolved by state; `409 order-already-cancelled`, distinct from `409 order-not-cancellable`; no stored identity |
| Q28 | No body: any non-empty content is refused (VAL-01) |

Earlier findings that apply ([foundation-review.md](../../audits/foundation-review.md), [portfolio-review.md](../../audits/portfolio-review.md)):

| Finding | Stage |
|---|---|
| VAL-01 | Decided here (section 4). Implemented (`937509e`) and verified in Implement and Verify; resolved for this endpoint |
| VAL-02 | The root marker `body`, as in order submission |
| SEC-01 | The allowlist serializer, reviewed again in Verify |
| API-01 | No `Retry-After`, as decided (ADR 0005 §5) |
| PF-02 | Phase 3. Its decision also covers this endpoint's responses |

**For the plan:**
- whether an `Order` entity models the transition (architecture.md, section 3);
- which components can be shared with order submission (validation, presenter) without weakening its guarantees;
- how the presence of content is detected;
- the status update and the defenses around it;
- the design of the tests, including CS-16.

## 10. Acceptance criteria

AC-CN-01 to AC-CN-04 are in [requirements.md](../../requirements.md), unchanged. CS-04, CS-05, CS-13 and CS-16 are verified through AC-NF-06.

- **AC-CN-05** — Cancelling an order of another user is `404 order-not-found`, and that order is unchanged (D46).
- **AC-CN-06** — An unknown user is `404 user-not-found`. An invalid `userId` or `orderId` is `400 validation-failed` on that parameter, and the value is not echoed.
- **AC-CN-07** — A cancellation answers `200` with the contract of section 4. The status is `CANCELLED`, and every other attribute, `datetime` included, is as stored (INV-O6). The next portfolio read reflects the release (D23).
- **AC-CN-08** — Cancelling a `CANCELLED` order is `409 order-already-cancelled`. Cancelling a `FILLED` or `REJECTED` order is `409 order-not-cancellable`. Nothing changes (refines AC-CN-03).
- **AC-CN-09** — After a cancellation, a replay of the original submission returns the original `201` body, with status `NEW`. The same key with different content is `409 idempotency-key-reused` (D41, ADR 0007).
- **AC-CN-10** — A user in financial inconsistency can cancel a `NEW` order. Exactly its reservation is released, and the user may stay inconsistent (D29, D30).
- **AC-CN-11** — A historical `NEW` `MARKET` order, and a historical `NEW` `CASH_IN` or `CASH_OUT`, can be cancelled. Only their reservation, if any, is released (FR-4.1, D3, A6).
- **AC-CN-12** — A request with neither `Transfer-Encoding` nor `Content-Length`, or with `Content-Length: 0`, is accepted. A request with `Content-Length` greater than 0, `{}` and non-JSON content included, or with `Transfer-Encoding`, is `400 validation-failed` on `body`, after the errors of the global parser (Q28).
- **AC-CN-13** — A lock timeout is `503 temporarily-unavailable`, without `Retry-After`. The order stays `NEW`, with its reservation (D45, D47, API-01).
- **AC-CN-14** — A cancellation whose `COMMIT` succeeded but whose response was lost, or answered `500`, is answered `409 order-already-cancelled` on retry. The reservation was released once (D47).
- **AC-CN-15** — Errors follow the order of precedence of section 4.
