"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createSaleTaxHelpers } = require("../services/saleTaxHelpers");

const helpers = () => createSaleTaxHelpers({
  fail: (_code, message) => { throw new Error(message); },
  add: (a, b) => a + b,
  multiply: (a, b) => a * b
});

test("missing pricing basis preserves exclusive pricing", () => {
  const { normalizedTax, calculateTax } = helpers();
  const tax = normalizedTax({ enabled: true, taxMode: "standard", vatRate: 15, nhilRate: 2.5, getfundRate: 2.5, withholdingVatRate: 7 });
  const result = calculateTax(10000, tax);
  assert.equal(result.pricingBasis, "exclusive");
  assert.equal(result.subtotalPesewas, 10000);
  assert.equal(result.totalAmountPesewas, 12000);
});

test("inclusive pricing allocates integer pesewas without changing gross", () => {
  const { normalizedTax, calculateTax } = helpers();
  const tax = normalizedTax({ enabled: true, taxMode: "standard", vatRate: 15, nhilRate: 2.5, getfundRate: 2.5, withholdingVatRate: 7, pricingBasis: "inclusive" });
  const result = calculateTax(101, tax);
  assert.equal(result.totalAmountPesewas, 101);
  assert.equal(result.netAmountPesewas + result.vatAmountPesewas + result.nhilAmountPesewas + result.getfundAmountPesewas, 101);
  assert.equal(result.pricingCalculationVersion, 2);
});

test("inclusive exempt and zero-rated totals remain the entered gross", () => {
  const { normalizedTax, calculateTax } = helpers();
  for (const taxMode of ["exempt", "zeroRated"]) {
    const result = calculateTax(1, normalizedTax({ enabled: true, taxMode, vatRate: 15, nhilRate: 2.5, getfundRate: 2.5, withholdingVatRate: 7, pricingBasis: "inclusive" }));
    assert.equal(result.totalAmountPesewas, 1);
    assert.equal(result.netAmountPesewas + result.taxAmountPesewas, 1);
  }
});
