# Financial Invariants

This document defines the invariants of the financial domain: the properties the system must always uphold. It also defines the concurrency scenarios that verify them.

It states **what** must hold, not **how**. Representations, libraries, locking strategies, isolation levels and database changes are decided in step 1.3. Rules and their rationale live in [assumptions.md](../assumptions.md) and are referenced here by id.

## Categories

Each invariant has a category:

| Category | Meaning |
|---|---|
| **Challenge** | Explicitly required by [challenge.md](../challenge.md) (`[C]`). |
| **Decision** | Follows from an approved decision or assumption (`D1`–`D19`, `D27`–`D32`, `A#`). |
| **Protection** | An additional protection the challenge does not require (`D20`–`D26`). |

The category is the source of the guarantee as this document states it. Other references in the same row give context. For example, INV-P3 builds on the challenge, but the guarantee as stated ("the next read reflects it") is the protection D23.

Each invariant is checked at one of these test levels:
- **Unit:** domain logic in isolation.
- **Functional:** through the API, against a real database.
- **Concurrency:** parallel operations (see section 8).
- **Fault:** with a failure injected while an operation is running.

## 1. Scope and terms

- **Operation:** an order submission or an order cancellation performed by the system.
- **Scope:** the invariants are guaranteed for operations. Historical data is not assumed to satisfy them (D29). Violations found in existing data are documented as `DB#` entries.
- **Balances:** CashBalance, ReservedCash, AvailableCash, Holding, ReservedShares and AvailableShares are defined in A6 and D3. See the glossary in [requirements.md](../requirements.md).
- **Submission identity:** what recognizes a retry of the same submission. It is independent of the order's content (D32). It is the client-supplied `Idempotency-Key` header, scoped per user (D41).
- **Reducing an available balance:** defined in D30. A cancellation reduces nothing.
- **Financial inconsistency:** AvailableCash < 0, or AvailableShares < 0 for any instrument (D31). It can only come from historical data.

## 2. Orders

| Id | Invariant | Category | Refs | Verification |
|---|---|---|---|---|
| INV-O1 | Every new order has an integer `size` > 0 and a `price` > 0. | Challenge | C, D8, D29 | Unit, Functional |
| INV-O2 | Every new order has side `BUY` or `SELL`, type `MARKET` or `LIMIT`, and a status among `NEW`, `FILLED`, `REJECTED` and `CANCELLED`. | Challenge | C, D12 | Unit, Functional |
| INV-O3 | Every new order references an instrument that is not of type `MONEDA`. | Decision | D8 | Unit, Functional |
| INV-O4 | A new MARKET order is created `FILLED` or `REJECTED`. A new LIMIT order is created `NEW` or `REJECTED`. | Challenge | C, A4 | Unit, Functional |
| INV-O5 | After creation, the only allowed transition is `NEW → CANCELLED`. `FILLED`, `REJECTED` and `CANCELLED` are terminal. | Challenge | C, A3 | Unit |
| INV-O6 | Orders are never deleted. None of their attributes change except `status` on cancellation. | Protection | D20 | Functional |

## 3. Balances and reservations

| Id | Invariant | Category | Refs | Verification |
|---|---|---|---|---|
| INV-B1 | No operation leaves AvailableCash below zero when it reduces it. | Decision | D19, D30 | Functional, Concurrency |
| INV-B2 | No operation leaves AvailableShares of an instrument below zero when it reduces them. | Decision | D19, D30 | Functional, Concurrency |
| INV-B3 | ReservedCash equals Σ size × price of the user's `NEW` BUY orders. ReservedShares equals Σ size of the user's `NEW` SELL orders for that instrument. No reservation exists without its `NEW` order. | Decision | D3 | Functional |
| INV-B4 | A `FILLED` BUY of q shares at price p decreases CashBalance by exactly q × p and increases Holding by exactly q. A `FILLED` SELL does the opposite. | Challenge | C, A6 | Unit |
| INV-B5 | Creating a `NEW` order or cancelling one changes only reservations. A `REJECTED` order changes nothing. | Decision | A6, D3 | Functional |
| INV-B6 | An operation may improve or maintain a pre-existing financial inconsistency, but never worsens it or creates a new one: it may increase, or leave unchanged, a balance that is already negative, as long as it respects every other invariant. | Decision | D30 | Functional |

