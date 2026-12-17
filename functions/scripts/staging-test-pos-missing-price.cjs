"use strict";

// Disposable staging acceptance test. It exercises the exact services exposed
// by the POS, with synthetic documents only, and removes every fixture/audit.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createLegacyPriceInitializationService } = require("../services/legacyPriceInitializationService");
const { createCoordinatedLegacySaleService } = require("../services/coordinatedLegacySaleService");

const STAGING_PROJECT = "jyaano-staging";
const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 18);
const adminId = `synthetic-pos-admin-${suffix}`;
const cashierId = `synthetic-pos-cashier-${suffix}`;
const id = (name) => `synthetic-pos-${name}-${suffix}`;
if (process.env.GCLOUD_PROJECT !== STAGING_PROJECT || process.env.JYAANO_ALLOW_SYNTHETIC_STAGING !== "true") throw new Error("Requires GCLOUD_PROJECT=jyaano-staging and JYAANO_ALLOW_SYNTHETIC_STAGING=true.");
if (Object.keys(process.env).some((key) => /EMULATOR/.test(key) && process.env[key])) throw new Error("Run without emulator environment variables.");

initializeApp({ projectId: STAGING_PROJECT });
const db = getFirestore();
const priceInit = createLegacyPriceInitializationService({ db, FieldValue, HttpsError });
const legacySales = createCoordinatedLegacySaleService({ db, FieldValue, HttpsError });
const request = (uid, data) => ({ auth: { uid }, data });
const refs = [];
const track = (ref) => { refs.push(ref); return ref; };
const set = async (ref, value) => { track(ref); await ref.set(value); };
const product = (name, extras = {}) => ({ id: name, name, active: true, quantity: 24, baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12, ...extras });
const expectCode = async (run, code) => assert.rejects(run, (error) => error?.code === code);

(async () => {
  const kaeser = id("kaeser-apple"); const stale = id("stale"); const zero = id("zero"); const each = id("each"); const priced = id("priced"); const provisional = id("provisional");
  await set(db.collection("users").doc(adminId), { uid: adminId, fullName: "Synthetic POS Admin", username: adminId, role: "admin", active: true });
  await set(db.collection("users").doc(cashierId), { uid: cashierId, fullName: "Synthetic POS Cashier", username: cashierId, role: "sales", active: true });
  await set(db.collection("products").doc(kaeser), product("Synthetic Kaeser Apple", { id: kaeser, bulkSellingPrice: 48 }));
  await set(db.collection("products").doc(stale), product("Synthetic stale initial price", { id: stale, bulkSellingPrice: 48 }));
  await set(db.collection("products").doc(zero), product("Synthetic zero stock", { id: zero, quantity: 0 }));
  await set(db.collection("products").doc(each), product("Synthetic unresolved Each", { id: each, baseUnit: "Each", bulkUnit: "Each", unitsPerBulk: 1, packagingNeedsReview: true }));
  await set(db.collection("products").doc(priced), product("Synthetic normal priced", { id: priced, sellingPrice: 5, bulkSellingPrice: 48 }));
  await set(db.collection("products").doc(provisional), product("Synthetic provisional", { id: provisional, quantity: 0 }));
  await set(db.collection("provisionalOpeningStockProducts").doc(provisional), { productId: provisional, status: "needs_review", revision: 0 });

  const blocked = await priceInit.checkLegacyPosPrice(request(cashierId, { productId: kaeser, saleUnit: "base", quantity: 1 }));
  assert.equal(blocked.status, "missing_price"); assert.equal(blocked.mayInitialize, false, "cashiers may not initialize a price");
  await expectCode(() => priceInit.initializeLegacyProductPrice(request(cashierId, { productId: kaeser, saleUnit: "base", expectedSetup: blocked.expectedSetup, expectedQuantity: blocked.expectedQuantity, pricePesewas: 500, notes: "Synthetic cashier denial." })), "permission-denied");

  const adminPreview = await priceInit.checkLegacyPosPrice(request(adminId, { productId: kaeser, saleUnit: "base", quantity: 1 }));
  const initialized = await priceInit.initializeLegacyProductPrice(request(adminId, { productId: kaeser, saleUnit: "base", expectedSetup: adminPreview.expectedSetup, expectedQuantity: adminPreview.expectedQuantity, pricePesewas: 500, notes: "Synthetic staging POS initial Single price." }));
  track(db.collection("priceInitializations").doc(initialized.auditId));
  const initializedProduct = (await db.collection("products").doc(kaeser).get()).data();
  assert.equal(initializedProduct.sellingPrice, 5); assert.equal(initializedProduct.bulkSellingPrice, 48, "Bulk must remain unchanged");
  assert.equal((await db.collection("priceInitializations").doc(initialized.auditId).get()).data()?.prices?.pricePesewas, 500);
  assert.equal((await priceInit.checkLegacyPosPrice(request(cashierId, { productId: kaeser, saleUnit: "base", quantity: 1 }))).status, "approved", "same basket line can be rechecked after approval");

  const stalePreview = await priceInit.checkLegacyPosPrice(request(adminId, { productId: stale, saleUnit: "base", quantity: 1 }));
  await db.collection("products").doc(stale).update({ sellingPrice: 6 });
  await expectCode(() => priceInit.initializeLegacyProductPrice(request(adminId, { productId: stale, saleUnit: "base", expectedSetup: stalePreview.expectedSetup, expectedQuantity: stalePreview.expectedQuantity, pricePesewas: 500, notes: "Synthetic stale request." })), "failed-precondition");
  assert.equal((await db.collection("products").doc(stale).get()).data()?.sellingPrice, 6, "stale request cannot overwrite the approved price");
  await expectCode(() => priceInit.checkLegacyPosPrice(request(adminId, { productId: zero, saleUnit: "base", quantity: 1 })), "failed-precondition");
  await expectCode(() => priceInit.checkLegacyPosPrice(request(adminId, { productId: each, saleUnit: "base", quantity: 1 })), "failed-precondition");
  await expectCode(() => priceInit.checkLegacyPosPrice(request(adminId, { productId: provisional, saleUnit: "base", quantity: 1 })), "failed-precondition");

  const normalQuote = await legacySales.quoteLegacySale(request(cashierId, { items: [{ productId: priced, quantity: 1, unit: "bulk" }], paymentMethod: "cash" }));
  assert.equal(normalQuote.sale.committed, false); assert.equal(normalQuote.sale.items[0].unitPricePesewas, 4800, "normal explicit Bulk quote remains available");
  console.log(JSON.stringify({ pass: true, project: STAGING_PROJECT, checks: ["missing Single price blocked before cart", "cashier denied", "admin initializes only selected Single price with audit", "stale overwrite denied", "zero stock blocked", "unresolved Each/Each blocked", "provisional route preserved", "normal explicit-priced checkout quote works"] }));
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1; }).finally(async () => { for (const ref of refs.reverse()) await ref.delete().catch(() => {}); await db.terminate(); });
