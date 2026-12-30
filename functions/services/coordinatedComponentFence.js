"use strict";

const { validatePaymentDetails } = require("./paymentDetails");
// A callable JSON payload cannot manufacture this in-process context.
const COORDINATED_COMPONENT = Symbol("coordinated-component");
function assertCoordinatorCaller(request, key, fail) {
  const context = request[COORDINATED_COMPONENT];
  if (String(key).startsWith("basket-") && !context) {
    fail("failed-precondition", "Resume this component through its saved coordinated checkout.");
  }
  return context || null;
}
async function readCoordinatorFence({ transaction, db, request, uid, type, key, quoteFingerprint, fail }) {
  const context = assertCoordinatorCaller(request, key, fail);
  if (!context) return;
  const saved = await transaction.get(db.collection("purchaseAttempts").doc(`${uid}_${context.attemptId}`));
  const record = saved.exists ? saved.data() : null;
  const group = record?.groups?.find((entry) => entry.type === type && entry.stableSaleKey === key);
  if (!record || record.uid !== uid || record.version !== context.version ||
      ["cancelled", "completed"].includes(record.status) || !group ||
      group.quoteFingerprint !== quoteFingerprint || group.status !== "submitting" || !record.payment ||
      (record.paymentConfirmationVersion != null && record.paymentConfirmationVersion !== record.version)) {
    fail("failed-precondition", "This component belongs to an older or unconfirmed checkout. Recover the saved checkout before continuing.");
  }
  const total = record.groups.reduce((sum, entry) => {
    const value = (entry.status === "completed" ? entry.sale : entry.quote?.sale)?.totalAmountPesewas;
    if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(sum + value)) fail("failed-precondition", "The saved checkout total needs Admin review.");
    return sum + value;
  }, 0);
  const normalized = validatePaymentDetails({ method: record.paymentMethod, payment: {
    cashReceivedPesewas: record.payment.cashReceivedPesewas,
    momoAmountPesewas: record.payment.momoAppliedPesewas
  }, totalAmountPesewas: total, fail });
  if (Object.keys(normalized).length !== Object.keys(record.payment).length || Object.entries(normalized).some(([key, value]) => record.payment[key] !== value)) {
    fail("failed-precondition", "Saved payment no longer matches this checkout. Review and confirm the saved checkout.");
  }
  // This read is in the SAME Firestore transaction as the component sale and
  // stock writes. Renewal/cancellation conflicts force a retry and recheck.
}
module.exports = { COORDINATED_COMPONENT, assertCoordinatorCaller, readCoordinatorFence };
