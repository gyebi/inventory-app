import assert from "node:assert/strict";
import test from "node:test";
import { buildProvisionalCartLine, buildProvisionalSaleDetails, supportsProvisionalSaleDetails } from "../js/services/provisionalSaleContract.mjs";

test("provisional cart payload keeps packaging separate from the selected base sale unit", () => {
  const noPackaging = buildProvisionalCartLine({
    productId: "water", quantity: "3", expectedRevision: 0,
    draft: { baseUnit: "Bottle", saleUnit: "base", bulkUnit: "", unitsPerBulk: "", unitPrice: "3" }
  });
  assert.deepEqual(noPackaging.details, { baseUnit: "Bottle", saleUnit: "base", unitPricePesewas: 300 });

  // This is the actual UI state after the cashier switches Bulk to Base: the
  // product's known packaging remains, but its independently entered bottle
  // price is retained for the base line.
  const baseWithPackaging = buildProvisionalCartLine({
    productId: "water", quantity: "3", expectedRevision: 4,
    draft: { baseUnit: "Bottle", saleUnit: "base", bulkUnit: "Pack", unitsPerBulk: "16", unitPrice: "3.00" }
  });
  assert.deepEqual(baseWithPackaging.details, {
    baseUnit: "Bottle", saleUnit: "base", bulkUnit: "Pack", unitsPerBulk: 16, unitPricePesewas: 300
  });

  const pack = buildProvisionalSaleDetails({
    baseUnit: "Bottle", saleUnit: "bulk", bulkUnit: "Pack", unitsPerBulk: "16", unitPrice: "32.50"
  });
  assert.deepEqual(pack, {
    baseUnit: "Bottle", saleUnit: "bulk", bulkUnit: "Pack", unitsPerBulk: 16, unitPricePesewas: 3250
  });
  assert.equal(supportsProvisionalSaleDetails(1, noPackaging.details), true);
  assert.equal(supportsProvisionalSaleDetails(1, baseWithPackaging.details), false);
  assert.equal(supportsProvisionalSaleDetails(2, baseWithPackaging.details), true);
});

test("provisional cart payload requires valid packaging only for a bulk sale or supplied metadata", () => {
  assert.throws(() => buildProvisionalSaleDetails({
    baseUnit: "Bottle", saleUnit: "bulk", bulkUnit: "", unitsPerBulk: "", unitPrice: "32"
  }), /Bulk sales require/);
  assert.throws(() => buildProvisionalSaleDetails({
    baseUnit: "Bottle", saleUnit: "base", bulkUnit: "Pack", unitsPerBulk: "", unitPrice: "3"
  }), /supplied together/);
});
