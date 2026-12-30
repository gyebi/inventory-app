import assert from "node:assert/strict";
import { test } from "node:test";
import provenance from "../functions/shared/legacyInventoryProvenance.cjs";

const productId = "wine";
const openingBatch = { id: "OR-count", baseQuantity: 60, inventoryStatus: "active" };
const historicalReceipt = { id: "receipt-103", productId, batchId: "legacy-103", quantityReceived: 103 };
const audit = {
  productId,
  status: "confirmed",
  receiptQuantitiesAddedToBalance: false,
  physicalCountInferredFromCatalog: false,
  receiptDecisions: [{ receiptId: "receipt-103", includedInAudit: true }]
};
const setup = { status: "verified", reconciliationId: "reconciliation-1" };
const balance = { productId, reconciliation: true, batches: [openingBatch] };

test("reconciled legacy inventory keeps a historical receipt out of the 60 less 9 active balance", () => {
  const sources = provenance.deriveLegacyInventorySources({
    productId, receipts: [historicalReceipt], openingBalance: balance,
    reconciliation: audit, openingSetup: setup
  });
  assert.deepEqual(sources.issues, []);
  assert.equal(sources.activeReceipts.length, 0);
  assert.deepEqual(sources.historicalReceipts.map((entry) => entry.id), ["receipt-103"]);
  assert.deepEqual(sources.openingBatches, [openingBatch]);
  const postSaleQuantity = sources.openingBatches.reduce((sum, entry) => sum + entry.baseQuantity, 0) - 9;
  assert.equal(postSaleQuantity, 51);
  assert.equal(Math.floor(postSaleQuantity / 12), 4);
  assert.equal(postSaleQuantity % 12, 3);
});

test("only a matching server-approved post-reconciliation delivery adds an active receipt once", () => {
  const delivery = {
    id: "request-24", requestId: "request-24", productId, batchId: "ORB-request-24",
    quantityReceived: 24, openingStockReceiptApproval: true, status: "approved"
  };
  const sources = provenance.deriveLegacyInventorySources({
    productId, receipts: [historicalReceipt, delivery], openingBalance: balance,
    reconciliation: audit, openingSetup: setup,
    receiptRequests: [{ id: "request-24", productId, batchId: "ORB-request-24", quantityReceived: 24, status: "approved" }]
  });
  assert.deepEqual(sources.issues, []);
  assert.deepEqual(sources.activeReceipts.map((entry) => entry.id), ["request-24"]);
  assert.equal(sources.openingBatches[0].baseQuantity + sources.activeReceipts[0].quantityReceived, 84);

  const countedAgain = provenance.deriveLegacyInventorySources({
    productId, receipts: [historicalReceipt, delivery], openingBalance: balance,
    reconciliation: { ...audit, receiptDecisions: [...audit.receiptDecisions, { receiptId: "request-24", includedInAudit: true }] },
    openingSetup: setup,
    receiptRequests: [{ id: "request-24", productId, batchId: "ORB-request-24", quantityReceived: 24, status: "approved" }]
  });
  assert.equal(countedAgain.activeReceipts.length, 0, "an ID explicitly included in the count cannot be added again");
  assert.equal(countedAgain.historicalReceipts.length, 2);
});

test("unproven receipts after reconciliation are surfaced and never guessed into stock", () => {
  const sources = provenance.deriveLegacyInventorySources({
    productId,
    receipts: [historicalReceipt, { id: "ambiguous", productId, batchId: "unknown", quantityReceived: 7 }],
    openingBalance: balance, reconciliation: audit, openingSetup: setup
  });
  assert.equal(sources.activeReceipts.length, 0);
  assert.deepEqual(sources.unresolvedReceipts.map((entry) => entry.id), ["ambiguous"]);
  assert.equal(sources.issues.some((issue) => issue.code === "unresolved_reconciled_receipt"), true);
});

test("ordinary legacy and authoritative-v2 callers retain their existing source model", () => {
  const normal = provenance.deriveLegacyInventorySources({
    productId, receipts: [historicalReceipt], openingBalance: { productId, reconciliation: false, batches: [] }
  });
  assert.deepEqual(normal.activeReceipts.map((entry) => entry.id), ["receipt-103"]);
  assert.equal(normal.historicalReceipts.length, 0);
});


test("historical movement timing is conservative at the reconciliation boundary", () => {
  const reconciliation = {
    status: "confirmed",
    reconciledAt: "2026-01-03T12:00:00.000Z"
  };
  const check = (movement) =>
    provenance.isSupersededHistoricalAllocation(movement, reconciliation);

  assert.equal(check({ createdAt: "2026-01-02T12:00:00.000Z" }), true);
  assert.equal(check({ committedAt: "2026-01-04T12:00:00.000Z" }), false);
  assert.equal(check({ committedAt: reconciliation.reconciledAt }), false);
  assert.equal(check({}), false);
  assert.equal(check({ createdAt: "invalid" }), false);
  assert.equal(check({ createdAt: "2026-01-02T12:00:00" }), false,
    "timezone-free values cannot establish the boundary");

  assert.equal(check({
    createdAt: "2026-01-02T12:00:00.000Z",
    serverCreatedAt: { toMillis: () => Date.parse("2026-01-04T12:00:00.000Z") }
  }), false, "server creation time takes precedence over a backdated field");

  assert.equal(check({
    createdAt: "2026-01-02T12:00:00.000Z",
    serverCreatedAt: "invalid"
  }), false, "invalid authoritative timing cannot fall back to a convenient date");

  assert.equal(provenance.isSupersededHistoricalAllocation(
    { createdAt: "2026-01-02T12:00:00.000Z" },
    { ...reconciliation, status: "draft" }
  ), false);
});


test("duplicate current batch sources are blocked rather than added twice", () => {
  const delivery = {
    id: "delivery-a", requestId: "request-a",
    productId, batchId: "delivery-batch",
    quantityReceived: 24,
    openingStockReceiptApproval: true, status: "approved"
  };
  const receiptRequests = [{
    id: "request-a", productId, batchId: "delivery-batch",
    quantityReceived: 24, status: "approved"
  }];
  const derive = (receipts, openingBalance = balance) =>
    provenance.deriveLegacyInventorySources({
      productId, receipts: [historicalReceipt, ...receipts],
      openingBalance, reconciliation: audit,
      openingSetup: setup, receiptRequests
    });

  const duplicate = derive([
    delivery, { ...delivery, id: "delivery-b" }
  ]);
  assert.equal(duplicate.activeReceipts.length, 0);
  assert.equal(duplicate.unresolvedReceipts.length, 2);
  assert.equal(duplicate.issues.some(
    (issue) => issue.code === "duplicate_current_stock_source"
  ), true);

  const overlap = derive([delivery], {
    ...balance,
    batches: [{ id: "delivery-batch", baseQuantity: 60 }]
  });
  assert.equal(overlap.activeReceipts.length, 0);
  assert.equal(overlap.openingBatches.length, 0);
  assert.equal(overlap.issues.some(
    (issue) => issue.code === "duplicate_current_stock_source"
  ), true);

  const normal = derive([delivery]);
  assert.deepEqual(normal.issues, []);
  assert.equal(normal.activeReceipts.length, 1);
  assert.equal(normal.openingBatches.length, 1);
});
