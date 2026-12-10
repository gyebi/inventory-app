"use strict";

// Price changes are intentionally server-authoritative.  The client supplies
// the prices it displayed, but this service re-reads them in the transaction
// before making any change so an older screen cannot overwrite a newer one.
function createPriceChangeService({ db, FieldValue, HttpsError }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

  const money = (value, field, { nullable = false } = {}) => {
    if (nullable && value === null) return null;
    if (!Number.isSafeInteger(value) || value < 1) fail("invalid-argument", `${field} must be a positive whole pesewa amount.`);
    return value;
  };

  const productId = (value) => {
    const normalized = String(value || "").trim();
    if (!normalized || normalized.length > 128 || normalized.includes("/")) fail("invalid-argument", "A valid product ID is required.");
    return normalized;
  };

  const notes = (value) => {
    const normalized = String(value || "").trim();
    if (normalized.length > 4000) fail("invalid-argument", "Notes must be 4,000 characters or fewer.");
    return normalized;
  };

  const readInput = (data) => {
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !["productId", "expectedPrices", "changes", "notes"].includes(key))) {
      fail("invalid-argument", "Invalid price-change request.");
    }
    const expected = data.expectedPrices;
    const changes = data.changes;
    if (!expected || typeof expected !== "object" || Array.isArray(expected) || Object.keys(expected).some((key) => !["basePricePesewas", "bulkPricePesewas"].includes(key))) fail("invalid-argument", "Expected prices are required.");
    if (!changes || typeof changes !== "object" || Array.isArray(changes) || Object.keys(changes).some((key) => !["basePricePesewas", "bulkPricePesewas"].includes(key))) fail("invalid-argument", "Enter at least one new price.");
    const normalizedChanges = {};
    for (const key of ["basePricePesewas", "bulkPricePesewas"]) {
      if (!hasOwn(changes, key)) continue;
      normalizedChanges[key] = money(changes[key], key);
    }
    if (Object.keys(normalizedChanges).length === 0) fail("invalid-argument", "Enter at least one new price.");
    const normalizedExpected = {};
    for (const key of ["basePricePesewas", "bulkPricePesewas"]) {
      if (!hasOwn(expected, key)) continue;
      normalizedExpected[key] = money(expected[key], key, { nullable: true });
    }
    return { productId: productId(data.productId), expectedPrices: normalizedExpected, changes: normalizedChanges, notes: notes(data.notes) };
  };

  const supportsBulk = (product) => product.bulkEnabled !== false && typeof product.bulkUnit === "string" && product.bulkUnit.trim() !== "" && Number.isSafeInteger(product.unitsPerBulk) && product.unitsPerBulk >= 1;
  const cedisToPesewas = (value) => {
    const amount = Number(value);
    return Number.isFinite(amount) && amount > 0 && Math.round(amount * 100) === amount * 100 ? Math.round(amount * 100) : null;
  };
  const currentPrices = (product) => Number(product.inventorySchemaVersion) === 2
    ? { basePricePesewas: moneyOrNull(product.sellingPricePesewas), bulkPricePesewas: moneyOrNull(product.bulkSellingPricePesewas) }
    : { basePricePesewas: cedisToPesewas(product.sellingPrice), bulkPricePesewas: cedisToPesewas(product.bulkSellingPrice) };
  const moneyOrNull = (value) => Number.isSafeInteger(value) && value > 0 ? value : null;
  const actor = (profile, uid) => ({ uid, fullName: String(profile.fullName || profile.displayName || profile.username || uid), username: String(profile.username || ""), role: profile.role });

  async function updateProductPrices(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before changing prices.");
    const input = readInput(request.data);
    const productRef = db.collection("products").doc(input.productId);
    const openingSetupRef = db.collection("openingStockProducts").doc(input.productId);
    const auditRef = db.collection("priceChanges").doc(`price_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`);

    return db.runTransaction(async (transaction) => {
      const [profileSnapshot, productSnapshot, openingSetupSnapshot] = await Promise.all([
        transaction.get(db.collection("users").doc(uid)), transaction.get(productRef), transaction.get(openingSetupRef)
      ]);
      const profile = profileSnapshot.exists ? profileSnapshot.data() || {} : null;
      if (!profile || profile.active === false || profile.isActive === false || !["admin", "manager"].includes(profile.role)) fail("permission-denied", "Only an active Admin or Manager can change selling prices.");
      if (!productSnapshot.exists) fail("not-found", "This product no longer exists. Reload and try again.");
      const product = productSnapshot.data() || {};
      const openingSetup = openingSetupSnapshot.exists && openingSetupSnapshot.data()?.status === "unverified" ? openingSetupSnapshot.data() || {} : null;
      const priceSource = openingSetup
        ? { ...product, inventorySchemaVersion: 2, sellingPricePesewas: openingSetup.basePricePesewas, bulkSellingPricePesewas: openingSetup.bulkPricePesewas, bulkEnabled: openingSetup.bulkEnabled, bulkUnit: openingSetup.bulkUnit, unitsPerBulk: openingSetup.unitsPerBulk }
        : product;
      const bulkEnabled = supportsBulk(priceSource);
      if (hasOwn(input.changes, "bulkPricePesewas") && !bulkEnabled) fail("failed-precondition", "This individual-only product has no bulk price.");
      const current = currentPrices(priceSource);
      const changed = {};
      for (const key of Object.keys(input.changes)) {
        if (current[key] !== input.expectedPrices[key]) fail("aborted", "Selling prices changed after this screen was opened. Reload, review the current prices, and try again.");
        if (current[key] === input.changes[key]) fail("failed-precondition", "The submitted price is unchanged. Enter a different price.");
        changed[key] = { oldPricePesewas: current[key], newPricePesewas: input.changes[key] };
      }
      if (Object.keys(changed).length === 0) fail("failed-precondition", "No selling prices changed.");

      const update = { updatedAt: FieldValue.serverTimestamp(), sellingPriceUpdatedAt: FieldValue.serverTimestamp() };
      if (changed.basePricePesewas && !openingSetup) {
        update.sellingPrice = changed.basePricePesewas.newPricePesewas / 100;
        if (Number(product.inventorySchemaVersion) === 2) update.sellingPricePesewas = changed.basePricePesewas.newPricePesewas;
      }
      if (changed.bulkPricePesewas && !openingSetup) {
        update.bulkSellingPrice = changed.bulkPricePesewas.newPricePesewas / 100;
        if (Number(product.inventorySchemaVersion) === 2) update.bulkSellingPricePesewas = changed.bulkPricePesewas.newPricePesewas;
      }
      const savedAt = new Date().toISOString();
      const audit = { id: auditRef.id, productId: input.productId, productName: String(product.name || ""), pricingSource: openingSetup ? "opening_stock_approval" : "product", changes: changed, notes: input.notes, actor: actor(profile, uid), savedAt, createdAt: savedAt, serverSavedAt: FieldValue.serverTimestamp() };
      if (openingSetup) {
        const setupUpdate = { updatedAt: FieldValue.serverTimestamp(), updatedBy: actor(profile, uid) };
        if (changed.basePricePesewas) setupUpdate.basePricePesewas = changed.basePricePesewas.newPricePesewas;
        if (changed.bulkPricePesewas) setupUpdate.bulkPricePesewas = changed.bulkPricePesewas.newPricePesewas;
        transaction.update(openingSetupRef, setupUpdate);
      } else transaction.update(productRef, update);
      transaction.set(auditRef, audit);
      return { committed: true, priceChange: audit, product: openingSetup ? { id: productSnapshot.id, ...product } : { id: productSnapshot.id, ...product, ...update, updatedAt: savedAt, sellingPriceUpdatedAt: savedAt }, openingStockSetup: openingSetup ? { productId: input.productId, ...openingSetup, ...(changed.basePricePesewas ? { basePricePesewas: changed.basePricePesewas.newPricePesewas } : {}), ...(changed.bulkPricePesewas ? { bulkPricePesewas: changed.bulkPricePesewas.newPricePesewas } : {}) } : null };
    });
  }

  return { updateProductPrices };
}

module.exports = { createPriceChangeService };
