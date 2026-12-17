"use strict";

// Legacy products store approved selling prices in Cedis. A receipt price,
// a cost price, and the other sale unit's price are never selling-price
// fallbacks.
function cedisToPesewas(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const pesewas = Math.round(amount * 100);
  return pesewas > 0 && pesewas === amount * 100 ? pesewas : null;
}

function approvedLegacyUnitPricePesewas(product = {}, saleUnit) {
  if (saleUnit !== "base" && saleUnit !== "bulk") return null;
  if (saleUnit === "bulk" && product.bulkEnabled === false) return null;
  return cedisToPesewas(saleUnit === "base" ? product.sellingPrice : product.bulkSellingPrice);
}

function hasVerifiedLegacyPackaging(product = {}, saleUnit) {
  const baseUnit = String(product.baseUnit || "").trim();
  if (!baseUnit) return false;
  if (saleUnit === "base") return true;
  return product.bulkEnabled !== false && String(product.bulkUnit || "").trim() !== "" &&
    Number.isSafeInteger(product.unitsPerBulk) && product.unitsPerBulk >= 1;
}

function hasUnresolvedEachPackaging(product = {}) {
  const base = String(product.baseUnit || "").trim().toLowerCase();
  const bulk = String(product.bulkUnit || "").trim().toLowerCase();
  return product.packagingNeedsReview === true ||
    (base === "each" && bulk === "each" && Number(product.unitsPerBulk || 0) === 1);
}

module.exports = { cedisToPesewas, approvedLegacyUnitPricePesewas, hasVerifiedLegacyPackaging, hasUnresolvedEachPackaging };
