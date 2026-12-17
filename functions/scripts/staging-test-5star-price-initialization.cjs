"use strict";

// A disposable, staging-only integration test. It deliberately uses the
// production product ID but creates only a synthetic fixture; it refuses to
// run if a staging record with that ID already exists and removes every record
// it created in finally.
const assert = require("node:assert/strict");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createLegacyPriceInitializationService } = require("../services/legacyPriceInitializationService");
const { createPriceChangeService } = require("../services/priceChangeService");
const { createCoordinatedLegacySaleService } = require("../services/coordinatedLegacySaleService");

const STAGING_PROJECT = "jyaano-staging";
const PRODUCT_ID = "prod_1796728941781_635";
const ACTOR_ID = "synthetic-staging-5star-price-initializer";
const RECEIPT_ID = "synthetic-staging-5star-price-receipt";
const SALE_ID = "synthetic-staging-5star-price-sale";
const EXPECTED_SETUP = { baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 20 };

if (process.env.GCLOUD_PROJECT !== STAGING_PROJECT || process.env.JYAANO_ALLOW_SYNTHETIC_STAGING !== "true") {
  throw new Error("This test requires GCLOUD_PROJECT=jyaano-staging and JYAANO_ALLOW_SYNTHETIC_STAGING=true.");
}
if (Object.keys(process.env).some((key) => /EMULATOR/.test(key) && process.env[key])) throw new Error("Run without emulator environment variables.");

initializeApp({ projectId: STAGING_PROJECT });
const db = getFirestore();
const initializer = createLegacyPriceInitializationService({ db, FieldValue, HttpsError });
const priceChanges = createPriceChangeService({ db, FieldValue, HttpsError });
const legacySales = createCoordinatedLegacySaleService({ db, FieldValue, HttpsError });
const actorRequest = (data) => ({ auth: { uid: ACTOR_ID }, data });
const stable = (value) => JSON.stringify(value);
const track = [];

async function set(ref, value) { await ref.set(value); track.push(ref); }
async function snapshot(ref) { const item = await ref.get(); return item.exists ? item.data() : null; }
async function quote(unit) {
  const result = await legacySales.quoteLegacySale(actorRequest({
    items: [{ productId: PRODUCT_ID, quantity: 1, unit }], paymentMethod: "cash"
  }));
  return result.sale.items[0];
}

(async () => {
  const productRef = db.collection("products").doc(PRODUCT_ID);
  if ((await productRef.get()).exists) throw new Error(`Staging already contains ${PRODUCT_ID}; fixture was not touched.`);
  try {
    await set(db.collection("users").doc(ACTOR_ID), { uid: ACTOR_ID, fullName: "Synthetic Staging Price Initializer", username: "synthetic-staging-price-initializer", role: "admin", active: true });
    await set(productRef, { id: PRODUCT_ID, name: "Synthetic 5Star Energy Drink price-init test", category: "Synthetic", ...EXPECTED_SETUP, quantity: 37, lowStockThreshold: 10, active: true });
    await set(db.collection("stockReceipts").doc(RECEIPT_ID), { id: RECEIPT_ID, productId: PRODUCT_ID, product: "Synthetic 5Star Energy Drink price-init test", batchId: RECEIPT_ID, quantityReceived: 40, baseUnitsReceived: 40, bulkQuantityReceived: 2, looseBaseQuantityReceived: 0, ...EXPECTED_SETUP, unitSellingPrice: 46, receivedAt: "2026-12-17T10:00:00.000Z" });
    await set(db.collection("sales").doc(SALE_ID), { id: SALE_ID, productId: PRODUCT_ID, product: "Synthetic 5Star Energy Drink price-init test", completed: true, items: [{ productId: PRODUCT_ID, quantity: 3, saleUnit: "base", unit: "Bottle", batchAllocations: [{ batchId: RECEIPT_ID, quantity: 3 }] }] });

    const beforeProduct = await snapshot(productRef);
    const beforeReceipt = await snapshot(db.collection("stockReceipts").doc(RECEIPT_ID));
    const beforeSale = await snapshot(db.collection("sales").doc(SALE_ID));
    assert.equal(beforeProduct.sellingPrice, undefined);
    assert.equal(beforeProduct.bulkSellingPrice, undefined);

    const initialized = await initializer.initializeLegacyProductPrices(actorRequest({
      productId: PRODUCT_ID, expectedSetup: EXPECTED_SETUP, expectedQuantity: 37, basePricePesewas: 500, bulkPricePesewas: 4600,
      notes: "Staging-only first authorized-price initialization test for 5Star Energy Drink."
    }));
    track.push(db.collection("priceInitializations").doc(initialized.auditId));
    const afterInitialization = await snapshot(productRef);
    assert.equal(afterInitialization.sellingPrice, 5);
    assert.equal(afterInitialization.bulkSellingPrice, 46);
    assert.deepEqual([afterInitialization.baseUnit, afterInitialization.bulkUnit, afterInitialization.unitsPerBulk, afterInitialization.quantity], ["Bottle", "Pack", 20, 37]);
    const audit = await snapshot(db.collection("priceInitializations").doc(initialized.auditId));
    assert.equal(audit.operation, "legacy_price_initialization");
    assert.deepEqual(audit.prices, { basePricePesewas: 500, bulkPricePesewas: 4600 });

    const baseQuote = await quote("base"); const bulkQuote = await quote("bulk");
    assert.equal(baseQuote.unitPricePesewas, 500); assert.equal(baseQuote.unit, "Bottle");
    assert.equal(bulkQuote.unitPricePesewas, 4600); assert.equal(bulkQuote.unit, "Pack"); assert.equal(bulkQuote.baseQuantity, 20);

    const baseChange = await priceChanges.updateProductPrices(actorRequest({ productId: PRODUCT_ID, expectedPrices: { basePricePesewas: 500 }, changes: { basePricePesewas: 525 }, notes: "Staging-only independent Bottle-price test." }));
    track.push(db.collection("priceChanges").doc(baseChange.priceChange.id));
    let changed = await snapshot(productRef); assert.equal(changed.sellingPrice, 5.25); assert.equal(changed.bulkSellingPrice, 46);
    const bulkChange = await priceChanges.updateProductPrices(actorRequest({ productId: PRODUCT_ID, expectedPrices: { bulkPricePesewas: 4600 }, changes: { bulkPricePesewas: 4700 }, notes: "Staging-only independent Pack-price test." }));
    track.push(db.collection("priceChanges").doc(bulkChange.priceChange.id));
    changed = await snapshot(productRef); assert.equal(changed.sellingPrice, 5.25); assert.equal(changed.bulkSellingPrice, 47);

    assert.equal(stable(await snapshot(db.collection("stockReceipts").doc(RECEIPT_ID))), stable(beforeReceipt));
    assert.equal(stable(await snapshot(db.collection("sales").doc(SALE_ID))), stable(beforeSale));
    assert.equal(changed.quantity, beforeProduct.quantity);
    assert.deepEqual([changed.baseUnit, changed.bulkUnit, changed.unitsPerBulk], ["Bottle", "Pack", 20]);
    console.log(JSON.stringify({ pass: true, project: STAGING_PROJECT, productId: PRODUCT_ID, initialized: { basePrice: 5, bulkPrice: 46 }, posQuotes: { bottle: 5, pack: 46 }, independentEdits: { bottle: 5.25, pack: 47 }, unchanged: ["quantity", "conversion", "stockReceipts", "completedSales"] }));
  } finally {
    for (const ref of track.reverse()) await ref.delete();
  }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
