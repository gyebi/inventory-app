# Inclusive pricing basis (calculation version 2)

Tax settings now have an explicit `pricingBasis`: `exclusive` (the compatibility
default) or `inclusive`. Missing fields on old settings and old sales always
mean the released exclusive behaviour. Saving the Tax Settings form is the
only activation mechanism; no hosted document is migrated automatically.

For a new inclusive quote, individual, bulk and provisional entered prices are
gross. The payable amount is the sum of `unitPricePesewas * quantity`. The
calculator derives `net = floor(gross * 10000 / (10000 + VAT + NHIL +
GETFund basis points))`. Its remaining pesewas are allocated across VAT, NHIL,
and GETFund by largest fractional remainder; ties are consistently VAT, NHIL,
then GETFund. Consequently net plus all component taxes equals gross exactly,
including one-pesewa sales. Withholding is snapshotted, but remains outside the
customer-payable tax total just as it was in the exclusive calculation.

Each new callable sale records `pricingCalculationVersion`, `pricingBasis`,
gross/net pesewas, tax components and the settings snapshot. Receipts render
saved values only; they never re-price historical documents from current
settings. Revenue reports should use `netAmount` (or `subtotalAmount`) when
available, not `grossAmount`; documents without those fields retain their
historical values. The product-grouped report intentionally shows its saved
line totals as **Gross collections (including tax)**, including its printed
aggregate; it does not relabel that value as net revenue or recalculate older
documents. There is currently no separate CSV/download report export path;
the printable report uses the same explicit heading.

Rollout requires Functions before Hosting. Older browser sessions continue to
send their old quote contracts and get exclusive results until refreshed. After
both versions are live, an authorised user can explicitly select Tax inclusive
in Tax Settings.

## Stage 2 status

Atomic mixed checkout is **not implemented**. Existing legacy mixed-cart
guards and restrictions remain in place, including the separation of verified,
approved-but-uncounted, and provisional checkout paths. Secure-v2 restrictions
and inventory modes are unchanged. No ledger documents, migration, backfill,
cutover, or permission change is part of this stage.
