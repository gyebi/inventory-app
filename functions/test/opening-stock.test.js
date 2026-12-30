"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createOpeningStockService } =
  require("../services/openingStockService");

class FakeHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fixture(overrides = {}) {
  const documents = new Map(Object.entries({
    "users/admin": { role: "admin", active: true },
    "users/manager": { role: "manager", active: true },
    "users/sales": { role: "sales", active: true },
    "settings/secureSales": { enabled: false },
    "settings/tax": { enabled: false, taxMode: "exempt" },
    "products/water": { name: "Water", quantity: 0, active: true },
    ...overrides
  }));
  const transactionReads = [];

  const db = {
    collection(name) {
      const makeRef = (path) => ({ path, collection(child) { return { doc(id) { return makeRef(`${path}/${child}/${id}`); } }; } });
      return {
        doc(id) { return makeRef(`${name}/${id}`); },
        where(field, operator, value) {
          return { collection: name, field, operator, value, limitCount: 1, limit(count) { this.limitCount = count; return this; } };
        }
      };
    },
    async runTransaction(callback) {
      const writes = [];
      const result = await callback({
        async get(ref) {
          if (ref?.path) transactionReads.push(ref.path);
          if (ref && typeof ref.collection === "string") {
            const docs = [...documents.entries()]
              .filter(([path, value]) => path.startsWith(`${ref.collection}/`) && path.split("/").length === 2 && ref.operator === "==" && value?.[ref.field] === ref.value)
              .slice(0, ref.limitCount || 1)
              .map(([path, value]) => ({ ref: { path }, exists: true, data: () => structuredClone(value) }));
            return { empty: docs.length === 0, docs };
          }
          const value = documents.get(ref.path);
          return {
            ref,
            exists: value !== undefined,
            data: () => structuredClone(value)
          };
        },
        set(ref, value) {
          writes.push([ref.path, structuredClone(value)]);
        },
        update(ref, value) {
          const previous = documents.get(ref.path);
          if (previous === undefined) throw new Error(`Missing document ${ref.path}`);
          writes.push([ref.path, { ...structuredClone(previous), ...structuredClone(value) }]);
        }
      });
      for (const [path, value] of writes) documents.set(path, value);
      return result;
    }
  };

  const api = createOpeningStockService({
    db,
    FieldValue: { serverTimestamp: () => "<server-timestamp>" },
    HttpsError: FakeHttpsError
  });

  return { api, documents, transactionReads };
}

const payload = () => ({
  productId: "water",
  baseUnit: "Bottle",
  bulkUnit: "Carton",
  unitsPerBulk: 12,
  basePricePesewas: 300,
  bulkPricePesewas: 3200,
  expectedRevision: 0,
  confirmUncounted: true
});

const request = (data = payload(), uid = "admin") => ({
  auth: { uid }, data
});

const reconciliationPayload = (changes = {}) => ({
  productId: "water",
  expectedSetupRevision: 1,
  expectedProductQuantity: 60,
  packaging: { baseUnit: "Bottle", bulkEnabled: true, bulkUnit: "Carton", unitsPerBulk: 12 },
  physicalBaseQuantity: 41,
  receiptDecisions: [{ receiptId: "legacy-receipt", includedInAudit: true }],
  explanation: "Shelf count after discovering a legacy receipt conflict.",
  ...changes
});

const rejectsCode = (work, code) =>
  assert.rejects(work, (error) =>
    error instanceof FakeHttpsError && error.code === code);

test("Admin setup preserves product stock, prices and tax settings", async () => {
  const { api, documents } = fixture();
  const beforeProduct = structuredClone(documents.get("products/water"));
  const beforeTax = structuredClone(documents.get("settings/tax"));

  const result = await api.configureProduct(request());

  assert.deepEqual(documents.get("products/water"), beforeProduct);
  assert.deepEqual(documents.get("settings/tax"), beforeTax);
  assert.equal(result.setup.status, "unverified");
  assert.equal(result.setup.unitsPerBulk, 12);
  assert.equal(result.setup.bulkPricePesewas, 3200);
  assert.equal(result.setup.revision, 1);
  assert.equal(JSON.stringify(result).includes("<server-timestamp>"), false);
  assert.equal(documents.size, 7);
});

test("unauthenticated, sales and inactive Admin callers cannot configure", async () => {
  const { api, documents } = fixture();
  await rejectsCode(
    () => api.configureProduct({ data: payload() }), "unauthenticated"
  );
  await rejectsCode(
    () => api.configureProduct(request(payload(), "sales")),
    "permission-denied"
  );
  documents.set("users/admin", { role: "admin", active: false });
  await rejectsCode(() => api.configureProduct(request()), "permission-denied");
  assert.equal(documents.has("openingStockProducts/water"), false);
});

test("invalid packaging, prices, confirmation and unsupported fields reject", async () => {
  for (const change of [
    { unitsPerBulk: 0 },
    { unitsPerBulk: 1.5 },
    { basePricePesewas: 0 },
    { bulkPricePesewas: Number.MAX_SAFE_INTEGER },
    { baseUnit: "" },
    { bulkUnit: "Bottle", unitsPerBulk: 12 },
    { quantity: 999 }
  ]) {
    const { api, documents } = fixture();
    await rejectsCode(
      () => api.configureProduct(request({ ...payload(), ...change })),
      "invalid-argument"
    );
    assert.equal(documents.has("openingStockProducts/water"), false);
  }
  const { api } = fixture();
  await rejectsCode(
    () => api.configureProduct(request({
      ...payload(), confirmUncounted: false
    })),
    "failed-precondition"
  );
});

test("recorded stock, v2, secure mode and missing tax setup remain protected", async () => {
  for (const overrides of [
    { "products/water": { active: true } },
    { "products/water": { quantity: 10 } },
    { "products/water": { quantity: 0, sellableQuantity: 2 } },
    { "products/water": { quantity: 0, inventorySchemaVersion: 2 } },
    { "products/water": { quantity: 0, active: false } },
    { "settings/secureSales": { enabled: true } }
  ]) {
    const { api, documents } = fixture(overrides);
    await rejectsCode(() => api.configureProduct(request()), "failed-precondition");
    assert.equal(documents.has("openingStockProducts/water"), false);
  }
  const { api, documents } = fixture();
  documents.delete("settings/tax");
  await rejectsCode(() => api.configureProduct(request()), "failed-precondition");
});

