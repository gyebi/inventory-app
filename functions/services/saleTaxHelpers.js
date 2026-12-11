"use strict";

const TAX_MODES = new Set(["standard", "zeroRated", "exempt"]);
const DEFAULT_TAX_SETTINGS = {
  enabled: true, vatRate: 15, nhilRate: 2.5, getfundRate: 2.5, withholdingVatRate: 7, effectiveDate: null, taxMode: "standard",
  // Missing on an existing settings document intentionally means exclusive.
  // This makes enabling inclusive prices an explicit, forward-only choice.
  pricingBasis: "exclusive", pricingCalculationVersion: 2
};

function createSaleTaxHelpers({ fail, add, multiply }) {
  function normalizedTax(data = {}) {
    const settings = { ...DEFAULT_TAX_SETTINGS, ...data };
    const taxMode = String(settings.taxMode || DEFAULT_TAX_SETTINGS.taxMode);
    if (!TAX_MODES.has(taxMode)) fail("failed-precondition", "settings/tax contains an unsupported taxMode.");
    const rate = (value, field) => {
      const number = Number(value);
      if (!Number.isFinite(number) || number < 0 || number > 100) fail("failed-precondition", `${field} must be a percentage from 0 to 100.`);
      return Math.round(number * 100);
    };
    const pricingBasis = settings.pricingBasis === undefined ? "exclusive" : String(settings.pricingBasis);
    if (pricingBasis !== "exclusive" && pricingBasis !== "inclusive") {
      fail("failed-precondition", "settings/tax contains an unsupported pricingBasis.");
    }
    return {
      enabled: settings.enabled !== false && taxMode !== "exempt", taxMode, effectiveDate: settings.effectiveDate || null,
      vatRateBasisPoints: rate(settings.vatRate, "settings/tax.vatRate"),
      nhilRateBasisPoints: rate(settings.nhilRate, "settings/tax.nhilRate"),
      getfundRateBasisPoints: rate(settings.getfundRate, "settings/tax.getfundRate"),
      withholdingVatRateBasisPoints: rate(settings.withholdingVatRate, "settings/tax.withholdingVatRate"),
      pricingBasis, pricingCalculationVersion: 2
    };
  }

  function calculateTax(enteredAmountPesewas, tax) {
    // All money is integer pesewas. For inclusive sales the entered amount is
    // gross. Net is floor(gross * 10000 / (10000 + chargeable rates)); the
    // remaining pesewas are tax. Component taxes are allocated by largest
    // remainder, with VAT, NHIL, then GETFund as the stable tie-break order.
    // Therefore net + all components is always exactly gross, even for 1p.
    const percentage = (amount, basisPoints, field) => Math.round(multiply(amount, basisPoints, field) / 10000);
    const chargeable = tax.enabled && tax.taxMode === "standard";
    const entered = enteredAmountPesewas;
    let subtotalPesewas = entered;
    let vatAmountPesewas = 0; let nhilAmountPesewas = 0; let getfundAmountPesewas = 0;
    if (chargeable && tax.pricingBasis === "inclusive") {
      const rates = [tax.vatRateBasisPoints, tax.nhilRateBasisPoints, tax.getfundRateBasisPoints];
      const totalRate = rates.reduce((sum, rate) => add(sum, rate, "tax rate"), 0);
      subtotalPesewas = Math.floor(multiply(entered, 10000, "inclusive net") / (10000 + totalRate));
      const taxAmountPesewas = entered - subtotalPesewas;
      const exact = rates.map((rate, index) => ({ index, whole: Math.floor(multiply(subtotalPesewas, rate, "inclusive component") / 10000), remainder: multiply(subtotalPesewas, rate, "inclusive component") % 10000 }));
      let remaining = taxAmountPesewas - exact.reduce((sum, part) => add(sum, part.whole, "inclusive tax"), 0);
      exact.sort((left, right) => right.remainder - left.remainder || left.index - right.index);
      while (remaining > 0 && exact.length) { exact[(taxAmountPesewas - remaining) % exact.length].whole += 1; remaining -= 1; }
      const components = [0, 0, 0]; exact.forEach((part) => { components[part.index] = part.whole; });
      [vatAmountPesewas, nhilAmountPesewas, getfundAmountPesewas] = components;
    } else if (chargeable) {
      vatAmountPesewas = percentage(subtotalPesewas, tax.vatRateBasisPoints, "VAT");
      nhilAmountPesewas = percentage(subtotalPesewas, tax.nhilRateBasisPoints, "NHIL");
      getfundAmountPesewas = percentage(subtotalPesewas, tax.getfundRateBasisPoints, "GETFund");
    }
    const withholdingVatAmountPesewas = chargeable ? percentage(subtotalPesewas, tax.withholdingVatRateBasisPoints, "withholding VAT") : 0;
    const taxAmountPesewas = add(add(vatAmountPesewas, nhilAmountPesewas, "tax total"), getfundAmountPesewas, "tax total");
    const totalAmountPesewas = tax.pricingBasis === "inclusive" ? entered : add(subtotalPesewas, taxAmountPesewas, "sale total");
    return { ...tax, enabled: chargeable, subtotalPesewas, netAmountPesewas: subtotalPesewas, grossAmountPesewas: totalAmountPesewas, enteredAmountPesewas: entered, vatAmountPesewas, nhilAmountPesewas, getfundAmountPesewas, withholdingVatAmountPesewas, taxAmountPesewas, totalAmountPesewas };
  }

  function legacyTax(tax) {
    return {
      subtotal: tax.subtotalPesewas / 100, vatRate: tax.vatRateBasisPoints / 100, nhilRate: tax.nhilRateBasisPoints / 100, getfundRate: tax.getfundRateBasisPoints / 100, withholdingVatRate: tax.withholdingVatRateBasisPoints / 100,
      vatAmount: tax.vatAmountPesewas / 100, nhilAmount: tax.nhilAmountPesewas / 100, getfundAmount: tax.getfundAmountPesewas / 100, withholdingVatAmount: tax.withholdingVatAmountPesewas / 100,
      taxAmount: tax.taxAmountPesewas / 100, totalAmount: tax.totalAmountPesewas / 100,
      netAmount: tax.netAmountPesewas / 100, grossAmount: tax.grossAmountPesewas / 100,
      pricingBasis: tax.pricingBasis || "exclusive", pricingCalculationVersion: tax.pricingCalculationVersion || 1,
      taxMode: tax.taxMode, enabled: tax.enabled, effectiveDate: tax.effectiveDate
    };
  }

  return { normalizedTax, calculateTax, legacyTax };
}

module.exports = { DEFAULT_TAX_SETTINGS, createSaleTaxHelpers };
