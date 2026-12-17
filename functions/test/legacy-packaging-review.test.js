"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createLegacyPackagingReviewService } = require("../services/legacyPackagingReviewService");

class FakeHttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
class Ref { constructor(db, path) { this.db = db; this.path = path; this.id = path.split("/").at(-1); } }
class Snapshot { constructor(ref, value) { this.ref = ref; this.id = ref.id; this.exists = value !== undefined; this.value = value; } data() { return this.exists ? structuredClone(this.value) : undefined; } }
class Collection { constructor(db, name) { this.db = db; this.name = name; } doc(id) { return new Ref(this.db, `${this.name}/${id}`); } }
class Transaction {
  constructor(db) { this.db = db; this.writes = []; }
  async get(ref) { return new Snapshot(ref, this.db.docs.get(ref.path)); }
  update(ref, value) { this.writes.push({ kind: "update", ref, value }); }
  set(ref, value) { this.writes.push({ kind: "set", ref, value }); }
  commit() { this.writes.forEach((write) => { const prior = this.db.docs.get(write.ref.path); if (write.kind === "update" && !prior) throw new Error("missing document"); this.db.docs.set(write.ref.path, write.kind === "update" ? { ...prior, ...structuredClone(write.value) } : structuredClone(write.value)); }); }
}
class FakeFirestore {
  constructor(seed) { this.docs = new Map(Object.entries(seed).map(([key, value]) => [key, structuredClone(value)])); }
  collection(name) { return new Collection(this, name); }
  async runTransaction(callback) { const transaction = new Transaction(this); const result = await callback(transaction); transaction.commit(); return result; }
}

const FieldValue = { serverTimestamp: () => "<server-timestamp>" };
const request = (uid, data) => ({ auth: { uid }, data });
const baseRequest = (overrides = {}) => ({
  productId: "review-product",
  expected: { packaging: { baseUnit: "Each", bulkUnit: "Each", unitsPerBulk: 1 }, quantity: 24 },
  proposed: { baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12 },
  reconciledBaseQuantity: 24,
  notes: "Physical shelf count after verifying the supplier pack size.",
  ...overrides
});
function setup(extra = {}) {
  const db = new FakeFirestore({
    "settings/secureSales": { enabled: false },
    "users/admin": { role: "admin", active: true, fullName: "Admin" },
    "users/sales": { role: "sales", active: true, fullName: "Sales" },
    "products/review-product": { name: "Review product", active: true, quantity: 24, baseUnit: "Each", bulkUnit: "Each", unitsPerBulk: 1, packagingNeedsReview: true, sellingPrice: 5, bulkSellingPrice: 48, updatedAt: "before" },
    "stockReceipts/history": { productId: "review-product", quantityReceived: 24, batchId: "receipt-history" },
    "sales/history": { productId: "review-product", completed: true, items: [{ productId: "review-product", quantity: 1, unit: "Each" }] },
    ...extra
  });
  return { db, service: createLegacyPackagingReviewService({ db, FieldValue, HttpsError: FakeHttpsError, now: () => new Date("2026-12-17T12:00:00.000Z") }) };
}

test("admin resolves Each / Each packaging with an explicit physical count and preserves history", async () => {
  const { db, service } = setup();
  const receiptBefore = structuredClone(db.docs.get("stockReceipts/history"));
  const saleBefore = structuredClone(db.docs.get("sales/history"));
  const result = await service.reviewLegacyProductPackaging(request("admin", baseRequest()));
  const product = db.docs.get("products/review-product");
  assert.equal(result.committed, true);
  assert.equal(product.baseUnit, "Bottle");
  assert.equal(product.bulkUnit, "Pack");
  assert.equal(product.unitsPerBulk, 12);
  assert.equal(product.quantity, 24, "the explicitly counted proposed base-unit quantity is used");
  assert.equal(product.packagingNeedsReview, false);
  assert.equal(product.sellingPrice, 5, "price workflows remain independent");
  assert.equal(product.bulkSellingPrice, 48, "price workflows remain independent");
  assert.deepEqual(db.docs.get("stockReceipts/history"), receiptBefore);
  assert.deepEqual(db.docs.get("sales/history"), saleBefore);
  const audit = db.docs.get(`packagingReviews/${result.auditId}`);
  assert.equal(audit.operation, "legacy_packaging_review_and_stock_reconciliation");
  assert.deepEqual(audit.before.packaging, { baseUnit: "Each", bulkUnit: "Each", unitsPerBulk: 1 });
  assert.deepEqual(audit.proposed, { baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12 });
  assert.equal(audit.stockImpact.reconciliationMethod, "explicit_physical_count");
  assert.equal(audit.stockImpact.quantityDelta, null, "unlike units must never receive an invented numeric delta");
});

test("only admins can save, stale reviews abort, and unresolved Each / Each is rejected", async () => {
  const { db, service } = setup();
  await assert.rejects(() => service.reviewLegacyProductPackaging(request("sales", baseRequest())), (error) => error.code === "permission-denied");
  await assert.rejects(() => service.reviewLegacyProductPackaging(request("admin", baseRequest({ proposed: { baseUnit: "Each", bulkUnit: "Each", unitsPerBulk: 1 } }))), (error) => error.code === "failed-precondition");
  db.docs.set("products/review-product", { ...db.docs.get("products/review-product"), quantity: 23 });
  await assert.rejects(() => service.reviewLegacyProductPackaging(request("admin", baseRequest())), (error) => error.code === "aborted");
});

test("opening-stock workflows block conflicting packaging reviews", async () => {
  for (const workflowPath of ["openingStockProducts/review-product", "provisionalOpeningStockProducts/review-product"]) {
    const { service } = setup({ [workflowPath]: { productId: "review-product", quantity: 24 } });
    await assert.rejects(
      () => service.reviewLegacyProductPackaging(request("admin", baseRequest())),
      (error) => error.code === "failed-precondition" && /opening-stock workflow/i.test(error.message)
    );
  }
});
