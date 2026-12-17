"use strict";

// Packaging changes are not ordinary product edits. A historical quantity is
// expressed in the product's old base unit, so a reviewer must enter a fresh
// physical count in the proposed base unit. This prevents an old aggregate
// from being silently reinterpreted when a pack conversion changes.
function createLegacyPackagingReviewService({ db, FieldValue, HttpsError, now = () => new Date() }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const text = (value, label, { required = false, max = 80 } = {}) => {
    const result = String(value ?? "").trim();
    if (required && !result) fail("invalid-argument", `${label} is required.`);
    if (result.length > max) fail("invalid-argument", `${label} is too long.`);
    return result;
  };
  const integer = (value, label, { min = 0, max = 1000000 } = {}) => {
    if (!Number.isSafeInteger(value) || value < min || value > max) fail("invalid-argument", `${label} must be a whole number from ${min} to ${max}.`);
    return value;
  };
  const productId = (value) => {
    const result = text(value, "productId", { required: true, max: 128 });
    if (result.includes("/")) fail("invalid-argument", "productId must be a document ID.");
    return result;
  };
  const packaging = (value, label) => {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !["baseUnit", "bulkUnit", "unitsPerBulk"].includes(key))) fail("invalid-argument", `${label} must contain only baseUnit, bulkUnit, and unitsPerBulk.`);
    return {
      baseUnit: text(value.baseUnit, `${label}.baseUnit`, { required: true, max: 80 }),
      bulkUnit: text(value.bulkUnit, `${label}.bulkUnit`, { required: true, max: 80 }),
      unitsPerBulk: integer(value.unitsPerBulk, `${label}.unitsPerBulk`, { min: 1 })
    };
  };
  const samePackaging = (left, right) => left.baseUnit === right.baseUnit && left.bulkUnit === right.bulkUnit && left.unitsPerBulk === right.unitsPerBulk;
  const actor = (profile, uid) => ({ uid, fullName: String(profile.fullName || profile.displayName || profile.username || uid), username: String(profile.username || ""), role: profile.role });
  const productPackaging = (product) => ({ baseUnit: String(product.baseUnit || "").trim(), bulkUnit: String(product.bulkUnit || "").trim(), unitsPerBulk: product.unitsPerBulk });

  function parse(data) {
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !["productId", "expected", "proposed", "reconciledBaseQuantity", "notes"].includes(key))) fail("invalid-argument", "Invalid packaging review request.");
    if (!data.expected || typeof data.expected !== "object" || Array.isArray(data.expected) || Object.keys(data.expected).some((key) => !["packaging", "quantity"].includes(key))) fail("invalid-argument", "Expected product setup is required.");
    return {
      productId: productId(data.productId),
      expected: { packaging: packaging(data.expected.packaging, "expected.packaging"), quantity: integer(data.expected.quantity, "expected.quantity") },
      proposed: packaging(data.proposed, "proposed"),
      reconciledBaseQuantity: integer(data.reconciledBaseQuantity, "reconciledBaseQuantity"),
      notes: text(data.notes, "notes", { required: true, max: 4000 })
    };
  }

  async function reviewLegacyProductPackaging(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before reviewing packaging.");
    const value = parse(request.data);
    const productRef = db.collection("products").doc(value.productId);
    const auditRef = db.collection("packagingReviews").doc();
    return db.runTransaction(async (transaction) => {
      const [profileSnapshot, modeSnapshot, productSnapshot, openingSnapshot, provisionalSnapshot] = await Promise.all([
        transaction.get(db.collection("users").doc(uid)),
        transaction.get(db.collection("settings").doc("secureSales")),
        transaction.get(productRef),
        transaction.get(db.collection("openingStockProducts").doc(value.productId)),
        transaction.get(db.collection("provisionalOpeningStockProducts").doc(value.productId))
      ]);
      const profile = profileSnapshot.exists ? profileSnapshot.data() || {} : null;
      if (!profile || profile.role !== "admin" || profile.active === false || profile.isActive === false) fail("permission-denied", "Only an active Admin can review product packaging.");
      if (modeSnapshot.exists && modeSnapshot.data()?.enabled === true) fail("failed-precondition", "Secure inventory mode is enabled; use its authoritative inventory workflow.");
      if (!productSnapshot.exists) fail("not-found", "Product was not found. Reload Products and try again.");
      if (openingSnapshot.exists || provisionalSnapshot.exists) fail("failed-precondition", "This product is in an opening-stock workflow. Complete or cancel that workflow before changing packaging.");
      const product = productSnapshot.data() || {};
      if (Number(product.inventorySchemaVersion) === 2) fail("failed-precondition", "Authoritative v2 products cannot use the legacy packaging workflow.");
      if (product.active === false || product.isActive === false) fail("failed-precondition", "Inactive products cannot be reviewed.");
      const current = { packaging: productPackaging(product), quantity: integer(Number(product.quantity || 0), "product quantity") };
      if (!samePackaging(current.packaging, value.expected.packaging) || current.quantity !== value.expected.quantity) fail("aborted", "Product units or stock changed since this review started. Reload it before saving.");
      if (value.proposed.baseUnit.toLowerCase() === "each" && value.proposed.bulkUnit.toLowerCase() === "each" && value.proposed.unitsPerBulk === 1) fail("failed-precondition", "Each / Each ×1 remains unresolved. Enter the verified base unit, bulk unit, and pack size.");

      const savedAt = now().toISOString();
      const baseUnitChanged = current.packaging.baseUnit !== value.proposed.baseUnit;
      const stockImpact = {
        oldQuantity: current.quantity,
        oldBaseUnit: current.packaging.baseUnit,
        reconciledQuantity: value.reconciledBaseQuantity,
        newBaseUnit: value.proposed.baseUnit,
        baseUnitChanged,
        quantityDelta: baseUnitChanged ? null : value.reconciledBaseQuantity - current.quantity,
        reconciliationMethod: "explicit_physical_count"
      };
      const before = { ...current, packagingNeedsReview: product.packagingNeedsReview === true, bulkEnabled: product.bulkEnabled !== false };
      const after = { packaging: value.proposed, quantity: value.reconciledBaseQuantity, packagingNeedsReview: false, bulkEnabled: true };
      transaction.update(productRef, {
        baseUnit: value.proposed.baseUnit,
        bulkUnit: value.proposed.bulkUnit,
        unitsPerBulk: value.proposed.unitsPerBulk,
        bulkEnabled: true,
        packagingNeedsReview: false,
        quantity: value.reconciledBaseQuantity,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: uid
      });
      transaction.set(auditRef, {
        id: auditRef.id,
        operation: "legacy_packaging_review_and_stock_reconciliation",
        productId: value.productId,
        productName: String(product.name || value.productId),
        before,
        proposed: value.proposed,
        after,
        stockImpact,
        notes: value.notes,
        actor: actor(profile, uid),
        savedAt,
        serverSavedAt: FieldValue.serverTimestamp()
      });
      return {
        committed: true,
        auditId: auditRef.id,
        product: { id: productSnapshot.id, ...product, ...after.packaging, quantity: after.quantity, packagingNeedsReview: false, bulkEnabled: true, updatedAt: savedAt },
        before,
        after,
        stockImpact
      };
    });
  }

  return { reviewLegacyProductPackaging };
}

module.exports = { createLegacyPackagingReviewService };
