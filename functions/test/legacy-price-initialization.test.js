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
const product = { active: true, quantity: 12, baseUnit: "Jar", bulkUnit: "Pallette", unitsPerBulk: 12, sellingPrice: 85, bulkSellingPrice: 1000 };
const profile = { role: "sales", active: true, isActive: true };
const request = (records) => createLegacyPriceInitializationService({ db: createDb(records), FieldValue: {}, HttpsError }).checkLegacyPosPrice({ auth: { uid: "cashier" }, data: { productId: "bel-aqua", saleUnit: "base", quantity: 1 } });
const baseRecords = () => new Map([["users/cashier", profile], ["products/bel-aqua", product]]);

test("verified Opening Stock hands approved pricing to normal POS while other opening states remain guarded", async () => {
  const verified = baseRecords();
  verified.set("openingStockProducts/bel-aqua", { status: "verified" });
  // The provisional audit document remains by design after approval.
  verified.set("provisionalOpeningStockProducts/bel-aqua", { status: "approved" });
  assert.deepEqual(await request(verified), { status: "verified_opening_stock", saleUnit: "base", unitPricePesewas: 8500 });

  const unverified = baseRecords();
  unverified.set("openingStockProducts/bel-aqua", { status: "unverified" });
  await assert.rejects(() => request(unverified), (error) => error.code === "failed-precondition" && /opening-stock workflow/i.test(error.message));

  const provisional = baseRecords();
  provisional.set("provisionalOpeningStockProducts/bel-aqua", { status: "needs_review" });
  await assert.rejects(() => request(provisional), (error) => error.code === "failed-precondition" && /opening-stock workflow/i.test(error.message));
});

test("verified Opening Stock cannot enter the legacy first-price path if its approved price is missing", async () => {
  const records = baseRecords();
  records.set("products/bel-aqua", { ...product, sellingPrice: null });
  records.set("openingStockProducts/bel-aqua", { status: "verified" });
  await assert.rejects(() => request(records), (error) => error.code === "failed-precondition" && /no approved price/i.test(error.message));
});
