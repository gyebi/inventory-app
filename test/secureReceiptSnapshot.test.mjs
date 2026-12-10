import assert from "node:assert/strict";
import test from "node:test";
import { formatReceiptReference, generateReceiptText } from "../js/services/receiptService.js";

test("receipt uses the immutable server bulk-unit label rather than the canonical bulk token", () => {
  const text = generateReceiptText({
    id: "SEC-TEST", createdAt: "2026-10-16T12:00:00.000Z", totalAmount: 72,
    items: [{ name: "Synthetic Water", quantity: 1, unit: "bulk", unitLabel: "Carton", unitPrice: 60, total: 60 }],
    taxBreakdown: { subtotal: 60, enabled: true, nhilRate: 2.5, getfundRate: 2.5, vatRate: 15, nhilAmount: 1.5, getfundAmount: 1.5, vatAmount: 9, taxAmount: 12, totalAmount: 72 }
  });
  assert.match(text, /Synthetic Water\n1 Carton x 60\.00/);
  assert.doesNotMatch(text, /1 bulk x/);
  assert.match(text, /TOTAL\s+GHS 72\.00/);
});

test("receipt IDs display an eight-character suffix without changing stored IDs", () => {
  const secureId = "SEC-61136997edb1f4aa44770011cc22dd33";
  const openingStockId = "OSL-b2606be1ad6b8974555fb292";

  assert.equal(formatReceiptReference(secureId), "SEC-61136997");
  assert.equal(formatReceiptReference(openingStockId), "OSL-b2606be1");
  assert.equal(formatReceiptReference("SEC-12345678"), "SEC-12345678");
  assert.equal(formatReceiptReference("legacy-sale-1234567890"), "legacy-sale-1234567890");
  assert.equal(formatReceiptReference("unexpected--format"), "unexpected--format");
  assert.equal(formatReceiptReference({}), "N/A");
  assert.match(generateReceiptText({ id: secureId, items: [], totalAmount: 0 }), /Receipt:\nSEC-61136997/);
  assert.match(generateReceiptText({ receiptId: openingStockId, items: [], totalAmount: 0 }), /Receipt:\nOSL-b2606be1/);
});
