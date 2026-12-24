# Proposal: pending deliveries while an opening count is unfinished

This is intentionally not implemented in the opening-stock reconciliation work package.

## Current supported behavior

While a product's Opening Stock setup is unverified or its physical count is active, Receive Stock does not create a delivery for that product. After an opening balance is verified, a delivery is recorded as a server-owned pending request and requires Manager or Admin approval before it changes stock.

## Proposed follow-up

Support a separately approved, server-owned pending-delivery queue during an unfinished opening count. Each request would keep supplier evidence, packaging, quantity, actor, idempotency key, and approval state, but would not change product quantity, opening balances, availability, costs, or sales until an Admin resolves the count and explicitly applies or rejects the delivery. The count-confirmation transaction would need a documented ordering rule and a preview that makes the physical-count cut-off unambiguous.

No existing receipt should be retroactively converted into this queue, and this proposal must receive its own concurrency, recovery, and emulator/browser test plan before implementation.