test("Admin reconciliation uses only the physical count and audits legacy receipt decisions", async () => {
  const { api, documents } = fixture({
    "products/water": { name: "Water", quantity: 60, active: true },
    "stockReceipts/legacy-receipt": { productId: "water", quantityReceived: 60, invoiceNumber: "INV-OLD" },
    "sales/legacy-sale": { productId: "water", openingStock: true, actualQtySold: 9 }
  });
  // This setup predates the receiving guard; configuration itself must still
  // remain unable to replace an already-recorded balance.
  documents.set("openingStockProducts/water", {
    productId: "water", status: "unverified", revision: 1,
    baseUnit: "Bottle", bulkEnabled: true, bulkUnit: "Carton", unitsPerBulk: 12,
    basePricePesewas: 300, bulkPricePesewas: 3200
  });
  const preview = await api.previewReconciliation(request(reconciliationPayload()));
  assert.equal(preview.committed, false);
  assert.equal(preview.before.recordedProductQuantity, 60);
  assert.equal(preview.after.verifiedCurrentBalance, 41);
  assert.equal(preview.receiptDecisions[0].recordedBaseQuantity, 60);
  assert.equal(preview.anomalySummary.salesAreNotProofOfPhysicalMovement, true);

  const confirmed = await api.confirmReconciliation(request(reconciliationPayload({
    idempotencyKey: "reconcile-water-legacy-0001", expectedPreviewFingerprint: preview.previewFingerprint
  })));
  assert.equal(confirmed.committed, true);
  assert.equal(documents.get("products/water").quantity, 41);
  assert.equal(documents.get("openingStockProducts/water").status, "verified");
  assert.equal(documents.get("openingStockBalances/water").totalBaseQuantity, 41);
  assert.equal(documents.get("openingStockBalances/water").batches[0].baseQuantity, 41);
  const audit = documents.get("openingStockReconciliations/water");
  assert.equal(audit.receiptQuantitiesAddedToBalance, false);
  assert.equal(audit.physicalCountInferredFromCatalog, false);
  assert.deepEqual(audit.sourceBoundary.supersededReceiptIds, ["legacy-receipt"]);
  assert.equal(audit.sourceBoundary.reconciliationRequestId, documents.get("openingStockProducts/water").reconciliationId);
  assert.equal(audit.anomalySummary.saleRecords, 1);
  assert.equal(documents.get("stockReceipts/legacy-receipt").quantityReceived, 60);
  assert.equal(documents.get("sales/legacy-sale").actualQtySold, 9);
});

test("reconciliation rejects non-Admins, stale records, missing receipt decisions and duplicate confirmations", async () => {
  const { api, documents } = fixture({
    "products/water": { name: "Water", quantity: 60, active: true },
    "stockReceipts/legacy-receipt": { productId: "water", quantityReceived: 60 }
  });
  documents.set("openingStockProducts/water", {
    productId: "water", status: "unverified", revision: 1,
    baseUnit: "Bottle", bulkEnabled: true, bulkUnit: "Carton", unitsPerBulk: 12,
    basePricePesewas: 300, bulkPricePesewas: 3200
  });
  await rejectsCode(() => api.previewReconciliation(request(reconciliationPayload(), "sales")), "permission-denied");
  await rejectsCode(() => api.previewReconciliation(request(reconciliationPayload({ receiptDecisions: [] }))), "aborted");
  await rejectsCode(() => api.previewReconciliation(request(reconciliationPayload({ expectedProductQuantity: 59 }))), "aborted");
  const preview = await api.previewReconciliation(request(reconciliationPayload()));
  const confirmation = reconciliationPayload({ idempotencyKey: "reconcile-water-legacy-0002", expectedPreviewFingerprint: preview.previewFingerprint });
  const first = await api.confirmReconciliation(request(confirmation));
  const retry = await api.confirmReconciliation(request(confirmation));
  assert.deepEqual(retry, first);
  await rejectsCode(() => api.confirmReconciliation(request({ ...confirmation, physicalBaseQuantity: 42 })), "already-exists");
});

test("stale edits reject and details lock after sales or counting starts", async () => {
  const { api, documents } = fixture();
  await api.configureProduct(request());
  await rejectsCode(() => api.configureProduct(request()), "aborted");

  await api.configureProduct(request({
    ...payload(), expectedRevision: 1, bulkPricePesewas: 3300
  }));

  const saved = documents.get("openingStockProducts/water");
  assert.equal(saved.revision, 2);

  for (const change of [
    { salesStarted: true },
    { status: "counting" },
    { status: "verified" }
  ]) {
    documents.set("openingStockProducts/water", { ...saved, ...change });
    await rejectsCode(
      () => api.configureProduct(request({
        ...payload(), expectedRevision: 2
      })),
      "failed-precondition"
    );
  }
});


const quoteRequest = (items, uid = "sales") => request({
  items,
  paymentMethod: "cash"
}, uid);

test("opening-stock quote calculates approved prices and taxes without writes", async () => {
  const { api, documents } = fixture({
    "settings/tax": {
      enabled: true, taxMode: "standard",
      vatRate: 15, nhilRate: 2.5, getfundRate: 2.5,
      withholdingVatRate: 7
    }
  });
  await api.configureProduct(request());
  const before = structuredClone([...documents.entries()]);

  const result = await api.quoteSale(quoteRequest([
    { productId: "water", quantity: 2, unit: "bulk" },
    { productId: "water", quantity: 3, unit: "base" }
  ]));

  assert.equal(result.sale.subtotalPesewas, 7300);
  assert.equal(result.sale.totalAmountPesewas, 8761);
  assert.equal(result.sale.items[0].unit, "Carton");
  assert.equal(result.sale.items[0].actualQtySold, 24);
  assert.equal(result.sale.items[1].unit, "Bottle");
  assert.equal(result.sale.items[1].actualQtySold, 3);
  assert.equal(result.sale.profit, null);
  assert.equal(result.sale.costStatus, "unknown");
  assert.deepEqual(result.sale.items[0].batchAllocations, []);
  assert.deepEqual([...documents.entries()], before);
});

test("approved and provisional opening quotes preserve inclusive gross snapshots", async () => {
  const { api, documents } = fixture({
    "settings/tax": { enabled: true, taxMode: "standard", vatRate: 15, nhilRate: 2.5, getfundRate: 2.5, withholdingVatRate: 7, pricingBasis: "inclusive" }
  });
  await api.configureProduct(request());
  const approved = await api.quoteSale(quoteRequest([{ productId: "water", quantity: 1, unit: "base" }]));
  assert.equal(approved.sale.totalAmountPesewas, 300);
  assert.equal(approved.sale.netAmountPesewas + Math.round(approved.sale.taxBreakdown.taxAmount * 100), 300);
  assert.equal(approved.sale.pricingBasis, "inclusive");
  const approvedCommit = await api.submitSale(request({
    idempotencyKey: "inclusive-opening-sale-001", items: [{ productId: "water", quantity: 1, unit: "base" }],
    paymentMethod: "cash", expectedQuoteFingerprint: approved.quoteFingerprint
  }, "sales"));
  assert.equal(documents.get(`sales/${approvedCommit.saleId}`).grossAmountPesewas, 300);

  // Use a separate unconfigured product so authoritative classification still
  // exercises the provisional path rather than client-supplied source labels.
  documents.set("products/provisional-water", { name: "Provisional water", quantity: 0, active: true });
  const provisional = await api.quoteProvisionalSale(provisionalRequest({
    items: [{ productId: "provisional-water", quantity: 1, details: provisionalDetails(), expectedRevision: 0 }], paymentMethod: "cash"
  }));
  assert.equal(provisional.sale.totalAmountPesewas, 300);
  assert.equal(provisional.sale.netAmountPesewas + Math.round(provisional.sale.taxBreakdown.taxAmount * 100), 300);
  assert.equal(provisional.sale.pricingBasis, "inclusive");
  const provisionalCommit = await api.submitProvisionalSale(provisionalRequest({
    idempotencyKey: "inclusive-provisional-sale-001", items: [{ productId: "provisional-water", quantity: 1, details: provisionalDetails(), expectedRevision: 0 }],
    paymentMethod: "cash", expectedQuoteFingerprint: provisional.quoteFingerprint
  }));
  assert.equal(documents.get(`sales/${provisionalCommit.saleId}`).grossAmountPesewas, 300);
});

