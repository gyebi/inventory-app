// Packaging describes the product. The sale unit describes only this line.
// A base sale may therefore retain known bulk packaging, but never inherits a
// price from the other unit.
export const PROVISIONAL_SHARED_PACKAGING_CONTRACT_VERSION = 2;

/** @param {unknown} value @param {string} field */
function requiredLabel(value, field) {
  const label = String(value ?? "").trim();
  if (!label || label.length > 40 || /[\x00-\x1f\x7f]/.test(label)) {
    throw new RangeError(`${field} is required.`);
  }
  return label;
}

/**
 * @param {{bulkUnit?: unknown, unitsPerBulk?: unknown}} values
 * @returns {{bulkUnit: string, unitsPerBulk: number}|null}
 */
function optionalPackaging({ bulkUnit, unitsPerBulk }) {
  const label = String(bulkUnit ?? "").trim();
  const conversionText = String(unitsPerBulk ?? "").trim();
  const hasLabel = label.length > 0;
  const hasConversion = conversionText.length > 0;
  if (!hasLabel && !hasConversion) return null;
  if (!hasLabel || !hasConversion) throw new RangeError("Bulk unit and conversion must be supplied together.");
  if (label.length > 40 || /[\x00-\x1f\x7f]/.test(label)) throw new RangeError("Bulk-unit label is invalid.");
  const conversion = Number(conversionText);
  if (!Number.isSafeInteger(conversion) || conversion < 1 || conversion > 1000000) {
    throw new RangeError("Base units per bulk must be a whole number.");
  }
  return { bulkUnit: label, unitsPerBulk: conversion };
}

/** @param {unknown} value */
function pricePesewas(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 || Math.round(amount * 100) !== amount * 100) {
    throw new RangeError("Selling price must be a positive amount with at most two decimal places.");
  }
  const pesewas = Math.round(amount * 100);
  if (!Number.isSafeInteger(pesewas) || pesewas > 1000000000) throw new RangeError("Selling price is outside the supported range.");
  return pesewas;
}

/**
 * @param {{baseUnit?: unknown, saleUnit?: unknown, bulkUnit?: unknown, unitsPerBulk?: unknown, unitPrice?: unknown}} draft
 */
export function buildProvisionalSaleDetails(draft = {}) {
  const saleUnit = draft.saleUnit;
  if (saleUnit !== "base" && saleUnit !== "bulk") throw new RangeError("Choose a supported sale unit.");
  const baseUnit = requiredLabel(draft.baseUnit, "Base-unit label");
  const packaging = optionalPackaging(draft);
  if (saleUnit === "bulk" && !packaging) throw new RangeError("Bulk sales require a bulk unit and conversion.");
  if (packaging && baseUnit.toLowerCase() === packaging.bulkUnit.toLowerCase() && packaging.unitsPerBulk !== 1) {
    throw new RangeError("Identical base and bulk labels require a conversion of one.");
  }
  return {
    baseUnit,
    saleUnit,
    ...(packaging || {}),
    unitPricePesewas: pricePesewas(draft.unitPrice)
  };
}

/**
 * @param {{productId?: unknown, quantity?: unknown, expectedRevision?: unknown, draft?: {baseUnit?: unknown, saleUnit?: unknown, bulkUnit?: unknown, unitsPerBulk?: unknown, unitPrice?: unknown}}} input
 */
export function buildProvisionalCartLine({ productId, quantity, expectedRevision, draft = {} } = {}) {
  const id = String(productId ?? "").trim();
  if (!id || id.length > 128 || id.includes("/")) throw new RangeError("A product is required.");
  const parsedQuantity = Number(quantity);
  if (!Number.isSafeInteger(parsedQuantity) || parsedQuantity < 1 || parsedQuantity > 1000000) {
    throw new RangeError("Quantity must be a whole number.");
  }
  const revision = Number(expectedRevision);
  if (!Number.isSafeInteger(revision) || revision < 0 || revision > 1000000000) throw new RangeError("Product details changed. Reload before adding the sale.");
  const details = buildProvisionalSaleDetails(draft);
  return { productId: id, quantity: parsedQuantity, details, expectedRevision: revision };
}

/** @param {unknown} contractVersion @param {{bulkUnit?: unknown}|null|undefined} details */
export function supportsProvisionalSaleDetails(contractVersion, details) {
  // Version 1 rejected packaging on base lines. A bare base line remains
  // compatible, but any retained packaging requires the shared-packaging
  // Function contract added in version 2.
  return !details?.bulkUnit || Number(contractVersion) >= PROVISIONAL_SHARED_PACKAGING_CONTRACT_VERSION;
}
