"use strict";

const {
  approvedLegacyUnitPricePesewas, hasVerifiedLegacyPackaging,
  hasUnresolvedEachPackaging, approvedOpeningUnitPricePesewas,
  matchesVerifiedOpeningSetup
} = require("./legacyPriceRules");

// Controlled first-price approval for tracked legacy products. It is separate
// from Price Changes: a unit with an approved price must be edited there.
function createLegacyPriceInitializationService({ db, FieldValue, HttpsError, now = () => new Date() }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const isUnset = (value) => value === undefined || value === null;
  const productId = (value) => {
    const normalized = String(value || "").trim();
    if (!normalized || normalized.length > 128 || normalized.includes("/")) fail("invalid-argument", "A valid product ID is required.");
    return normalized;
  };
  const saleUnit = (value) => {
    if (value !== "base" && value !== "bulk") fail("invalid-argument", "Choose Single or Bulk.");
    return value;
  };
  const positivePesewas = (value, field) => {
    if (!Number.isSafeInteger(value) || value < 1) fail("invalid-argument", `${field} must be a positive whole pesewa amount.`);
    return value;
  };
  const unit = (value, field) => {
    const normalized = String(value || "").trim();
    if (!normalized || normalized.length > 40) fail("invalid-argument", `${field} is required.`);
    return normalized;
  };
  const expectedSetup = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !["baseUnit", "bulkUnit", "unitsPerBulk"].includes(key))) fail("invalid-argument", "Expected packaging is required.");
    if (!Number.isSafeInteger(value.unitsPerBulk) || value.unitsPerBulk < 1) fail("invalid-argument", "Expected base-units-per-bulk must be a positive whole number.");
    return { baseUnit: unit(value.baseUnit, "Expected base unit"), bulkUnit: unit(value.bulkUnit, "Expected bulk unit"), unitsPerBulk: value.unitsPerBulk };
  };
  const notes = (value) => {
    const normalized = String(value || "").trim();
    if (!normalized || normalized.length > 4000) fail("invalid-argument", "Audit notes are required and must be 4,000 characters or fewer.");
    return normalized;
  };
  const actor = (profile, uid) => ({ uid, fullName: String(profile.fullName || profile.displayName || profile.username || uid), username: String(profile.username || ""), role: profile.role });
  const sameSetup = (product, expected) => product.baseUnit === expected.baseUnit && product.bulkUnit === expected.bulkUnit && product.unitsPerBulk === expected.unitsPerBulk && product.bulkEnabled !== false;
  const prices = (product) => ({ sellingPrice: product.sellingPrice ?? null, bulkSellingPrice: product.bulkSellingPrice ?? null, sellingPricePesewas: product.sellingPricePesewas ?? null, bulkSellingPricePesewas: product.bulkSellingPricePesewas ?? null });
  const assertProduct = (product, expected, expectedQuantity, selectedUnit) => {
    if (Number(product.inventorySchemaVersion) === 2) fail("failed-precondition", "Authoritative v2 products cannot use legacy price initialization.");
    if (product.active === false || product.isActive === false) fail("failed-precondition", "This product is inactive.");
    if (hasUnresolvedEachPackaging(product)) fail("failed-precondition", "This Each / Each packaging is unresolved. Reconcile unit and stock setup before setting a price.");
    if (!hasVerifiedLegacyPackaging(product, selectedUnit) || !sameSetup(product, expected)) fail("aborted", "Product packaging changed or is not verified. Reload and reconcile it before continuing.");
    if (product.quantity !== expectedQuantity) fail("aborted", "Product stock changed. Reload and review it again.");
    if (!Number.isSafeInteger(product.quantity) || product.quantity < 1) fail("failed-precondition", "This tracked product has no available stock. Receive or reconcile stock before setting an initial price.");
  };
  const parseInspection = (data) => {
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !["productId", "saleUnit", "quantity"].includes(key))) fail("invalid-argument", "Invalid POS price check.");
    if (!Number.isSafeInteger(data.quantity) || data.quantity < 1) fail("invalid-argument", "Quantity must be a whole number greater than zero.");
    return { productId: productId(data.productId), saleUnit: saleUnit(data.saleUnit), quantity: data.quantity };
  };
  const parseInitialization = (data) => {
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !["productId", "saleUnit", "expectedSetup", "expectedQuantity", "pricePesewas", "notes"].includes(key))) fail("invalid-argument", "Invalid legacy price-initialization request.");
    if (!Number.isSafeInteger(data.expectedQuantity) || data.expectedQuantity < 1) fail("invalid-argument", "Expected quantity must be a positive whole number.");
    return { productId: productId(data.productId), saleUnit: saleUnit(data.saleUnit), expectedSetup: expectedSetup(data.expectedSetup), expectedQuantity: data.expectedQuantity, pricePesewas: positivePesewas(data.pricePesewas, "Initial price"), notes: notes(data.notes) };
  };
  async function checkLegacyPosPrice(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before adding a sale item.");
    const value = parseInspection(request.data);
    const productRef = db.collection("products").doc(value.productId);
    return db.runTransaction(async (transaction) => {
      const [profileSnapshot, productSnapshot, openingSnapshot, provisionalSnapshot] = await Promise.all([transaction.get(db.collection("users").doc(uid)), transaction.get(productRef), transaction.get(db.collection("openingStockProducts").doc(value.productId)), transaction.get(db.collection("provisionalOpeningStockProducts").doc(value.productId))]);
      const profile = profileSnapshot.exists ? profileSnapshot.data() || {} : null;
      if (!profile || !["admin", "sales"].includes(profile.role) || profile.active === false || profile.isActive === false) fail("permission-denied", "This staff account cannot create sales.");
      if (!productSnapshot.exists) fail("not-found", "This product no longer exists. Refresh inventory before adding it.");
      const product = productSnapshot.data() || {};
      if (Number(product.inventorySchemaVersion) === 2) return { status: "secure_checkout" };
      // Count confirmation hands a product back to normal legacy checkout.
      // The provisional audit record intentionally remains, so only a
      // server-confirmed verified Opening Stock setup may pass this guard.
      const verifiedOpening = openingSnapshot.exists && openingSnapshot.data()?.status === "verified";
      if (!verifiedOpening && (openingSnapshot.exists || provisionalSnapshot.exists)) fail("failed-precondition", "This product is in the opening-stock workflow. Use its approved checkout path.");
      const approvedOpening = verifiedOpening ? openingSnapshot.data() || {} : null;
      const setup = verifiedOpening
        ? { baseUnit: String(approvedOpening.baseUnit || "").trim(), bulkUnit: String(approvedOpening.bulkUnit || "").trim(), unitsPerBulk: approvedOpening.unitsPerBulk }
        : { baseUnit: String(product.baseUnit || "").trim(), bulkUnit: String(product.bulkUnit || "").trim(), unitsPerBulk: product.unitsPerBulk };
      if (verifiedOpening) {
        // A review flag is non-authoritative after an Admin-approved setup
        // and physical count. Actual setup or price drift still blocks sale.
        if (!hasVerifiedLegacyPackaging(approvedOpening, value.saleUnit) || !matchesVerifiedOpeningSetup(product, approvedOpening)) {
          fail("failed-precondition", "Verified Opening Stock setup differs from the catalog. Reconcile it before checkout.");
        }
        if (!Number.isSafeInteger(product.quantity) || product.quantity < 1) fail("failed-precondition", "This tracked product has no available stock. Receive or reconcile stock before checkout.");
      } else {
        assertProduct(product, setup, product.quantity, value.saleUnit);
      }
      const baseQuantity = value.saleUnit === "bulk" ? value.quantity * product.unitsPerBulk : value.quantity;
      if (product.quantity < baseQuantity) fail("failed-precondition", "Not enough stock is available for the selected unit.");
      const pricePesewas = approvedLegacyUnitPricePesewas(product, value.saleUnit);
      const approvedPricePesewas = verifiedOpening ? approvedOpeningUnitPricePesewas(approvedOpening, value.saleUnit) : null;
      if (verifiedOpening && (!pricePesewas || pricePesewas !== approvedPricePesewas)) fail("failed-precondition", "Verified Opening Stock price differs from the approved setup. Reconcile it before checkout.");
      return pricePesewas ? { status: verifiedOpening ? "verified_opening_stock" : "approved", saleUnit: value.saleUnit, unitPricePesewas: pricePesewas } : {
        status: "missing_price", saleUnit: value.saleUnit, mayInitialize: profile.role === "admin", expectedSetup: setup, expectedQuantity: product.quantity, existingPrices: prices(product)
      };
    });
  }
  async function initializeLegacyProductPrice(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before initializing a selling price.");
    const value = parseInitialization(request.data);
    const productRef = db.collection("products").doc(value.productId);
    const auditRef = db.collection("priceInitializations").doc();
    return db.runTransaction(async (transaction) => {
      const [profileSnapshot, productSnapshot, openingSnapshot, provisionalSnapshot] = await Promise.all([transaction.get(db.collection("users").doc(uid)), transaction.get(productRef), transaction.get(db.collection("openingStockProducts").doc(value.productId)), transaction.get(db.collection("provisionalOpeningStockProducts").doc(value.productId))]);
      const profile = profileSnapshot.exists ? profileSnapshot.data() || {} : null;
      if (!profile || profile.active === false || profile.isActive === false || profile.role !== "admin") fail("permission-denied", "Only an active Admin can initialize a missing selling price.");
      if (!productSnapshot.exists) fail("not-found", "This product no longer exists. Reload and review it again.");
      if (openingSnapshot.exists || provisionalSnapshot.exists) fail("failed-precondition", "This product already has opening-stock or provisional pricing state; use its approved workflow instead.");
      const product = productSnapshot.data() || {};
      assertProduct(product, value.expectedSetup, value.expectedQuantity, value.saleUnit);
      const cediField = value.saleUnit === "base" ? "sellingPrice" : "bulkSellingPrice";
      const pesewaField = value.saleUnit === "base" ? "sellingPricePesewas" : "bulkSellingPricePesewas";
      if (!isUnset(product[cediField]) || !isUnset(product[pesewaField])) fail("failed-precondition", "This unit already has an approved selling price. Use Price Changes instead.");
      const savedAt = now().toISOString();
      const before = { baseUnit: product.baseUnit, bulkUnit: product.bulkUnit, unitsPerBulk: product.unitsPerBulk, quantity: product.quantity ?? null, ...prices(product) };
      const after = { ...before, [cediField]: value.pricePesewas / 100 };
      transaction.update(productRef, { [cediField]: value.pricePesewas / 100, sellingPriceEffectiveDate: savedAt, sellingPriceUpdatedAt: savedAt, updatedAt: FieldValue.serverTimestamp(), updatedBy: uid });
      transaction.set(auditRef, { id: auditRef.id, productId: value.productId, productName: String(product.name || ""), operation: "legacy_price_initialization", saleUnit: value.saleUnit, before, after, prices: { saleUnit: value.saleUnit, pricePesewas: value.pricePesewas }, notes: value.notes, actor: actor(profile, uid), savedAt, serverSavedAt: FieldValue.serverTimestamp() });
      return { committed: true, auditId: auditRef.id, product: { id: productSnapshot.id, ...product, [cediField]: value.pricePesewas / 100, updatedAt: savedAt, sellingPriceUpdatedAt: savedAt } };
    });
  }
  // Retained for the audited controlled-migration runner. POS intentionally
  // uses the single-unit method above so one missing price never changes its
  // sibling price.
  async function initializeLegacyProductPrices(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before initializing selling prices.");
    const data = request.data;
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !["productId", "expectedSetup", "expectedQuantity", "basePricePesewas", "bulkPricePesewas", "notes"].includes(key))) fail("invalid-argument", "Invalid legacy price-initialization request.");
    if (!Number.isSafeInteger(data.expectedQuantity) || data.expectedQuantity < 1) fail("invalid-argument", "Expected quantity must be a positive whole number.");
    const value = { productId: productId(data.productId), expectedSetup: expectedSetup(data.expectedSetup), expectedQuantity: data.expectedQuantity, basePricePesewas: positivePesewas(data.basePricePesewas, "Base price"), bulkPricePesewas: positivePesewas(data.bulkPricePesewas, "Bulk price"), notes: notes(data.notes) };
    const productRef = db.collection("products").doc(value.productId);
    const auditRef = db.collection("priceInitializations").doc();
    return db.runTransaction(async (transaction) => {
      const [profileSnapshot, productSnapshot, openingSnapshot, provisionalSnapshot] = await Promise.all([transaction.get(db.collection("users").doc(uid)), transaction.get(productRef), transaction.get(db.collection("openingStockProducts").doc(value.productId)), transaction.get(db.collection("provisionalOpeningStockProducts").doc(value.productId))]);
      const profile = profileSnapshot.exists ? profileSnapshot.data() || {} : null;
      if (!profile || profile.active === false || profile.isActive === false || profile.role !== "admin") fail("permission-denied", "Only an active Admin can initialize legacy selling prices.");
      if (!productSnapshot.exists) fail("not-found", "This product no longer exists. Reload and review it again.");
      if (openingSnapshot.exists || provisionalSnapshot.exists) fail("failed-precondition", "This product already has opening-stock or provisional pricing state; use its approved workflow instead.");
      const product = productSnapshot.data() || {};
      assertProduct(product, value.expectedSetup, value.expectedQuantity, "bulk");
      if (Object.values(prices(product)).some((price) => !isUnset(price))) fail("failed-precondition", "Authoritative selling prices are already set. Use Price Changes instead.");
      const savedAt = now().toISOString(); const before = { baseUnit: product.baseUnit, bulkUnit: product.bulkUnit, unitsPerBulk: product.unitsPerBulk, quantity: product.quantity ?? null, ...prices(product) };
      const after = { ...before, sellingPrice: value.basePricePesewas / 100, bulkSellingPrice: value.bulkPricePesewas / 100 };
      transaction.update(productRef, { sellingPrice: after.sellingPrice, bulkSellingPrice: after.bulkSellingPrice, sellingPriceEffectiveDate: savedAt, sellingPriceUpdatedAt: savedAt, updatedAt: FieldValue.serverTimestamp(), updatedBy: uid });
      transaction.set(auditRef, { id: auditRef.id, productId: value.productId, productName: String(product.name || ""), operation: "legacy_price_initialization", before, after, prices: { basePricePesewas: value.basePricePesewas, bulkPricePesewas: value.bulkPricePesewas }, notes: value.notes, actor: actor(profile, uid), savedAt, serverSavedAt: FieldValue.serverTimestamp() });
      return { committed: true, auditId: auditRef.id, product: { id: productSnapshot.id, ...product, ...after, updatedAt: savedAt, sellingPriceUpdatedAt: savedAt } };
    });
  }
  return { checkLegacyPosPrice, initializeLegacyProductPrice, initializeLegacyProductPrices };
}

module.exports = { createLegacyPriceInitializationService };