test("opening-stock quote fingerprint is stable and detects setup and tax changes", async () => {
  const { api, documents } = fixture();
  await api.configureProduct(request());
  const input = quoteRequest([
    { productId: "water", quantity: 1, unit: "bulk" }
  ]);

  const first = await api.quoteSale(input);
  const repeated = await api.quoteSale(input);
  assert.match(first.quoteFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(repeated.quoteFingerprint, first.quoteFingerprint);

  await api.configureProduct(request({
    ...payload(), expectedRevision: 1, bulkPricePesewas: 3500
  }));
  const repriced = await api.quoteSale(input);
  assert.notEqual(repriced.quoteFingerprint, first.quoteFingerprint);

  documents.set("settings/tax", {
    enabled: true, taxMode: "standard",
    vatRate: 10, nhilRate: 0, getfundRate: 0,
    withholdingVatRate: 0
  });
  const retaxed = await api.quoteSale(input);
  assert.notEqual(retaxed.quoteFingerprint, repriced.quoteFingerprint);
  assert.equal(retaxed.sale.totalAmountPesewas, 3850);
});

test("opening-stock quotes require an authorized active cashier and explicit setup", async () => {
  const { api, documents } = fixture();
  const input = [{ productId: "water", quantity: 1, unit: "base" }];

  await rejectsCode(() => api.quoteSale(quoteRequest(input)), "failed-precondition");
  await api.configureProduct(request());

  await rejectsCode(
    () => api.quoteSale({ data: quoteRequest(input).data }),
    "unauthenticated"
  );
  documents.set("users/keeper", { role: "storekeeper", active: true });
  await rejectsCode(
    () => api.quoteSale(quoteRequest(input, "keeper")),
    "permission-denied"
  );
  documents.set("users/sales", { role: "sales", active: false });
  await rejectsCode(
    () => api.quoteSale(quoteRequest(input)), "permission-denied"
  );
});

test("opening-stock quote rejects tampering and invalid or duplicate quantities", async () => {
  const { api } = fixture();
  await api.configureProduct(request());
  const line = { productId: "water", quantity: 1, unit: "base" };

  for (const items of [
    [],
    [{ ...line, quantity: 0 }],
    [{ ...line, quantity: 1.5 }],
    [{ ...line, quantity: 1000001 }],
    [{ ...line, unit: "crate" }],
    [{ ...line, unitPricePesewas: 1 }],
    [line, line],
    Array.from({ length: 21 }, () => line)
  ]) {
    await rejectsCode(
      () => api.quoteSale(quoteRequest(items)), "invalid-argument"
    );
  }

  await rejectsCode(
    () => api.quoteSale(request({
      items: [line], paymentMethod: "cash", totalAmount: 1
    }, "sales")),
    "invalid-argument"
  );
});

test("counting, verified, v2 and newly stocked products cannot receive opening-stock quotes", async () => {
  const { api, documents } = fixture();
  await api.configureProduct(request());
  const setup = structuredClone(documents.get("openingStockProducts/water"));
  const product = structuredClone(documents.get("products/water"));
  const input = quoteRequest([
    { productId: "water", quantity: 1, unit: "base" }
  ]);

  for (const status of ["counting", "verified"]) {
    documents.set("openingStockProducts/water", { ...setup, status });
    await rejectsCode(() => api.quoteSale(input), "failed-precondition");
  }

  documents.set("openingStockProducts/water", setup);
  for (const change of [
    { inventorySchemaVersion: 2 },
    { quantity: 5 },
    { sellableQuantity: 5 },
    { active: false }
  ]) {
    documents.set("products/water", { ...product, ...change });
    await rejectsCode(() => api.quoteSale(input), "failed-precondition");
  }
});

test("opening-stock submission is immutable, idempotent, tax-priced, and does not deduct stock", async () => {
  const { api, documents } = fixture({
    "settings/tax": { enabled: true, taxMode: "standard", vatRate: 15, nhilRate: 2.5, getfundRate: 2.5, withholdingVatRate: 7 }
  });
  await api.configureProduct(request());
  const quote = await api.quoteSale(quoteRequest([{ productId: "water", quantity: 2, unit: "bulk" }]));
  const saleRequest = request({
    idempotencyKey: "opening-submit-retry-0001",
    items: [{ productId: "water", quantity: 2, unit: "bulk" }],
    paymentMethod: "cash",
    expectedQuoteFingerprint: quote.quoteFingerprint
  }, "sales");
  const first = await api.submitSale(saleRequest);
  const retry = await api.submitSale(saleRequest);
  assert.deepEqual(retry, first);
  assert.equal(documents.get("products/water").quantity, 0);
  const sale = documents.get(`sales/${first.saleId}`);
  assert.equal(sale.openingStock, true);
  assert.equal(sale.stockEffect, "unverified");
  assert.equal(sale.profit, null);
  assert.equal(sale.items[0].actualQtySold, 24);
  assert.equal(sale.taxBreakdown.totalAmount, sale.totalAmount);
  assert.equal(documents.get("openingStockProducts/water").salesStarted, true);
  await rejectsCode(() => api.submitSale(request({ ...saleRequest.data, items: [{ productId: "water", quantity: 3, unit: "bulk" }] }, "sales")), "already-exists");
});

test("stale opening-stock confirmation and inactive cashiers cannot submit", async () => {
  const { api, documents } = fixture();
  await api.configureProduct(request());
  const quote = await api.quoteSale(quoteRequest([{ productId: "water", quantity: 1, unit: "base" }]));
  documents.set("settings/tax", { enabled: true, taxMode: "standard", vatRate: 10, nhilRate: 0, getfundRate: 0, withholdingVatRate: 0 });
  await rejectsCode(() => api.submitSale(request({ idempotencyKey: "opening-stale-quote-001", items: [{ productId: "water", quantity: 1, unit: "base" }], paymentMethod: "cash", expectedQuoteFingerprint: quote.quoteFingerprint }, "sales")), "failed-precondition");
  documents.set("users/sales", { role: "sales", active: false });
  await rejectsCode(() => api.submitSale(request({ idempotencyKey: "opening-inactive-sale-01", items: [{ productId: "water", quantity: 1, unit: "base" }], paymentMethod: "cash", expectedQuoteFingerprint: quote.quoteFingerprint }, "sales")), "permission-denied");
});

test("count confirmation makes the approved catalog setup final and activates counted batches once", async () => {
  const { api, documents } = fixture({
    "products/water": { name: "Water", quantity: 0, active: true, baseUnit: "Each", bulkUnit: "Each", bulkEnabled: true, unitsPerBulk: 1, packagingNeedsReview: true }
  });
  await api.configureProduct(request());
  const started = await api.startCount(request({ productId: "water", expectedRevision: 1 }));
  assert.equal(documents.get("openingStockProducts/water").status, "counting");
  await rejectsCode(() => api.quoteSale(quoteRequest([{ productId: "water", quantity: 1, unit: "base" }])) , "failed-precondition");
  await api.cancelCount(request({ productId: "water", expectedRevision: started.count.setupRevision }));
  assert.equal(documents.get("openingStockProducts/water").status, "unverified");
  await assert.doesNotReject(() => api.quoteSale(quoteRequest([{ productId: "water", quantity: 1, unit: "base" }])));

  const restarted = await api.startCount(request({ productId: "water", expectedRevision: 3 }));
  const confirmed = await api.confirmCount(request({ productId: "water", expectedRevision: restarted.count.setupRevision, batches: [
    { reference: "Shelf A", baseQuantity: 12 }, { reference: "Shelf B", baseQuantity: 3 }
  ] }));
  assert.equal(confirmed.balance.totalBaseQuantity, 15);
  assert.equal(documents.get("products/water").quantity, 15);
  assert.equal(documents.get("products/water").baseUnit, "Bottle");
  assert.equal(documents.get("products/water").bulkUnit, "Carton");
  assert.equal(documents.get("products/water").bulkEnabled, true);
  assert.equal(documents.get("products/water").unitsPerBulk, 12);
  assert.equal(documents.get("products/water").packagingNeedsReview, false);
  assert.equal(documents.get("products/water").sellingPrice, 3);
  assert.equal(documents.get("products/water").bulkSellingPrice, 32);
  assert.equal(documents.get("openingStockProducts/water").status, "verified");
  assert.equal(documents.get("openingStockBalances/water").batches[0].expiryDate, null);
  assert.equal(documents.get("openingStockBalances/water").costStatus, "unknown");
  await rejectsCode(() => api.confirmCount(request({ productId: "water", expectedRevision: restarted.count.setupRevision, batches: [] })), "aborted");
});

test("invalid persisted opening prices cannot activate a zero-price legacy checkout", async () => {
  const { api, documents } = fixture();
  await api.configureProduct(request());
  const started = await api.startCount(request({ productId: "water", expectedRevision: 1 }));
  documents.set("openingStockProducts/water", {
    ...documents.get("openingStockProducts/water"),
    basePricePesewas: 0
  });

  await rejectsCode(() => api.confirmCount(request({
    productId: "water", expectedRevision: started.count.setupRevision, batches: [{ reference: "Shelf A", baseQuantity: 15 }]
  })), "invalid-argument");
  assert.equal(documents.get("products/water").quantity, 0);
  assert.equal(documents.has("openingStockBalances/water"), false);
});

test("explicit zero opening count activates normal stock control without inventing a purchase", async () => {
  const { api, documents } = fixture();
  await api.configureProduct(request());
  const started = await api.startCount(request({ productId: "water", expectedRevision: 1 }));
  const confirmed = await api.confirmCount(request({ productId: "water", expectedRevision: started.count.setupRevision, batches: [] }));
  assert.equal(confirmed.balance.totalBaseQuantity, 0);
  assert.equal(documents.get("products/water").quantity, 0);
  assert.equal(documents.has("stockReceipts/water"), false);
  assert.equal(documents.get("openingStockBalances/water").batches.length, 0);
});

test("verified opening deliveries stay pending until manager approval and post once", async () => {
  const { api, documents } = fixture();
  await api.configureProduct(request());
  const started = await api.startCount(request({ productId: "water", expectedRevision: 1 }));
  await api.confirmCount(request({ productId: "water", expectedRevision: started.count.setupRevision, batches: [{ reference: "Shelf", baseQuantity: 103 }] }));
  const delivery = {
    idempotencyKey: "verified-opening-delivery-001", productId: "water", bulkQuantity: 2, looseBaseQuantity: 0,
    supplier: "Synthetic Supplier", invoiceNumber: "INV-103", purchaseDate: "2026-12-18T12:00", paymentStatus: "Paid in Full", dueDate: "", notes: "", receivedBy: "Store", totalPurchaseCostPesewas: 36000, additionalExpensesPesewas: 0, expiryDate: ""
  };
  await rejectsCode(() => api.submitVerifiedReceipt(request(delivery, "sales")), "permission-denied");
  const pending = await api.submitVerifiedReceipt(request(delivery));
  assert.equal(documents.get("products/water").quantity, 103, "pending delivery cannot change stock");
  assert.equal(pending.receipt.quantityReceived, 24);
  const replay = await api.submitVerifiedReceipt(request(delivery));
  assert.equal(replay.receipt.id, pending.receipt.id, "same delivery retry is idempotent");
  await rejectsCode(() => api.approveVerifiedReceipt(request({ receiptId: pending.receipt.requestId, expectedRevision: 2 }, "manager")), "aborted");
  const approved = await api.approveVerifiedReceipt(request({ receiptId: pending.receipt.requestId, expectedRevision: 1 }, "manager"));
  assert.equal(approved.receipt.status, "approved");
  assert.equal(documents.get("products/water").quantity, 127);
  await api.approveVerifiedReceipt(request({ receiptId: pending.receipt.requestId, expectedRevision: 1 }, "manager"));
  assert.equal(documents.get("products/water").quantity, 127, "approval retry cannot post twice");
  assert.equal(documents.get(`stockReceipts/${pending.receipt.id}`).openingStockReceiptApproval, true);
});

const provisionalDetails = (overrides = {}) => ({
  baseUnit: "Bottle", saleUnit: "base", unitPricePesewas: 300, ...overrides
});
const approval = (overrides = {}) => ({
  baseUnit: "Bottle", bulkEnabled: true, bulkUnit: "Carton",
  unitsPerBulk: 12, basePricePesewas: 300, bulkPricePesewas: 3200,
  ...overrides
});
const provisionalRequest = (data, uid = "sales") => ({ auth: { uid }, data });
const provisionalQuote = (overrides = {}, uid = "sales") => provisionalRequest({
  items: [{ productId: "water", quantity: 2, details: provisionalDetails(), expectedRevision: 0 }],
  paymentMethod: "cash", ...overrides
}, uid);
const provisionalLine = (overrides = {}) => ({ productId: "water", quantity: 2, details: provisionalDetails(), expectedRevision: 0, ...overrides });

test("eligible unconfigured product commits a base-only provisional sale with immutable tax/payment snapshots", async () => {
  const { api, documents } = fixture({
    "settings/tax": { enabled: true, taxMode: "standard", vatRate: 15, nhilRate: 2.5, getfundRate: 2.5, withholdingVatRate: 7 }
  });
  const eligibility = await api.provisionalEligibility(provisionalRequest({ productId: "water" }));
  assert.equal(eligibility.eligible, true);
  assert.equal(eligibility.contractVersion, 2);
  assert.equal(eligibility.details, null);
  const quote = await api.quoteProvisionalSale(provisionalQuote({ paymentMethod: "mobile_money" }));
  assert.equal(quote.sale.items[0].baseQuantity, 2);
  assert.equal(quote.sale.items[0].unitsPerBulk, null);
  assert.equal(quote.sale.subtotalPesewas, 600);
  const result = await api.submitProvisionalSale(provisionalRequest({ ...provisionalQuote({ paymentMethod: "mobile_money" }).data, idempotencyKey: "provisional-base-retry-001", expectedQuoteFingerprint: quote.quoteFingerprint }));
  const sale = documents.get(`sales/${result.saleId}`);
  assert.equal(sale.provisionalOpeningStock, true);
  assert.equal(sale.paymentMethod, "mobile_money");
  assert.equal(sale.costStatus, "unknown");
  assert.equal(sale.profit, null);
  assert.equal(sale.stockEffect, "unverified");
  assert.equal(documents.get("products/water").quantity, 0);
  assert.equal(documents.get("provisionalOpeningStockProducts/water").revision, 1);
  assert.equal(documents.get("provisionalOpeningStockProducts/water/revisions/1").source, "cashier_sale");
});

test("only an active Admin can authorize explicitly entered provisional unit prices at sale commit", async () => {
  const { api, documents } = fixture({
    "settings/tax": { enabled: true, taxMode: "standard", vatRate: 15, nhilRate: 2.5, getfundRate: 2.5, withholdingVatRate: 7 }
  });
  const productBefore = structuredClone(documents.get("products/water"));
  const packaging = { baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12 };
  const items = [provisionalLine({ quantity: 2, details: { ...packaging, saleUnit: "base", unitPricePesewas: 400 } })];
  const quote = await api.quoteProvisionalSale(provisionalRequest({ items, paymentMethod: "cash" }, "admin"));
  assert.equal(quote.mayAuthorizeEnteredPrices, true);
  assert.equal(documents.has("provisionalOpeningStockProducts/water"), false, "a quote must not create setup or authorization state");
  const payload = { items, paymentMethod: "cash", idempotencyKey: "admin-price-auth-retry-001",
    expectedQuoteFingerprint: quote.quoteFingerprint, authorizeEnteredPrices: true };
  const first = await api.submitProvisionalSale(provisionalRequest(payload, "admin"));
  assert.deepEqual(await api.submitProvisionalSale(provisionalRequest(payload, "admin")), first, "the stable retry must recover the original authorization and sale");
  const sale = documents.get(`sales/${first.saleId}`);
  assert.equal(sale.priceAuthorizations.length, 1);
  assert.deepEqual(sale.priceAuthorizations.map((entry) => [entry.saleUnit, entry.unitPricePesewas, entry.setupRevision]), [["base", 400, 1]]);
  assert(sale.priceAuthorizations.every((entry) => entry.authorizedBy.uid === "admin" && typeof entry.authorizedAt === "string"));
  assert.equal(documents.get(`provisionalOpeningStockProducts/water/priceAuthorizations/${first.saleId}-base`).unitPricePesewas, 400);
  assert.equal(documents.has(`provisionalOpeningStockProducts/water/priceAuthorizations/${first.saleId}-bulk`), false);
  assert.equal(documents.get("provisionalOpeningStockProducts/water").authorizedDetailsByUnit.base.unitPricePesewas, 400);
  assert.equal(documents.get("provisionalOpeningStockProducts/water").authorizedDetailsByUnit.bulk, undefined, "the unentered bulk unit remains unapproved");
  assert.deepEqual(documents.get("products/water"), productBefore, "authorization must not create stock, alter product prices, or deduct uncounted stock");
  assert.equal(documents.has("openingStockProducts/water"), false);
  assert.equal(documents.has("openingStockBalances/water"), false);

  const laterBaseItems = [provisionalLine({ expectedRevision: 1, details: { ...packaging, saleUnit: "base", unitPricePesewas: 400 } })];
  const cashierQuote = await api.quoteProvisionalSale(provisionalRequest({
    items: laterBaseItems, paymentMethod: "cash"
  }, "sales"));
  assert.equal(cashierQuote.mayAuthorizeEnteredPrices, false, "the stored base authorization is reusable without a repeated Admin confirmation");
  const later = await api.submitProvisionalSale(provisionalRequest({
    items: laterBaseItems, paymentMethod: "cash", idempotencyKey: "cashier-authorized-base-reuse-001", expectedQuoteFingerprint: cashierQuote.quoteFingerprint
  }, "sales"));
  assert.equal(documents.get(`sales/${later.saleId}`).priceAuthorizations, undefined);
  assert.equal(documents.get("provisionalOpeningStockProducts/water").authorizedDetailsByUnit.base.unitPricePesewas, 400);
  await rejectsCode(() => api.quoteProvisionalSale(provisionalRequest({
    items: [provisionalLine({ expectedRevision: 1, details: { ...packaging, saleUnit: "base", unitPricePesewas: 401 } })], paymentMethod: "cash"
  }, "sales")), "failed-precondition");

  const unenteredBulkItems = [provisionalLine({ expectedRevision: 1, details: { ...packaging, saleUnit: "bulk", unitPricePesewas: 4300 } })];
  const adminBulkQuote = await api.quoteProvisionalSale(provisionalRequest({ items: unenteredBulkItems, paymentMethod: "cash" }, "admin"));
  assert.equal(adminBulkQuote.mayAuthorizeEnteredPrices, true, "the unentered bulk unit still needs its own explicit authorization");
  assert.equal(documents.get("provisionalOpeningStockProducts/water").authorizedDetailsByUnit.bulk, undefined);
  const cashierBulkQuote = await api.quoteProvisionalSale(provisionalRequest({
    items: unenteredBulkItems, paymentMethod: "cash"
  }, "sales"));
  assert.equal(cashierBulkQuote.mayAuthorizeEnteredPrices, false, "cashiers retain the review-only provisional flow");
  const beforeCashierAttempt = structuredClone([...documents.entries()]);
  await rejectsCode(() => api.submitProvisionalSale(provisionalRequest({
    items: unenteredBulkItems, paymentMethod: "cash",
    idempotencyKey: "cashier-price-auth-denied-001", expectedQuoteFingerprint: cashierBulkQuote.quoteFingerprint, authorizeEnteredPrices: true
  }, "sales")), "permission-denied");
  assert.deepEqual([...documents.entries()], beforeCashierAttempt);

});

test("provisional price authorization rechecks role and opening/count approval changes before an atomic commit", async () => {
  const { api, documents } = fixture();
  const quote = await api.quoteProvisionalSale(provisionalQuote({}, "admin"));
  documents.set("users/admin", { role: "sales", active: true });
  await rejectsCode(() => api.submitProvisionalSale(provisionalRequest({ ...provisionalQuote().data,
    idempotencyKey: "admin-role-changed-price-auth-001", expectedQuoteFingerprint: quote.quoteFingerprint, authorizeEnteredPrices: true
  }, "admin")), "permission-denied");
  assert.equal(documents.has("sales/POSL-"), false);
  assert.equal(documents.has("provisionalOpeningStockProducts/water"), false);

  documents.set("users/admin", { role: "admin", active: true });
  const fresh = await api.quoteProvisionalSale(provisionalQuote({}, "admin"));
  documents.set("openingStockProducts/water", { productId: "water", status: "counting", revision: 1 });
  documents.set("openingStockCounts/water", { productId: "water", status: "counting" });
  await rejectsCode(() => api.submitProvisionalSale(provisionalRequest({ ...provisionalQuote().data,
    idempotencyKey: "admin-count-race-price-auth-001", expectedQuoteFingerprint: fresh.quoteFingerprint, authorizeEnteredPrices: true
  }, "admin")), "failed-precondition");
  assert.equal([...documents.keys()].filter((path) => path.startsWith("sales/")).length, 0);
  assert.equal([...documents.keys()].filter((path) => path.includes("priceAuthorizations/")).length, 0);
});

test("base-only provisional sales may retain known packaging without becoming bulk sales", async () => {
  const { api, documents } = fixture();
  const details = provisionalDetails({ bulkUnit: "Pack", unitsPerBulk: 16 });
  const input = provisionalQuote({ items: [provisionalLine({ quantity: 3, details })] }).data;
  const quote = await api.quoteProvisionalSale(provisionalRequest(input));
  assert.equal(quote.sale.items[0].saleUnit, "base");
  assert.equal(quote.sale.items[0].unit, "Bottle");
  assert.equal(quote.sale.items[0].baseQuantity, 3);
  assert.equal(quote.sale.items[0].unitsPerBulk, 16);
  assert.equal(quote.sale.items[0].unitPricePesewas, 300);
  assert.equal(quote.sale.subtotalPesewas, 900);

  const payload = { ...input, idempotencyKey: "provisional-packaged-base-001", expectedQuoteFingerprint: quote.quoteFingerprint };
  const first = await api.submitProvisionalSale(provisionalRequest(payload));
  assert.deepEqual(await api.submitProvisionalSale(provisionalRequest(payload)), first);
  assert.deepEqual(documents.get(`sales/${first.saleId}`).items[0].bulkUnit, "Pack");
  assert.equal(documents.get(`sales/${first.saleId}`).items[0].actualQtySold, 3);
  assert.equal(documents.get("provisionalOpeningStockProducts/water/revisions/1").details.unitsPerBulk, 16);
});

test("Functions accept the current POS packaged Bottle payload through quote and submit", async () => {
  const { buildProvisionalCartLine } = await import("../../js/services/provisionalSaleContract.mjs");
  const { api, documents } = fixture();
  const line = buildProvisionalCartLine({
    productId: "water", quantity: "3", expectedRevision: 0,
    // This is the frontend form state after selecting Bulk then Base; product
    // packaging remains while the independently chosen Bottle price is used.
    draft: { baseUnit: "Bottle", saleUnit: "base", bulkUnit: "Pack", unitsPerBulk: "16", unitPrice: "3.00" }
  });
  const quote = await api.quoteProvisionalSale(provisionalRequest({ items: [line], paymentMethod: "cash" }));
  assert.equal(quote.sale.items[0].baseQuantity, 3);
  assert.equal(quote.sale.subtotalPesewas, 900);
  const submitted = await api.submitProvisionalSale(provisionalRequest({
    items: [line], paymentMethod: "cash", idempotencyKey: "provisional-current-pos-contract-001",
    expectedQuoteFingerprint: quote.quoteFingerprint
  }));
  assert.equal(documents.get(`sales/${submitted.saleId}`).items[0].unitsPerBulk, 16);
});

test("bulk provisional sales require explicit conversion and revisions remain auditable", async () => {
  const { api, documents } = fixture();
  const bulk = provisionalDetails({ saleUnit: "bulk", bulkUnit: "Carton", unitsPerBulk: 12, unitPricePesewas: 3200 });
  const firstQuote = await api.quoteProvisionalSale(provisionalQuote({ items: [provisionalLine({ quantity: 2, details: bulk })] }));
  assert.equal(firstQuote.sale.items[0].baseQuantity, 24);
  const firstData = provisionalQuote({ items: [provisionalLine({ quantity: 2, details: bulk })] }).data;
  await api.submitProvisionalSale(provisionalRequest({ ...firstData, idempotencyKey: "provisional-bulk-retry-001", expectedQuoteFingerprint: firstQuote.quoteFingerprint }));
  const changed = provisionalDetails({ saleUnit: "bulk", bulkUnit: "Crate", unitsPerBulk: 24, unitPricePesewas: 6500 });
  const secondQuote = await api.quoteProvisionalSale(provisionalQuote({ items: [provisionalLine({ quantity: 1, details: changed, expectedRevision: 1 })], paymentMethod: "card" }));
  await api.submitProvisionalSale(provisionalRequest({ ...provisionalQuote({ items: [provisionalLine({ quantity: 1, details: changed, expectedRevision: 1 })], paymentMethod: "card" }).data, idempotencyKey: "provisional-bulk-retry-002", expectedQuoteFingerprint: secondQuote.quoteFingerprint }));
  assert.equal(documents.get("provisionalOpeningStockProducts/water").revision, 2);
  assert.equal(documents.get("provisionalOpeningStockProducts/water/revisions/1").details.unitsPerBulk, 12);
  assert.equal(documents.get("provisionalOpeningStockProducts/water/revisions/2").details.unitsPerBulk, 24);
  assert.equal(documents.get(`sales/${[...documents.keys()].find((key) => key.startsWith("sales/POSL-") && documents.get(key).paymentMethod === "card").split("/")[1]}`).items[0].baseQuantity, 24);
});

test("one provisional product can sell matching base and bulk lines under one revision", async () => {
  const { api, documents, transactionReads } = fixture();
  const packaging = { baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 16 };
  const items = [
    provisionalLine({ quantity: 3, details: { ...packaging, saleUnit: "bulk", unitPricePesewas: 3200 } }),
    provisionalLine({ quantity: 3, details: { ...packaging, saleUnit: "base", unitPricePesewas: 300 } })
  ];
  const readsBeforeQuote = transactionReads.length;
  const quote = await api.quoteProvisionalSale(provisionalRequest({ items, paymentMethod: "cash" }));
  assert.equal(quote.sale.items.length, 2);
  assert.equal(quote.sale.subtotalPesewas, 10500);
  assert.deepEqual(quote.sale.items.map((item) => item.baseQuantity), [48, 3]);
  assert.deepEqual(quote.sale.items.map((item) => item.provisionalRevision), [1, 1]);
  assert.equal(transactionReads.slice(readsBeforeQuote).filter((path) => path === "provisionalOpeningStockProducts/water").length, 1);

  const payload = { items, paymentMethod: "cash", idempotencyKey: "provisional-base-bulk-001", expectedQuoteFingerprint: quote.quoteFingerprint };
  const first = await api.submitProvisionalSale(provisionalRequest(payload));
  assert.deepEqual(await api.submitProvisionalSale(provisionalRequest(payload)), first);
  const sale = documents.get(`sales/${first.saleId}`);
  assert.equal(sale.actualQtySold, 51);
  assert.equal(sale.subtotalPesewas, 10500);
  assert.equal(documents.get("provisionalOpeningStockProducts/water").revision, 1);
  assert.equal(documents.get("provisionalOpeningStockProducts/water/revisions/1").detailsByUnit.base.unitPricePesewas, 300);
  assert.equal(documents.get("provisionalOpeningStockProducts/water/revisions/1").detailsByUnit.bulk.unitsPerBulk, 16);

  const before = structuredClone([...documents.entries()]);
  const conflicting = [items[0], provisionalLine({ quantity: 1, expectedRevision: 1, details: { ...packaging, saleUnit: "bulk", unitPricePesewas: 3100 } })];
  await rejectsCode(() => api.quoteProvisionalSale(provisionalRequest({ items: conflicting, paymentMethod: "cash" })), "invalid-argument");
  assert.deepEqual([...documents.entries()], before);
});

test("multiple distinct provisional products commit atomically and duplicate or invalid lines do not partially write", async () => {
  const { api, documents } = fixture({ "products/juice": { name: "Juice", quantity: 0, active: true } });
  const items = [
    provisionalLine(),
    { productId: "juice", quantity: 3, expectedRevision: 0, details: provisionalDetails({ saleUnit: "bulk", bulkUnit: "Tray", unitsPerBulk: 6, unitPricePesewas: 1800 }) }
  ];
  const quote = await api.quoteProvisionalSale(provisionalRequest({ items, paymentMethod: "card" }));
  assert.equal(quote.sale.items.length, 2);
  assert.equal(quote.sale.subtotalPesewas, 6000);
  const result = await api.submitProvisionalSale(provisionalRequest({ items, paymentMethod: "card", idempotencyKey: "provisional-multi-retry-001", expectedQuoteFingerprint: quote.quoteFingerprint }));
  assert.equal(documents.get(`sales/${result.saleId}`).items.length, 2);
  assert.equal(documents.get("provisionalOpeningStockProducts/water").revision, 1);
  assert.equal(documents.get("provisionalOpeningStockProducts/juice").revision, 1);
  const before = structuredClone([...documents.entries()]);
  await rejectsCode(() => api.quoteProvisionalSale(provisionalRequest({ items: [provisionalLine({ productId: "water", expectedRevision: 1 }), provisionalLine({ productId: "water", expectedRevision: 1 })], paymentMethod: "cash" })), "invalid-argument");
  await rejectsCode(() => api.quoteProvisionalSale(provisionalRequest({ items: [provisionalLine({ productId: "water", expectedRevision: 1 }), { productId: "juice", quantity: 1, expectedRevision: 1, details: provisionalDetails({ unitPricePesewas: 0 }) }], paymentMethod: "cash" })), "invalid-argument");
  assert.deepEqual([...documents.entries()], before);
});

test("provisional eligibility rejects history, approved fields, v2, inactive and count locks", async () => {
  for (const overrides of [
    { "stockReceipts/r1": { productId: "water" } },
    { "products/water": { name: "Water", quantity: 0, active: true, pricingStatus: "approved" } },
    { "products/water": { name: "Water", quantity: 0, active: true, inventorySchemaVersion: 2 } },
    { "products/water": { name: "Water", quantity: 0, active: false } },
    { "openingStockProducts/water": { productId: "water", status: "verified", revision: 2 }, "products/water": { name: "Water", quantity: 0, active: true } },
    { "openingStockCounts/water": { status: "counting" } }
  ]) {
    const { api } = fixture(overrides);
    await rejectsCode(() => api.provisionalEligibility(provisionalRequest({ productId: "water" })), "failed-precondition");
  }
  const { api } = fixture();
  for (const bad of [
    { quantity: 0 }, { quantity: 1.5 }, { details: provisionalDetails({ unitPricePesewas: 0 }) },
    { details: provisionalDetails({ bulkUnit: "Carton" }) },
    { details: provisionalDetails({ saleUnit: "bulk", bulkUnit: "Carton", unitsPerBulk: 0 }) }
  ]) await rejectsCode(() => api.quoteProvisionalSale(provisionalQuote({ items: [provisionalLine(bad)] })), "invalid-argument");
});

test("provisional retries are idempotent and stale concurrent details reject without partial writes", async () => {
  const { api, documents } = fixture();
  const initial = await api.quoteProvisionalSale(provisionalQuote());
  const payload = { ...provisionalQuote().data, idempotencyKey: "provisional-same-key-001", expectedQuoteFingerprint: initial.quoteFingerprint };
  const first = await api.submitProvisionalSale(provisionalRequest(payload));
  assert.deepEqual(await api.submitProvisionalSale(provisionalRequest(payload)), first);
  await rejectsCode(() => api.submitProvisionalSale(provisionalRequest({ ...payload, items: [provisionalLine({ quantity: 3 })] })), "already-exists");
  const stale = await api.quoteProvisionalSale(provisionalQuote({ items: [provisionalLine({ expectedRevision: 1 })] }));
  const changed = provisionalDetails({ unitPricePesewas: 350 });
  const fresh = await api.quoteProvisionalSale(provisionalQuote({ items: [provisionalLine({ details: changed, expectedRevision: 1 })] }));
  await api.submitProvisionalSale(provisionalRequest({ ...provisionalQuote({ items: [provisionalLine({ details: changed, expectedRevision: 1 })] }).data, idempotencyKey: "provisional-new-revision-1", expectedQuoteFingerprint: fresh.quoteFingerprint }));
  await rejectsCode(() => api.submitProvisionalSale(provisionalRequest({ ...provisionalQuote({ items: [provisionalLine({ expectedRevision: 1 })] }).data, idempotencyKey: "provisional-stale-quote-01", expectedQuoteFingerprint: stale.quoteFingerprint })), "aborted");
  assert.equal(documents.get("provisionalOpeningStockProducts/water").revision, 2);
});

test("existing provisional records accept compatible base packaging and keep retries/revisions stable", async () => {
  const existingBulk = provisionalDetails({ saleUnit: "bulk", bulkUnit: "Pack", unitsPerBulk: 16, unitPricePesewas: 3200 });
  const { api, documents } = fixture({
    "provisionalOpeningStockProducts/water": {
      productId: "water", status: "needs_review", revision: 4, salesStarted: true,
      latest: existingBulk
    }
  });
  const base = provisionalDetails({ saleUnit: "base", bulkUnit: "Pack", unitsPerBulk: 16, unitPricePesewas: 300 });
  const input = provisionalQuote({ items: [provisionalLine({ quantity: 3, expectedRevision: 4, details: base })] }).data;
  const quote = await api.quoteProvisionalSale(provisionalRequest(input));
  assert.equal(quote.sale.items[0].baseQuantity, 3);
  assert.equal(quote.sale.items[0].provisionalRevision, 5);
  const payload = { ...input, idempotencyKey: "provisional-existing-record-001", expectedQuoteFingerprint: quote.quoteFingerprint };
  const first = await api.submitProvisionalSale(provisionalRequest(payload));
  assert.deepEqual(await api.submitProvisionalSale(provisionalRequest(payload)), first);
  const record = documents.get("provisionalOpeningStockProducts/water");
  assert.equal(record.revision, 5);
  assert.equal(record.latestByUnit.bulk.unitPricePesewas, 3200);
  assert.equal(record.latestByUnit.base.unitPricePesewas, 300);
  assert.equal(documents.get("provisionalOpeningStockProducts/water/revisions/5").source, "cashier_sale");
});

test("manager approval preserves provisional history and a later physical count does not deduct prior provisional sales", async () => {
  const { api, documents } = fixture({ "users/manager": { role: "manager", active: true } });
  const quote = await api.quoteProvisionalSale(provisionalQuote());
  const first = await api.submitProvisionalSale(provisionalRequest({ ...provisionalQuote().data, idempotencyKey: "provisional-review-sale-1", expectedQuoteFingerprint: quote.quoteFingerprint }));
  const staleQuote = await api.quoteProvisionalSale(provisionalQuote({ items: [provisionalLine({ expectedRevision: 1 })] }));
  const correction = await api.reviewProvisionalProduct(provisionalRequest({ productId: "water", expectedRevision: 1, decision: "correct", details: provisionalDetails({ unitPricePesewas: 350 }) }, "manager"));
  assert.equal(correction.revision, 2);
  assert.equal(documents.get(`sales/${first.saleId}`).items[0].unitPricePesewas, 300);
  await rejectsCode(() => api.submitProvisionalSale(provisionalRequest({ ...provisionalQuote({ items: [provisionalLine({ expectedRevision: 1 })] }).data, idempotencyKey: "provisional-racing-review-1", expectedQuoteFingerprint: staleQuote.quoteFingerprint })), "aborted");
  const countRaceData = provisionalQuote({ items: [provisionalLine({ expectedRevision: 2, details: provisionalDetails({ unitPricePesewas: 350 }) })] }).data;
  const countRaceQuote = await api.quoteProvisionalSale(provisionalRequest(countRaceData));
  const review = await api.reviewProvisionalProduct(provisionalRequest({ productId: "water", expectedRevision: 2, decision: "approve", approval: approval() }, "manager"));
  assert.equal(review.status, "approved");
  assert.equal(documents.get("openingStockProducts/water").status, "unverified");
  assert.equal(documents.get("provisionalOpeningStockProducts/water/reviews/3").decision, "approve");
  const started = await api.startCount(request({ productId: "water", expectedRevision: 1 }));
  await rejectsCode(() => api.submitProvisionalSale(provisionalRequest({ ...countRaceData, idempotencyKey: "provisional-racing-count-1", expectedQuoteFingerprint: countRaceQuote.quoteFingerprint })), "failed-precondition");
  await api.confirmCount(request({ productId: "water", expectedRevision: started.count.setupRevision, batches: [{ reference: "Shelf", baseQuantity: 20 }] }));
  assert.equal(documents.get("products/water").quantity, 20);
  assert.equal(documents.get("openingStockBalances/water").remainingBaseQuantity, 20);
});

test("individual-only approval saves drafts, permits individual sales, and leaves stock untouched", async () => {
  const { api, documents } = fixture({ "users/manager": { role: "manager", active: true } });
  const initialQuote = await api.quoteProvisionalSale(provisionalQuote());
  const provisionalSale = await api.submitProvisionalSale(provisionalRequest({
    ...provisionalQuote().data, idempotencyKey: "individual-review-sale-01",
    expectedQuoteFingerprint: initialQuote.quoteFingerprint
  }));
  const beforeProduct = structuredClone(documents.get("products/water"));
  const draft = { baseUnit: "Bottle", bulkEnabled: false, bulkUnit: null,
    unitsPerBulk: null, basePricePesewas: 350, bulkPricePesewas: null };
  const saved = await api.reviewProvisionalProduct(provisionalRequest({
    productId: "water", expectedRevision: 1, decision: "draft", approval: draft
  }, "manager"));
  assert.equal(saved.status, "needs_review");
  assert.equal(saved.revision, 1);
  assert.deepEqual(documents.get("provisionalOpeningStockProducts/water").approvalDraft, draft);
  assert.equal(documents.has("openingStockProducts/water"), false);
  for (const invalid of [
    { ...draft, baseUnit: "" },
    { ...draft, basePricePesewas: 0 },
    { ...draft, bulkEnabled: true, bulkUnit: null, unitsPerBulk: 12, bulkPricePesewas: 3200 },
    { ...draft, bulkEnabled: true, bulkUnit: "Carton", unitsPerBulk: 0, bulkPricePesewas: 3200 },
    { ...draft, bulkEnabled: true, bulkUnit: "Carton", unitsPerBulk: 12, bulkPricePesewas: null }
  ]) await rejectsCode(() => api.reviewProvisionalProduct(provisionalRequest({
    productId: "water", expectedRevision: 1, decision: "approve", approval: invalid
  }, "manager")), "invalid-argument");
  await rejectsCode(() => api.reviewProvisionalProduct(provisionalRequest({
    productId: "water", expectedRevision: 1, decision: "approve", approval: draft
  }, "sales")), "permission-denied");
  await api.reviewProvisionalProduct(provisionalRequest({
    productId: "water", expectedRevision: 1, decision: "approve", approval: draft
  }, "manager"));
  const setup = documents.get("openingStockProducts/water");
  assert.equal(setup.bulkEnabled, false);
  assert.equal(setup.bulkPricePesewas, null);
  assert.deepEqual(documents.get("products/water"), beforeProduct);
  assert.equal(documents.get(`sales/${provisionalSale.saleId}`).items[0].unitPricePesewas, 300);
  await assert.doesNotReject(() => api.quoteSale(quoteRequest([{ productId: "water", quantity: 2, unit: "base" }] )));
  await rejectsCode(() => api.quoteSale(quoteRequest([{ productId: "water", quantity: 1, unit: "bulk" }] )), "failed-precondition");
  const started = await api.startCount(request({ productId: "water", expectedRevision: 1 }));
  await api.confirmCount(request({ productId: "water", expectedRevision: started.count.setupRevision, batches: [{ reference: "Shelf", baseQuantity: 8 }] }));
  assert.equal(documents.get("products/water").bulkEnabled, false);
  assert.equal(documents.get("products/water").bulkSellingPrice, null);
});

test("legacy setup without bulkEnabled remains bulk-capable and stale review cannot clear a newer revision", async () => {
  const { api, documents } = fixture({ "users/manager": { role: "manager", active: true } });
  await api.configureProduct(request());
  const legacy = documents.get("openingStockProducts/water");
  documents.set("openingStockProducts/water", (({ bulkEnabled, ...saved }) => saved)(legacy));
  await assert.doesNotReject(() => api.quoteSale(quoteRequest([{ productId: "water", quantity: 1, unit: "bulk" }])));

  documents.delete("openingStockProducts/water");
  const quote = await api.quoteProvisionalSale(provisionalQuote());
  await api.submitProvisionalSale(provisionalRequest({ ...provisionalQuote().data, idempotencyKey: "stale-review-sale-001", expectedQuoteFingerprint: quote.quoteFingerprint }));
  await api.reviewProvisionalProduct(provisionalRequest({ productId: "water", expectedRevision: 1, decision: "correct", details: provisionalDetails({ unitPricePesewas: 350 }) }, "manager"));
  await rejectsCode(() => api.reviewProvisionalProduct(provisionalRequest({ productId: "water", expectedRevision: 1, decision: "approve", approval: approval() }, "manager")), "aborted");
  assert.equal(documents.get("provisionalOpeningStockProducts/water").status, "needs_review");
  assert.equal(documents.has("openingStockProducts/water"), false);
});
