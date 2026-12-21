"use strict";

// Payment is intentionally expressed only in pesewas.  The caller can report
// cash tendered, but never chooses the cash applied or change: those are
// derived from the final server-calculated payable total.
const METHODS = new Set(["cash", "mobile_money", "cash_mobile_money", "card", "credit", "other"]);

function normalizePaymentMethod(value, fail, { legacy = false } = {}) {
  const method = value == null || value === "" ? null : String(value).trim().toLowerCase();
  const supported = legacy ? new Set(["cash", "mobile_money", "cash_mobile_money", "card"]) : METHODS;
  if (method !== null && !supported.has(method)) fail("invalid-argument", "paymentMethod is not supported.");
  return method;
}

function integer(value, field, fail) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1000000000000) {
    fail("invalid-argument", `${field} must be a non-negative whole number of pesewas.`);
  }
  return value;
}

function paymentLabel(method) {
  return ({ cash: "Cash", mobile_money: "MoMo", cash_mobile_money: "Cash + MoMo", card: "Card", credit: "Credit", other: "Other" })[method] || method || "";
}

function validatePaymentDetails({ method, payment, totalAmountPesewas, fail, allowLegacyOmission = false }) {
  integer(totalAmountPesewas, "Final payable total", fail);
  if (payment === undefined && allowLegacyOmission) return null;
  if (!payment || typeof payment !== "object" || Array.isArray(payment) ||
      Object.keys(payment).some((key) => !["cashReceivedPesewas", "momoAmountPesewas"].includes(key))) {
    fail("invalid-argument", "Payment details must contain only cashReceivedPesewas and momoAmountPesewas.");
  }
  const cashReceivedPesewas = integer(payment.cashReceivedPesewas ?? 0, "Cash received", fail);
  const momoAmountPesewas = integer(payment.momoAmountPesewas ?? 0, "MoMo amount", fail);
  let cashAppliedPesewas = 0;
  if (method === "cash") {
    if (momoAmountPesewas !== 0 || cashReceivedPesewas < totalAmountPesewas) fail("failed-precondition", "Cash received must cover the final payable total.");
    cashAppliedPesewas = totalAmountPesewas;
  } else if (method === "mobile_money") {
    if (cashReceivedPesewas !== 0 || momoAmountPesewas !== totalAmountPesewas) fail("failed-precondition", "Confirmed MoMo must equal the final payable total.");
  } else if (method === "cash_mobile_money") {
    if (momoAmountPesewas <= 0 || momoAmountPesewas >= totalAmountPesewas) fail("failed-precondition", "Cash + MoMo requires a positive MoMo amount smaller than the final payable total.");
    cashAppliedPesewas = totalAmountPesewas - momoAmountPesewas;
    if (cashReceivedPesewas < cashAppliedPesewas) fail("failed-precondition", "Cash received does not cover the remaining cash due.");
  } else {
    if (cashReceivedPesewas !== 0 || momoAmountPesewas !== 0) fail("invalid-argument", "This payment method does not accept cash or MoMo details.");
    return { schemaVersion: 1, method, cashAppliedPesewas: 0, momoAppliedPesewas: 0, cashReceivedPesewas: 0, changeGivenPesewas: 0, totalPaidPesewas: totalAmountPesewas };
  }
  const changeGivenPesewas = cashReceivedPesewas - cashAppliedPesewas;
  return { schemaVersion: 1, method, cashAppliedPesewas, momoAppliedPesewas: momoAmountPesewas, cashReceivedPesewas, changeGivenPesewas, totalPaidPesewas: totalAmountPesewas };
}

module.exports = { normalizePaymentMethod, paymentLabel, validatePaymentDetails };
