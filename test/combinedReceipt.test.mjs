import test from "node:test";
import assert from "node:assert/strict";
import receiptContent from "../shared/receiptContent.cjs";
import { buildCombinedReceipt } from "../js/services/combinedReceiptService.js";

const inclusiveTax = ({ vat, nhil, getfund, total, vatRate = 15, nhilRate = 2.5, getfundRate = 2.5 } = {}) => ({
  enabled: true, pricingBasis: "inclusive", vatRateBasisPoints: vatRate * 100,
  nhilRateBasisPoints: nhilRate * 100, getfundRateBasisPoints: getfundRate * 100,
  vatAmountPesewas: vat, nhilAmountPesewas: nhil, getfundAmountPesewas: getfund,
  taxAmountPesewas: total,
});

function savedAttempt() {
  return {
    response: {
      groups: [
        {
          type: "legacy", status: "completed", saleId: "LEG-abcdef0123456789",
          items: [{ productId: "five-star", unit: "base", originalIndex: 1 }],
          // Deliberately no `id`: saleId is the persisted component reference.
          sale: {
            createdAt: "2026-12-11T10:00:00.000Z", createdBy: { fullName: "Cashier" },
            totalAmountPesewas: 600, taxSettingsSnapshot: inclusiveTax({ vat: 75, nhil: 13, getfund: 12, total: 100 }),
            items: [{ productId: "five-star", name: "5Star Chocomalt", quantity: 3, saleUnit: "base", unit: "Each", unitPrice: 2, lineTotalPesewas: 600, total: 6 }]
          }
        },
        {
          type: "opening", status: "completed", saleId: "OSL-123456789abcdef0",
          items: [{ productId: "bigoo", unit: "base", originalIndex: 0 }],
          sale: {
            openingStock: true, createdAt: "2026-12-11T10:01:00.000Z", createdBy: { fullName: "Cashier" },
            totalAmountPesewas: 400, taxSettingsSnapshot: inclusiveTax({ vat: 50, nhil: 8, getfund: 9, total: 67 }),
            items: [{ productId: "bigoo", name: "Bigoo", quantity: 1, saleUnit: "base", unit: "Can", unitPrice: 4, lineTotalPesewas: 400, total: 4 }]
          }
        }
      ]
    }
  };
}

test("combined receipt propagates saved sale references, source sections, and rounded component tax snapshots", () => {
  const combined = buildCombinedReceipt(savedAttempt());
  const text = receiptContent.buildReceiptText(combined);

  assert.deepEqual(combined.componentSaleIds, ["LEG-abcdef0123456789", "OSL-123456789abcdef0"]);
  assert.equal(combined.totalAmountPesewas, 1000);
  assert.equal(combined.items[0].receiptSource, "opening-stock", "saved opening-sale metadata wins over current product state");
  assert.equal(combined.items[1].receiptSource, "counted-stock");
  assert.match(text, /SALES RECEIPT/);
  assert.match(text, /Sale references:/);
  assert.match(text, /LEG-abcdef01/);
  assert.match(text, /OSL-12345678/);
  assert.match(text, /Counted stock/);
  assert.match(text, /Opening stock/);
  assert.match(text, /Counted stock subtotal\s+GHS 6\.00/);
  assert.match(text, /Opening stock subtotal\s+GHS 4\.00/);
  assert.match(text, /FINAL PAYABLE TOTAL\s+GHS 10\.00/);
  assert.match(text, /NHIL 2\.5%\s+GHS 0\.21/);
  assert.match(text, /GETFund 2\.5%\s+GHS 0\.21/);
  assert.match(text, /VAT 15\.0%\s+GHS 1\.25/);
  assert.match(text, /Total Tax\s+GHS 1\.67/);
  assert.match(text, /Tax included in total/);
  for (const hiddenTechnicalText of ["MULTI-SALE CUSTOMER RECEIPT", "Components", "component snapshots", "Saved component tax", "Receipt:\nN/A"]) {
    assert.doesNotMatch(text, new RegExp(hiddenTechnicalText));
  }
});

test("combined receipts label differing saved rates and leave missing historical amounts unrecorded", () => {
  const combined = buildCombinedReceipt(savedAttempt());
  combined.componentSales[1].taxSettingsSnapshot = inclusiveTax({ vat: 44, nhil: 7, getfund: 7, total: 58, vatRate: 12.5 });
  delete combined.componentSales[0].taxSettingsSnapshot.getfundAmountPesewas;
  const text = receiptContent.buildReceiptText(combined);

  assert.match(text, /VAT \(15\.0%, 12\.5%\)/);
  assert.match(text, /GETFund 2\.5%\s+Not recorded/);
  assert.match(text, /Total Tax\s+GHS 1\.58/);
  assert.doesNotMatch(text, /GETFund 2\.5%\s+GHS 0\.00/);
});

test("combined receipts show only their nonempty section while ordinary receipts retain their receipt ID", () => {
  const attempt = savedAttempt();
  attempt.response.groups = [attempt.response.groups[1]];
  const text = receiptContent.buildReceiptText(buildCombinedReceipt(attempt));
  assert.match(text, /Opening stock/);
  assert.doesNotMatch(text, /Counted stock/);

  const ordinary = receiptContent.buildReceiptText({ id: "LEG-abcdef0123456789", items: [], totalAmount: 0, taxBreakdown: { enabled: false } });
  assert.match(ordinary, /Receipt:\nLEG-abcdef01/);
  assert.doesNotMatch(ordinary, /Sale references:/);
});

test("receipt prints saved split payment once and historical receipts do not invent tender or change", () => {
  const sale = { id: "SEC-payment", createdAt: "2026-12-20T10:00:00Z", paymentMethod: "Cash + MoMo", totalAmountPesewas: 8500, taxBreakdown: { enabled: false }, items: [], payment: { schemaVersion: 1, method: "cash_mobile_money", cashAppliedPesewas: 3500, momoAppliedPesewas: 5000, cashReceivedPesewas: 4000, changeGivenPesewas: 500, totalPaidPesewas: 8500 } };
  const text = receiptContent.buildReceiptText(sale, { paperWidthMm: 58 });
  assert.match(text, /Payments/);
  assert.match(text, /Cash\s+GHS 35\.00/);
  assert.match(text, /MoMo\s+GHS 50\.00/);
  assert.match(text, /Total Paid\s+GHS 85\.00/);
  assert.match(text, /Cash Received\s+GHS 40\.00/);
  assert.match(text, /Used towards this\s+order\s+GHS 35\.00/);
  assert.match(text, /Change\s+GHS 5\.00/);
  const legacy = receiptContent.buildReceiptText({ id: "OLD-1", paymentMethod: "Cash", totalAmount: 85, taxBreakdown: { enabled: false }, items: [] });
  assert.match(legacy, /Recorded method\s+Cash/);
  assert.doesNotMatch(legacy, /Cash Received|Used towards this order|Change/);
});

test("combined exclusive snapshots keep their saved tax treatment", () => {
  const attempt = savedAttempt();
  for (const group of attempt.response.groups) {
    group.sale.taxSettingsSnapshot.pricingBasis = "exclusive";
  }
  attempt.response.groups[0].sale.totalAmountPesewas = 700;
  attempt.response.groups[1].sale.totalAmountPesewas = 467;
  const text = receiptContent.buildReceiptText(buildCombinedReceipt(attempt));
  assert.match(text, /FINAL PAYABLE TOTAL\s+GHS 11\.67/);
  assert.doesNotMatch(text, /Tax included in total/);
});
