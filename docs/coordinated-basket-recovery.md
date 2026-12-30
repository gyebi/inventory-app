
# Coordinated mixed-basket recovery

`coordinated-basket-receipt/v1` is a legacy-mode checkout coordinator, not a sale and not a stock ledger. It creates one saved component sale per existing path: verified legacy first, then approved-but-uncounted, then provisional. The customer receipt is display-only and references those sales.

## Cashier recovery

If processing is interrupted, reopen **Record Sale** while signed in as the same cashier. The saved basket remains locked and reports the amount already saved and the amount remaining. Select **Review & complete sale** and retry only that saved basket. Do not make a new basket, change payment, or remove completed items. A complete customer receipt is available only after every component has been confirmed; the completed receipt can be reopened from POS on the same browser.

Same-cashier support may call the owner-scoped discovery callable from a replacement device; no manager or cross-cashier takeover is authorized. Browser success messages are not proof: the coordinator resolves components by reading their saved sale records.

## Cancel before submission

POS exposes **Cancel saved checkout** only while the server says no component
submission has started. It records an immutable `purchaseAttemptCancellations`
entry and permanently fences submission for that attempt. Use it only if the
customer was not charged, or the cashier has already returned the full payment.

Once submission starts, a component is partial, or an outcome is uncertain,
cancel is intentionally unavailable. Do not clear browser storage or create a
replacement sale: resume the owner-scoped attempt instead.

## Abandoned partial purchase

Do not delete, reverse, or silently cancel it. Record the coordinator attempt ID, cashier, time, payment evidence, and the listed component sale IDs in the incident log. The original cashier signs in, opens the saved attempt, and either resumes only its unfinished component or escalates it to finance/operations for a separate documented customer/payment resolution. Completed component sales remain normal sales and are never automatically reversed.

## Retention and deployment

Unresolved records have no expiry. Do not enable Firestore TTL. Completed `purchaseAttempts` metadata may be manually purged after 90 days only after retaining the durable component sales and request/idempotency evidence (`legacySaleRequests`, existing opening/provisional request collections) plus durable cancellation records. Deploy Functions and Firestore rules first, then Hosting. In staging: test all three group types, disconnect after each component, retry from a second same-user session, test duplicate confirmation, quote changes, and all printer adapters. Confirm report totals equal only component sales.
