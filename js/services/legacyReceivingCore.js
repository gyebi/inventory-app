function receiveQuantity(value, field) {
  const normalized = String(value ?? "").trim();
  if (!normalized) return 0;
  const quantity = Number(normalized);
  if (!Number.isSafeInteger(quantity) || quantity < 0) throw new RangeError(`${field} must be a whole number of zero or more.`);
  return quantity;
}

export function calculateLegacyReceivedQuantity(details = {}) {
  const { bulkQuantityReceived, looseBaseQuantityReceived, unitsPerBulk } = /** @type {any} */ (details);
  const conversion = Number(unitsPerBulk);
  if (!Number.isSafeInteger(conversion) || conversion < 1) throw new RangeError("Product pack conversion must be a whole number of at least one.");
  const bulkQuantity = receiveQuantity(bulkQuantityReceived, "Bulk quantity");
  const looseQuantity = receiveQuantity(looseBaseQuantityReceived, "Loose base quantity");
  if (bulkQuantity > Math.floor(Number.MAX_SAFE_INTEGER / conversion)) throw new RangeError("Received quantity is too large.");
  const bulkBaseQuantity = bulkQuantity * conversion;
  if (looseQuantity > Number.MAX_SAFE_INTEGER - bulkBaseQuantity) throw new RangeError("Received quantity is too large.");
  const quantityReceived = bulkBaseQuantity + looseQuantity;
  if (quantityReceived < 1) throw new RangeError("Enter bulk, loose, or both quantities for this line.");
  return { bulkQuantityReceived: bulkQuantity, looseBaseQuantityReceived: looseQuantity, unitsPerBulk: conversion, bulkBaseQuantity, quantityReceived };
}

function storedPositivePrice(value) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

export function isLegacyBulkPricingEnabled(product = {}) {
  if (product?.bulkEnabled === false) return false;
  if (product?.bulkEnabled === true) return true;

  // Products created before bulkEnabled was introduced are bulk-capable only
  // when their existing packaging details say so.
  return Boolean(String(product?.bulkUnit || "").trim()) &&
    Number.isSafeInteger(Number(product?.unitsPerBulk)) && Number(product.unitsPerBulk) > 0;
}

export function parseLegacyInitialSellingPrice(value) {
  const normalized = String(value ?? "").trim();
  if (!normalized || !/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const [whole, fraction = ""] = normalized.split(".");
  const pesewas = Number(whole) * 100 + Number((fraction + "00").slice(0, 2));
  return Number.isSafeInteger(pesewas) && pesewas > 0 ? pesewas / 100 : null;
}

function resolveMissingPrice(candidates, label) {
  const supplied = candidates.filter((value) => String(value ?? "").trim() !== "");
  if (!supplied.length) throw new RangeError(`Enter a selling price per ${label}.`);

  const prices = supplied.map(parseLegacyInitialSellingPrice);
  if (prices.some((price) => price === null)) {
    throw new RangeError(`Enter a positive selling price per ${label} with at most two decimal places.`);
  }
  if (new Set(prices).size > 1) {
    throw new RangeError(`Repeated product lines must use the same initial selling price per ${label}.`);
  }
  return prices[0];
}

/**
 * Resolves independently-entered legacy price initialisation values. Existing
 * values always win; this makes the result safe to use against a fresh product
 * snapshot inside a Firestore transaction.
 */
export function resolveLegacyPriceInitialization(product = {}, candidates = []) {
  const basePrice = storedPositivePrice(product.sellingPrice);
  const bulkEnabled = isLegacyBulkPricingEnabled(product);
  const bulkPrice = bulkEnabled ? storedPositivePrice(product.bulkSellingPrice) : null;
  const baseUnit = String(product.baseUnit || "base unit").trim() || "base unit";
  const bulkUnit = String(product.bulkUnit || "bulk unit").trim() || "bulk unit";
  const baseCandidates = candidates.map((candidate) => candidate?.baseSellingPrice);
  const bulkCandidates = candidates.map((candidate) => candidate?.bulkSellingPrice);
  const resolvedBasePrice = basePrice ?? resolveMissingPrice(baseCandidates, baseUnit);
  const resolvedBulkPrice = bulkEnabled
    ? (bulkPrice ?? resolveMissingPrice(bulkCandidates, bulkUnit))
    : null;

  return {
    basePrice: resolvedBasePrice,
    bulkPrice: resolvedBulkPrice,
    bulkEnabled,
    initializedBasePrice: basePrice === null,
    initializedBulkPrice: bulkEnabled && bulkPrice === null
  };
}
