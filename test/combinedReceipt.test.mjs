import test from "node:test";
import assert from "node:assert/strict";
import receiptContent from "../shared/receiptContent.cjs";

test("combined receipt labels component references without manufacturing a sale", () => {
  const text = receiptContent.buildReceiptText({
    combinedReceipt: true,
    id: "LEG-abcdef0123456789, OSL-123456789abcdef0",
    componentSaleIds: ["LEG-abcdef0123456789", "OSL-123456789abcdef0"],
    createdAt: "2026-12-11T10:00:00.000Z", createdBy: { fullName: "Cashier" },
    items: [{ name: "Verified", quantity: 1, unit: "piece", unitPrice: 10, total: 10 }, { name: "Opening", quantity: 1, unit: "box", unitPrice: 5, total: 5 }],
    totalAmount: 15,
    taxBreakdown: { combinedSnapshots: true, pricingBasis: "component snapshots", enabled: true, taxAmount: 1.5 }
  });
  assert.match(text, /MULTI-SALE CUSTOMER RECEIPT/);
  assert.match(text, /LEG-abcdef01/);
  assert.match(text, /OSL-12345678/);
  assert.match(text, /Saved component tax/);
});
