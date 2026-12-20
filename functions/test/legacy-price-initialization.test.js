"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createLegacyPriceInitializationService } = require("../services/legacyPriceInitializationService");

class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
function createDb(records) {
  const ref = (collection, id) => ({ collection, id });
  const snapshot = (entry) => ({ exists: entry !== undefined, data: () => entry || {} });
  return {
    collection: (collection) => ({ doc: (id) => ref(collection, id) }),
    runTransaction: async (callback) => callback({ get: async (document) => snapshot(records.get(`${document.collection}/${document.id}`)) })
  };
}
const product = { active: true, quantity: 12, baseUnit: "Jar", bulkUnit: "Pallette", bulkEnabled: true, unitsPerBulk: 12, sellingPrice: 85, bulkSellingPrice: 1000, packagingNeedsReview: true };
const profile = { role: "sales", active: true, isActive: true };
const request = (records, saleUnit = "base", quantity = 1) => createLegacyPriceInitializationService({ db: createDb(records), FieldValue: {}, HttpsError }).checkLegacyPosPrice({ auth: { uid: "cashier" }, data: { productId: "bel-aqua", saleUnit, quantity } });
const baseRecords = () => new Map([["users/cashier", profile], ["products/bel-aqua", product]]);
const verifiedSetup = { status: "verified", baseUnit: "Jar", bulkUnit: "Pallette", bulkEnabled: true, unitsPerBulk: 12, basePricePesewas: 8500, bulkPricePesewas: 100000 };

test("verified Opening Stock hands approved pricing to normal POS while other opening states remain guarded", async () => {
  const verified = baseRecords();
  verified.set("openingStockProducts/bel-aqua", verifiedSetup);
  // The provisional audit document remains by design after approval.
  verified.set("provisionalOpeningStockProducts/bel-aqua", { status: "approved" });
  assert.deepEqual(await request(verified), { status: "verified_opening_stock", saleUnit: "base", unitPricePesewas: 8500 });
  assert.deepEqual(await request(verified, "bulk"), { status: "verified_opening_stock", saleUnit: "bulk", unitPricePesewas: 100000 });

  const unverified = baseRecords();
  unverified.set("openingStockProducts/bel-aqua", { status: "unverified" });
  await assert.rejects(() => request(unverified), (error) => error.code === "failed-precondition" && /opening-stock workflow/i.test(error.message));

  const provisional = baseRecords();
  provisional.set("provisionalOpeningStockProducts/bel-aqua", { status: "needs_review" });
  await assert.rejects(() => request(provisional), (error) => error.code === "failed-precondition" && /opening-stock workflow/i.test(error.message));
});

test("verified Opening Stock requires the persisted approved price and matching catalog setup", async () => {
  const records = baseRecords();
  records.set("products/bel-aqua", { ...product, sellingPrice: null });
  records.set("openingStockProducts/bel-aqua", verifiedSetup);
  await assert.rejects(() => request(records), (error) => error.code === "failed-precondition" && /price differs/i.test(error.message));

  records.set("products/bel-aqua", { ...product, bulkUnit: "Carton" });
  await assert.rejects(() => request(records), (error) => error.code === "failed-precondition" && /setup differs/i.test(error.message));
});