## 4. MARKET and LIMIT orders

| Id | Invariant | Category | Refs | Verification |
|---|---|---|---|---|
| INV-M1 | A MARKET order is validated and stored with the same price: the latest price at validation time. | Protection | C, D21 | Unit |
| INV-M2 | The quantity computed from an amount uses the order's execution price. | Decision | D7 | Unit |
| INV-M3 | A LIMIT BUY reserves exactly size × limit price, and a LIMIT SELL reserves exactly size shares. Cancelling releases exactly that reservation. | Decision | D3 | Functional |
| INV-M4 | A LIMIT order never executes by itself, whatever the market price. | Decision | A3 | Functional |

## 5. Orders and portfolio

| Id | Invariant | Category | Refs | Verification |
|---|---|---|---|---|
| INV-P1 | The portfolio is determined only by the user's orders and the latest prices: the same inputs give the same portfolio. | Decision | A6, D35 | Unit |
| INV-P2 | **Conditional:** if precomputed values are stored, they always equal the values derived from `orders`. | Protection | D22 | Functional (reconciliation) |
| INV-P3 | Once an operation is confirmed, the next portfolio read reflects it. | Protection | C, D23 | Functional |
| INV-P4 | A portfolio read reflects each operation entirely or not at all. | Protection | D24 | Concurrency |
| INV-P5 | An instrument other than the cash instrument is listed if and only if its Holding is > 0; the cash instrument is never listed. Total value = CashBalance + Σ market value of listed positions that have a latest price. | Decision | D4, D5, D39 | Unit |
| INV-P6 | The partial-valuation indicator is set if and only if a listed position has no latest price. The financial-inconsistency indicator is set if and only if the user is in financial inconsistency. The two indicators are independent of each other. | Decision | D6, D31 | Unit, Functional |

## 6. Atomicity, concurrency and idempotency

| Id | Invariant | Category | Refs | Verification |
|---|---|---|---|---|
| INV-A1 | An operation either persists completely (the order with its final status and all its effects) or leaves the previous state intact, including when it fails. | Decision | D18, D36 | Fault |
| INV-A2 | Concurrent operations of the same user produce the outcome of some sequential execution of those operations. | Protection | D13, D19, D25 | Concurrency |
| INV-A3 | The financial outcome of a user's operation depends only on that user's orders and on market data. | Protection | D26 | Concurrency |
| INV-I1 | At most one order exists per submission identity, even when retries arrive concurrently. | Decision | D17, D32 | Concurrency |
| INV-I2 | Submissions with different identities are processed independently, even when their content is identical. | Decision | D32 | Functional, Concurrency |
| INV-I3 | A retry never re-evaluates the order and never produces new financial effects, even when the original order was `REJECTED`. | Decision | D17 | Functional, Concurrency |
| INV-I4 | Reusing a submission identity with different content never creates a second order: it is refused with a conflict (D41). | Decision | D32, D41 | Functional, Concurrency |
| INV-I5 | A reservation is released at most once. Of two concurrent cancellations of the same order, only one takes effect. | Challenge | C, D3 | Concurrency |

## 7. Precision

| Id | Invariant | Category | Refs | Verification |
|---|---|---|---|---|
| INV-N1 | Monetary calculations are exact. The numeric representation and the library are decided in step 1.3. | Decision | D16 | Unit (for example, 0.10 + 0.20 = 0.30) |
| INV-N2 | Converting an amount to a quantity takes the exact floor: 0.30 / 0.10 gives 3. | Decision | D7, D16 | Unit |
| INV-N3 | Availability checks compare exact values: a cost equal to the available cash is accepted. | Decision | D16 | Unit |
| INV-N4 | Every reported value is the exact result rounded once, HALF_UP, to 2 decimals. | Decision | D27, D28 | Unit |

## 8. Concurrency and failure scenarios

Each scenario is verifiable with test data created by the test itself. Unless stated otherwise, the latest price is 100. "Accepted" means `FILLED` for MARKET orders and `NEW` for LIMIT orders.

