import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateLegacyReceivedQuantity,
  isLegacyBulkPricingEnabled,
  parseLegacyInitialSellingPrice,
  resolveLegacyPriceInitialization
} from "../js/services/legacyReceivingCore.js";

test("legacy receiving combines bulk and loose units once while blank fields remain zero", () => {
  assert.deepEqual(calculateLegacyReceivedQuantity({ bulkQuantityReceived: "2", looseBaseQuantityReceived: "3", unitsPerBulk: 12 }), {
    bulkQuantityReceived: 2, looseBaseQuantityReceived: 3, unitsPerBulk: 12, bulkBaseQuantity: 24, quantityReceived: 27
  });
  assert.equal(calculateLegacyReceivedQuantity({ bulkQuantityReceived: "", looseBaseQuantityReceived: "3", unitsPerBulk: 12 }).quantityReceived, 3);
  assert.equal(calculateLegacyReceivedQuantity({ bulkQuantityReceived: "2", looseBaseQuantityReceived: "", unitsPerBulk: 12 }).quantityReceived, 24);
  assert.throws(() => calculateLegacyReceivedQuantity({ bulkQuantityReceived: "", looseBaseQuantityReceived: "", unitsPerBulk: 12 }), /bulk, loose, or both/i);
  assert.throws(() => calculateLegacyReceivedQuantity({ bulkQuantityReceived: "1.5", looseBaseQuantityReceived: "", unitsPerBulk: 12 }), /whole number/i);
  assert.throws(() => calculateLegacyReceivedQuantity({ bulkQuantityReceived: "-1", looseBaseQuantityReceived: "", unitsPerBulk: 12 }), /whole number/i);
});

test("legacy receiving initializes base and bulk prices independently", () => {
  const result = resolveLegacyPriceInitialization(
    { baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12 },
    [{ baseSellingPrice: "3", bulkSellingPrice: "32" }]
  );

  assert.deepEqual(result, {
    basePrice: 3,
    bulkPrice: 32,
    bulkEnabled: true,
    initializedBasePrice: true,
    initializedBulkPrice: true
  });
});

test("legacy receiving initializes either missing price without deriving the other", () => {
  assert.deepEqual(
    resolveLegacyPriceInitialization(
      { baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12, sellingPrice: 3 },
      [{ bulkSellingPrice: "32" }]
    ),
    { basePrice: 3, bulkPrice: 32, bulkEnabled: true, initializedBasePrice: false, initializedBulkPrice: true }
  );
  assert.deepEqual(
    resolveLegacyPriceInitialization(
      { baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12, bulkSellingPrice: 32 },
      [{ baseSellingPrice: "3" }]
    ),
    { basePrice: 3, bulkPrice: 32, bulkEnabled: true, initializedBasePrice: true, initializedBulkPrice: false }
  );
});

test("legacy receiving preserves prices already set by another operation", () => {
  const result = resolveLegacyPriceInitialization(
    { baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12, sellingPrice: 4, bulkSellingPrice: 40 },
    [{ baseSellingPrice: "3", bulkSellingPrice: "32" }]
  );

  assert.deepEqual(result, {
    basePrice: 4,
    bulkPrice: 40,
    bulkEnabled: true,
    initializedBasePrice: false,
    initializedBulkPrice: false
  });
});

test("legacy pricing supports old bulk products and excludes individual-only products", () => {
  assert.equal(isLegacyBulkPricingEnabled({ bulkUnit: "Pack", unitsPerBulk: 12 }), true);
  assert.equal(isLegacyBulkPricingEnabled({ bulkEnabled: false, bulkUnit: "Pack", unitsPerBulk: 12 }), false);
  assert.deepEqual(
    resolveLegacyPriceInitialization(
      { baseUnit: "Bottle", bulkEnabled: false, sellingPrice: 3 },
      [{ bulkSellingPrice: "32" }]
    ),
    { basePrice: 3, bulkPrice: null, bulkEnabled: false, initializedBasePrice: false, initializedBulkPrice: false }
  );
});

test("legacy price initialization rejects invalid decimals and conflicting repeated-product prices", () => {
  assert.equal(parseLegacyInitialSellingPrice("3.00"), 3);
  assert.equal(parseLegacyInitialSellingPrice("3.001"), null);
  assert.equal(parseLegacyInitialSellingPrice("0"), null);
  assert.throws(
    () => resolveLegacyPriceInitialization(
      { baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12 },
      [{ baseSellingPrice: "3", bulkSellingPrice: "32" }, { baseSellingPrice: "3.50", bulkSellingPrice: "32" }]
    ),
    /Repeated product lines/
  );
});
