# Inventory consistency, concurrency and transactions

## The invariant

For every product, `inventory_balances.quantity` equals the sum of its movement deltas, and is never negative.

- One code path, `recordStockMovementService`, changes a quantity, always together with a movement row.
- Products start at zero. Opening stock is a `stock_in`, so there is no unexplained initial quantity.
- `CHECK (quantity >= 0)` backs up the application check.
- Movements are append-only (a trigger rejects `UPDATE` and `DELETE`). A mistake is corrected by another movement.

The equality itself is enforced by the application, not the database: someone with SQL access can change a balance
directly.

## Concurrent updates

Reading a quantity, checking it and writing the new value is a race: two requests can both see 10 units and both
ship them. The service takes a row lock first (`SELECT ... FOR UPDATE`), so movements of one product run one after
another while other products are unaffected. `test/inventory.test.js` fires 25 stock-outs at 10 units and expects
exactly 10 to succeed; with the lock removed, that test fails.

Product edits are a different problem, two people editing the same form. They use an optional version check on
`updatedAt` and get `409 PRODUCT_STALE` when the product changed.

## Idempotency

A client that times out cannot know whether a stock-out happened. With an `Idempotency-Key`, the key is inserted
at the start of the same transaction as the movement. A concurrent duplicate waits on that unique key, then
replays the stored response. A refused or failed request rolls the key back, so it can be retried.

Keys are scoped to user, tenant and product, reusing one with different details returns `422`, and keys older than a day
are removed when that user next sends a key.

## Adjustments

An adjustment states what was counted, not a difference. If stock moves between the physical count and the
request, the adjustment overwrites that movement's effect on the balance. The history still shows both, but the
count should be taken while stock is not moving.
