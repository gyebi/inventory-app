import { createAppError, ERROR_FLAGS } from "../utils/errorUtils.js";

export const POS_PAYMENT_METHODS = Object.freeze(["Cash", "MoMo", "Cash + MoMo", "Card"]);
export const paymentMethodToWire = (method) => ({ Cash: "cash", MoMo: "mobile_money", "Cash + MoMo": "cash_mobile_money", Card: "card" })[method] || String(method || "").trim().toLowerCase();

export function ghsToPesewas(value, field) {
  const text = String(value ?? "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw createAppError(`${field} must be a valid Ghana cedi amount.`, { code: "payment/invalid-amount", source: ERROR_FLAGS.SOURCE_VALIDATION });
  const [whole, decimals = ""] = text.split(".");
  const pesewas = Number(whole) * 100 + Number((decimals + "00").slice(0, 2));
  if (!Number.isSafeInteger(pesewas) || pesewas < 0) throw createAppError(`${field} is invalid.`, { code: "payment/invalid-amount", source: ERROR_FLAGS.SOURCE_VALIDATION });
  return pesewas;
}

export function paymentForSubmission(method, { cashReceived = "", momoAmount = "" } = {}, totalAmountPesewas) {
  const wire = paymentMethodToWire(method);
  if (!Number.isSafeInteger(totalAmountPesewas) || totalAmountPesewas < 0) throw createAppError("The final payable total is invalid. Review the sale again.", { code: "payment/invalid-total", source: ERROR_FLAGS.SOURCE_VALIDATION });
  if (wire === "cash") return { cashReceivedPesewas: ghsToPesewas(cashReceived, "Cash received"), momoAmountPesewas: 0 };
  if (wire === "mobile_money") return { cashReceivedPesewas: 0, momoAmountPesewas: totalAmountPesewas };
  if (wire === "cash_mobile_money") return { cashReceivedPesewas: ghsToPesewas(cashReceived, "Cash received"), momoAmountPesewas: ghsToPesewas(momoAmount, "Confirmed MoMo amount") };
  return { cashReceivedPesewas: 0, momoAmountPesewas: 0 };
}

export function paymentPreview(method, values, totalAmountPesewas) {
  try {
    const payment = paymentForSubmission(method, values, totalAmountPesewas);
    const cashDuePesewas = Math.max(0, totalAmountPesewas - payment.momoAmountPesewas);
    return { payment, cashDuePesewas, changeGivenPesewas: Math.max(0, payment.cashReceivedPesewas - cashDuePesewas), valid: payment.cashReceivedPesewas >= cashDuePesewas && payment.momoAmountPesewas <= totalAmountPesewas };
  } catch { return { payment: null, cashDuePesewas: totalAmountPesewas, changeGivenPesewas: 0, valid: false }; }
}
