import assert from "node:assert/strict";
import test from "node:test";
import { buildPriceChangeRequest, priceToPesewas, productPricePesewas, supportsBulkPriceChanges } from "../js/services/priceChangeCore.mjs";

const product = { id: "water", baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12, sellingPrice: 3, bulkSellingPrice: 32 };
test("builds independent base and bulk changes without deriving either", () => { const request = buildPriceChangeRequest({ product, baseInput: "3.50", bulkInput: "33", notes: "new supplier" }); assert.deepEqual(request.changes, { basePricePesewas: 350, bulkPricePesewas: 3300 }); assert.deepEqual(request.expectedPrices, { basePricePesewas: 300, bulkPricePesewas: 3200 }); });
test("allows either independent field, rejects no-op and validates two decimals", () => { assert.deepEqual(buildPriceChangeRequest({ product, bulkInput: "33" }).changes, { bulkPricePesewas: 3300 }); assert.throws(() => buildPriceChangeRequest({ product }), /at least one/); assert.throws(() => priceToPesewas("3.001"), /at most two/); assert.throws(() => buildPriceChangeRequest({ product, baseInput: "3" }), /unchanged/); });
test("identifies individual-only and legacy bulk-capable products", () => { assert.equal(supportsBulkPriceChanges({ ...product, bulkEnabled: false }), false); assert.equal(supportsBulkPriceChanges(product), true); assert.equal(productPricePesewas({ ...product, inventorySchemaVersion: 2, sellingPricePesewas: 300, bulkSellingPricePesewas: 3200 }, "bulk"), 3200); });
