import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase.js";
import { getCurrentUser } from "./authService.js";
import { createAppError, ERROR_FLAGS } from "../utils/errorUtils.js";

const STORAGE_KEY = "jyaano_legacy_checkout_attempt";
const PAYMENT = { Cash: "cash", MoMo: "mobile_money", "Cash + MoMo": "cash_mobile_money", Card: "card" };
const transient = (error) => ["unavailable", "deadline-exceeded", "resource-exhausted", "network-request-failed"].includes(String(error?.code || "").replace("functions/", ""));
const load = () => { try { const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"); return value && typeof value === "object" ? value : null; } catch { return null; } };
const save = (value) => { localStorage.setItem(STORAGE_KEY, JSON.stringify(value)); return value; };
const key = () => `legacy-${crypto.randomUUID().replaceAll("-", "")}`;

export function getUnresolvedLegacyCheckout() { return load()?.outcome === "unknown" ? load() : null; }
export async function submitLegacyCheckout({ cartItems, paymentMethod, payment, expectedQuoteFingerprint }) {
  const actorId = String(getCurrentUser()?.uid || getCurrentUser()?.id || "").trim();
  if (!actorId) throw createAppError("Sign in before completing a sale.", { code: "unauthenticated", source: ERROR_FLAGS.SOURCE_AUTH });
  const payload = { items: cartItems.map((item) => ({ productId: item.productId, quantity: item.quantity, unit: item.saleUnit || item.unit || "base" })), paymentMethod: PAYMENT[paymentMethod] || String(paymentMethod || "").toLowerCase(), payment, expectedQuoteFingerprint };
  const payloadJson = JSON.stringify(payload);
  let attempt = load();
  // A lost response may already have committed. Its exact payload/key is the
  // only safe retry; price or eligibility changes must never turn it into a
  // replacement sale through a newly classified route.
  if (attempt?.outcome === "unknown" && (attempt.actorId !== actorId || attempt.payloadJson !== payloadJson)) {
    throw createAppError("This saved sale has an unknown outcome and must be retried unchanged. Reconnect and resume the exact saved purchase; do not start a replacement sale.", { code: "legacy/unknown-outcome", source: ERROR_FLAGS.SOURCE_VALIDATION, retryable: true });
  }
  if (!attempt || attempt.actorId !== actorId || attempt.payloadJson !== payloadJson) attempt = save({ actorId, payloadJson, idempotencyKey: key(), outcome: "pending" });
  try {
    const response = /** @type {any} */ ((await httpsCallable(functions, "submitLegacySale")({ idempotencyKey: attempt.idempotencyKey, ...payload })).data);
    if (response?.committed !== true || !response.sale?.id) throw new Error("The legacy sale response was incomplete.");
    localStorage.removeItem(STORAGE_KEY);
    return response.sale;
  } catch (error) {
    if (transient(error)) save({ ...attempt, outcome: "unknown" });
    if (transient(error)) throw createAppError("The sale outcome is unknown. Retry this exact sale to confirm it; do not start another sale.", { code: "legacy/unknown-outcome", source: ERROR_FLAGS.SOURCE_FUNCTIONS, retryable: true, cause: error });
    throw createAppError(String(error?.message || "Legacy checkout could not be completed."), { code: String(error?.code || "legacy/checkout-failed").replace("functions/", ""), source: ERROR_FLAGS.SOURCE_FUNCTIONS, cause: error });
  }
}
