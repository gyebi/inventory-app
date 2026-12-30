# Staging coordinated-checkout acceptance

This is a staging-only acceptance run for `jyaano-staging`. It must never be
run against `inventory-app-19d04` or use production staff, stock, payments, or
printers.

## Test products

Create these disposable products in staging under a `QA Coordinated Checkout`
category. The labels are intentional: the three routes must be present in one
customer basket.

| Product | Setup | Starting stock | Sale price |
| --- | --- | ---: | ---: |
| `QA-CC Legacy Can` | Normal verified legacy product, `Can` base unit | 20 | GHS 2.00 |
| `QA-CC Opening Bottle` | Approved Opening Stock product, status `unverified`, `Bottle` base unit | 0 | GHS 5.00 |
| `QA-CC Provisional Box` | Unconfigured zero-stock product; enter provisional `Box`, base sale unit | 0 | GHS 4.00 |

Give the legacy item a received batch of 20 and an approved selling price.
Do not enable `settings/secureSales`; coordinated checkout is a legacy-mode
rehearsal. Use a staging-only Sales cashier and a separate staging test printer.

## Deploy the tested revision

From the checked-out reviewed commit, set `FIREBASE_STAGING_PROJECT_ID` to
`jyaano-staging`, verify the staging env files, then deploy Functions and
Hosting from that exact commit:

```bash
npm --prefix functions run lint
npm run test:basket-review-browser
JYAANO_DEPLOYMENT_ENV=emulator GCLOUD_PROJECT=demo-jyaano \
  FUNCTIONS_ALLOWED_ORIGINS=http://127.0.0.1:5173 \
  firebase emulators:exec --project demo-jyaano --only auth,firestore,functions \
  "npm run coordinated-basket:emulator"

npm run deploy:staging:functions
npm run deploy:staging:hosting
```

Rules changed with this revision to keep cancellation evidence server-only, so
deploy them in the same staging change window:

```bash
npm run deploy:staging:firestore
```

No production command is part of this procedure.

## Cashier acceptance

For each payment type, add the lines in this deliberately mixed order:

1. `QA-CC Provisional Box` × 3 at GHS 4.00.
2. `QA-CC Legacy Can` × 1 at GHS 2.00.
3. `QA-CC Opening Bottle` × 2 at GHS 5.00.

The customer total is GHS 24.00 before any configured tax effect. Verify the
confirmation displays one combined server total and no sale has appeared yet.

- Cash: enter GHS 25.00 cash; confirm, then print the single receipt. It must
  list the lines in Box, Can, Bottle order and show the GHS 1.00 change.
- MoMo: start a fresh three-line basket, choose MoMo before Review, confirm the
  displayed final amount, complete, and print.
- Cash + MoMo: start a fresh basket, choose Cash + MoMo before Review, enter

  GHS 10.00 MoMo and enough cash for the displayed balance, complete, and
  print.

After each sale, refresh the POS then reopen Record Sale. Use **Open receipt
again** to confirm the completed receipt is recoverable without another sale.
Check Inventory: only `QA-CC Legacy Can` decreases by one per completed basket
(20 to 19, then 18, then 17). Opening and provisional lines follow their
existing opening-stock rules and must not create an extra legacy deduction.

## Recovery and cancellation

1. Start another mixed basket and stop at the confirmation screen. Refresh;
   the same cart and payment method must return in its original Box, Can,
   Bottle order. Complete it once, then repeat Confirm/refresh if needed: only
   one component sale per route may exist.
2. Use browser devtools offline mode immediately after **Confirm & complete**,
   reconnect, reopen Record Sale as the same cashier, and resume. Verify one
   receipt and one inventory deduction only.
3. Start a basket but do not confirm. Choose **Cancel saved checkout**, confirm
   that no customer payment remains outstanding, then verify no inventory
   changed. The cancelled attempt must not resume.
4. In two tabs as the same cashier, race **Confirm & complete** against
   **Cancel saved checkout** on a fresh quoted basket. Exactly one outcome is
   allowed: cancellation with no sale/deduction, or a resumable/completed
   checkout. Do not start a replacement basket if the POS reports an uncertain
   outcome.

Record the attempt IDs, printed receipts, before/after legacy stock values, and
the cancellation result in the staging test log. Production remains unchanged
until code review and explicit approval.
