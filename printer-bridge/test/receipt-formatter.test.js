const test = require("node:test");
const assert = require("node:assert/strict");
const { buildReceipt } = require("../formatter/receiptFormatter");

test("58mm receipts wrap long fields without dropping them", () => {
  const longReference = "SEC-61136997EDB1-EXTRA-LONG-REFERENCE";
  const longItem = "Very long item name that must remain readable on a narrow receipt";
  const receipt = buildReceipt({
    paperWidthMm: 58,
    receiptId: longReference,
    date: "Friday 17 October 2026 at 12:34:56 PM",
    cashier: "A cashier with a deliberately long display name",
    items: [{ name: longItem, quantity: 1, unit: "exceptionally long unit label", unitPrice: 1, total: 1 }],
    totalAmount: 1,
  });

  assert.match(receipt, /SEC-61136997EDB1-EXTRA-LONG-REFE\nRENCE/);
  assert.match(receipt, /Very long item name that must\nremain readable on a narrow\nreceipt/);
  assert.match(receipt, /1 exceptionally long\nunit label x 1\.00/);
  assert.ok(receipt.split("\n").every((line) => line.length <= 32));
  assert.match(receipt, /Tel: 0241590268 \/ 0538700336/);
  assert.match(receipt, /Merry Christmas and a Prosperous\n\s*New Year!/);
});

test("tax-enabled receipts include the complete tax breakdown", () => {
  const receipt = buildReceipt({
    paperWidthMm: 58,
    items: [],
    tax: {
      enabled: true,
      subtotal: 10,
      nhilRate: 2.5,
      nhilAmount: 0.25,
      getfundRate: 2.5,
      getfundAmount: 0.25,
      vatRate: 15,
      vatAmount: 1.5,
      taxAmount: 2,
    },
    totalAmount: 12,
  });

  assert.match(receipt, /Subtotal\s+GHS 10\.00/);
  assert.match(receipt, /NHIL 2\.5%\s+GHS 0\.25/);
  assert.match(receipt, /GETFund 2\.5%\s+GHS 0\.25/);
  assert.match(receipt, /VAT 15\.0%\s+GHS 1\.50/);
  assert.match(receipt, /Total Tax\s+GHS 2\.00/);
});
