"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createPriceChangeService } = require("../services/priceChangeService");

class FakeHttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }

function fixture(seed = {}) {
  const documents = new Map(Object.entries({
    "users/manager": { role: "manager", active: true, fullName: "Manager" },
    "users/sales": { role: "sales", active: true },
    "products/water": { name: "Water", baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12, sellingPrice: 3, bulkSellingPrice: 32, quantity: 9, costPrice: 2 },
    ...seed
  })); let ids = 0;
  const ref = (path) => ({ path, id: path.split("/").at(-1), collection(child) { return { doc(id) { return ref(`${path}/${child}/${id}`); } }; } });
  const db = {
    collection(name) { return { doc(id) { return ref(`${name}/${id || `auto-${++ids}`}`); } }; },
    async runTransaction(work) { const writes = []; const transaction = {
      async get(target) { const value = documents.get(target.path); return { id: target.id, exists: value !== undefined, data: () => structuredClone(value) }; },
      update(target, value) { const current = documents.get(target.path); if (!current) throw new Error("missing"); writes.push([target.path, { ...current, ...structuredClone(value) }]); },
      set(target, value) { writes.push([target.path, structuredClone(value)]); }
    }; const result = await work(transaction); for (const [path, value] of writes) documents.set(path, value); return result; }
  };
  return { documents, api: createPriceChangeService({ db, FieldValue: { serverTimestamp: () => "<server-time>" }, HttpsError: FakeHttpsError }) };
}

const request = (changes, expectedPrices = { basePricePesewas: 300, bulkPricePesewas: 3200 }, uid = "manager") => ({ auth: { uid }, data: { productId: "water", expectedPrices, changes, notes: "supplier increase" } });
const rejects = (work, code) => assert.rejects(work, (error) => error instanceof FakeHttpsError && error.code === code);

test("changes independent Bottle and Pack prices atomically without stock or cost changes", async () => {
  const { api, documents } = fixture(); const before = structuredClone(documents.get("products/water"));
  const result = await api.updateProductPrices(request({ basePricePesewas: 350, bulkPricePesewas: 3300 })); const product = documents.get("products/water");
  assert.equal(product.sellingPrice, 3.5); assert.equal(product.bulkSellingPrice, 33); assert.equal(product.quantity, before.quantity); assert.equal(product.costPrice, before.costPrice);
  assert.deepEqual(result.priceChange.changes.basePricePesewas, { oldPricePesewas: 300, newPricePesewas: 350 }); assert.equal(result.priceChange.actor.uid, "manager"); assert.equal([...documents.keys()].filter((key) => key.startsWith("priceChanges/")).length, 1);
});
test("allows bulk-only legacy changes and rejects bulk for individual-only products", async () => {
  const { api, documents } = fixture(); await api.updateProductPrices(request({ bulkPricePesewas: 3300 }, { bulkPricePesewas: 3200 }));
  assert.equal(documents.get("products/water").sellingPrice, 3); assert.equal(documents.get("products/water").bulkSellingPrice, 33);
  documents.set("products/water", { ...documents.get("products/water"), bulkEnabled: false, bulkUnit: null, unitsPerBulk: null, bulkSellingPrice: null });
  await rejects(() => api.updateProductPrices(request({ bulkPricePesewas: 3300 }, { bulkPricePesewas: null })), "failed-precondition");
});
test("updates authoritative approved prices and rejects stale or duplicate submissions without audit writes", async () => {
  const { api, documents } = fixture({ "products/water": { name: "Water", baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12, inventorySchemaVersion: 2, pricingStatus: "approved", sellingPricePesewas: 300, bulkSellingPricePesewas: 3200, sellingPrice: 3, bulkSellingPrice: 32 } });
  await api.updateProductPrices(request({ basePricePesewas: 350 }, { basePricePesewas: 300 })); assert.equal(documents.get("products/water").sellingPricePesewas, 350);
  await rejects(() => api.updateProductPrices(request({ basePricePesewas: 350 }, { basePricePesewas: 300 })), "aborted"); assert.equal([...documents.keys()].filter((key) => key.startsWith("priceChanges/")).length, 1);
});
test("updates approved opening-stock prices at their quote source without changing stock or product costs", async () => {
  const { api, documents } = fixture({ "openingStockProducts/water": { productId: "water", status: "unverified", baseUnit: "Bottle", bulkEnabled: true, bulkUnit: "Pack", unitsPerBulk: 12, basePricePesewas: 300, bulkPricePesewas: 3200 } });
  await api.updateProductPrices(request({ basePricePesewas: 350, bulkPricePesewas: 3300 }));
  const setup = documents.get("openingStockProducts/water"); assert.equal(setup.basePricePesewas, 350); assert.equal(setup.bulkPricePesewas, 3300);
  assert.equal(documents.get("products/water").quantity, 9); assert.equal(documents.get("products/water").costPrice, 2);
});
test("changes only an already authorized provisional opening-stock unit through Price Changes", async () => {
  const { api, documents } = fixture({
    "products/water": { name: "Water", baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12, quantity: 0, costPrice: 2 },
    "provisionalOpeningStockProducts/water": { productId: "water", status: "needs_review", revision: 1,
      latest: { baseUnit: "Bottle", saleUnit: "base", bulkUnit: "Pack", unitsPerBulk: 12, unitPricePesewas: 300 },
      latestByUnit: { base: { baseUnit: "Bottle", saleUnit: "base", bulkUnit: "Pack", unitsPerBulk: 12, unitPricePesewas: 300 } },
      authorizedDetailsByUnit: { base: { baseUnit: "Bottle", saleUnit: "base", bulkUnit: "Pack", unitsPerBulk: 12, unitPricePesewas: 300 } } }
  });
  const result = await api.updateProductPrices(request({ basePricePesewas: 350 }, { basePricePesewas: 300 }));
  const provisional = documents.get("provisionalOpeningStockProducts/water");
  assert.equal(result.priceChange.pricingSource, "provisional_opening_authorization");
  assert.equal(provisional.authorizedDetailsByUnit.base.unitPricePesewas, 350);
  assert.equal(provisional.authorizedDetailsByUnit.bulk, undefined, "Price Changes cannot create approval for the unentered bulk unit");
  assert.equal(provisional.latestByUnit.base.unitPricePesewas, 350);
  assert.equal(provisional.revision, 2);
  assert.equal(documents.get("provisionalOpeningStockProducts/water/revisions/2").source, "price_change");
  assert.equal(documents.get("products/water").quantity, 0);
  assert.equal(documents.get("products/water").sellingPrice, undefined);
  await rejects(() => api.updateProductPrices(request({ bulkPricePesewas: 4300 }, { bulkPricePesewas: null })), "failed-precondition");
});
test("rejects unauthorized, invalid, and no-op requests without changing the product", async () => {
  const { api, documents } = fixture(); const before = structuredClone(documents.get("products/water"));
  await rejects(() => api.updateProductPrices(request({ basePricePesewas: 350 }, { basePricePesewas: 300 }, "sales")), "permission-denied"); await rejects(() => api.updateProductPrices(request({ basePricePesewas: 300 }, { basePricePesewas: 300 })), "failed-precondition"); await rejects(() => api.updateProductPrices(request({ basePricePesewas: 0 })), "invalid-argument");
  assert.deepEqual(documents.get("products/water"), before); assert.equal([...documents.keys()].some((key) => key.startsWith("priceChanges/")), false);
});