| Id | Initial state | Concurrent operations | Expected result | Invariants |
|---|---|---|---|---|
| CS-01 | AvailableCash 550 | 10 BUYs, each costing 100 | Exactly 5 accepted, 5 `REJECTED`; AvailableCash 50 | INV-B1, INV-A2 |
| CS-02 | Holding 10, no reservations | 3 SELLs of 5 | Exactly 2 accepted, 1 `REJECTED`; AvailableShares 0 | INV-B2, INV-A2 |
| CS-03 | AvailableCash 0, Holding 10 | MARKET SELL of 10 + BUY costing 500 | Same as one sequential order: SELL first → both accepted; BUY first → BUY `REJECTED`, SELL accepted. Never negative. | INV-A2, INV-B1, INV-B2 |
| CS-04 | `NEW` BUY reserving 1000; AvailableCash 0 | Cancel that order + new BUY costing 1000 | The cancellation succeeds. The BUY is accepted if and only if it is serialized after the cancellation. AvailableCash ≥ 0. | INV-A2, INV-B1, INV-B3 |
| CS-05 | One `NEW` BUY reserving 1000 | 2 cancellations of it | One succeeds, the other is refused; 1000 released once | INV-I5, INV-O5 |
| CS-06 | AvailableCash 1000 | The same submission (one identity) sent N times | Exactly 1 order persisted, and its effects applied once | INV-I1, INV-I3 |
| CS-07 | Holding 10, `NEW` SELL reserving 5 | 2 SELLs of 5 | Exactly 1 accepted; AvailableShares 0 | INV-B2, INV-B3, INV-A2 |
| CS-08 | Users A and B, each with their own funds | Operations of A and B in parallel | Each user's results equal those of running that user's operations alone | INV-A3 |
| CS-09 | One operation in progress | Portfolio read in parallel | The read reflects the state entirely before or entirely after the operation | INV-P4 |
| CS-10 | AvailableCash 1000 | Order submission with a failure injected while it is being recorded | No order and no effect persisted; AvailableCash 1000 | INV-A1 |
| CS-11 | AvailableCash 1000 | MARKET BUY of 8 (cost 800) + LIMIT BUY of 5 @ 150 (cost 750) | Exactly one accepted: MARKET `FILLED` and LIMIT `REJECTED`, or LIMIT `NEW` and MARKET `REJECTED`. AvailableCash ≥ 0. | INV-B1, INV-A2, INV-M1, INV-M3 |
| CS-12 | Holding 10, no reservations | MARKET SELL of 7 + LIMIT SELL of 6 | Exactly one accepted. AvailableShares ≥ 0. | INV-B2, INV-A2, INV-M3 |
| CS-13 | Holding 10, `NEW` LIMIT SELL reserving 10; AvailableShares 0 | Cancel that order + new MARKET SELL of 10 | The cancellation succeeds. The new SELL is accepted if and only if it is serialized after the cancellation. Reservation released once; AvailableShares ≥ 0. | INV-A2, INV-B2, INV-B3, INV-I5 |
| CS-14 | AvailableCash 1000 | 2 BUYs of 2 @ 100 with identical content and different identities | Both accepted; 2 orders persisted; AvailableCash 600 | INV-I2, INV-B1 |
| CS-15 | A BUY `REJECTED` for insufficient cash, with identity K; available cash later becomes sufficient | N concurrent retries with identity K | Still exactly 1 order (`REJECTED`); no new order or effect | INV-I1, INV-I3 |
| CS-16 | `NEW` BUY reserving 1000; AvailableCash 0 | Cancellation with a failure injected while it is being recorded | The order stays `NEW`; 1000 stays reserved; AvailableCash 0 | INV-A1, INV-B3 |
| CS-17 | AvailableCash 1000 | Two submissions with the same identity and different valid contents (BUY 2 @ 100 and BUY 3 @ 100) | Exactly 1 order persisted, from the submission serialized first; the other is refused with a conflict and has no effect | INV-I1, INV-I4 |

## 9. Out of scope

- Execution of LIMIT orders, including at a better price with release of the difference (A3).
- Price changes during an operation: market data is static, and INV-M1 already defines the behavior.
- Validation of `CASH_IN`/`CASH_OUT` orders, which the API does not create (D12).
