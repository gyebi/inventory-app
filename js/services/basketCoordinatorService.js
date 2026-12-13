import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase.js";
import { createAppError, ERROR_FLAGS } from "../utils/errorUtils.js";

export const COORDINATED_BASKET_PROTOCOL_VERSION = 1;
const STORAGE_KEY = "jyaano_coordinated_basket_attempt";
const PAYMENT = { Cash: "cash", MoMo: "mobile_money", Card: "card" };
const unknown = (error) => ["unavailable", "deadline-exceeded", "network-request-failed", "resource-exhausted"].includes(String(error?.code || "").replace("functions/", ""));
const ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/;
const ATTEMPT_STATUSES = new Set(["ready", "partial", "uncertain", "completed"]);
const recoveryError = (message) => ({ status: "invalid", recoveryError: message });
const browserTestCoordinator = () => import.meta.env.MODE === "emulator"
  ? globalThis.__jyaanoBrowserTestCoordinator || null
  : null;
const load = () => {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw == null) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.id !== "string" || !ATTEMPT_ID.test(value.id) ||
      !Number.isSafeInteger(value.version) || value.version < 1 || !ATTEMPT_STATUSES.has(value.status)) {
      return recoveryError("The saved coordinated checkout on this device is incomplete. Reconnect so this cashier's saved purchases can be recovered before starting a replacement sale.");
    }
    return value;
  } catch {
    return recoveryError("The saved coordinated checkout on this device cannot be read. Reconnect so this cashier's saved purchases can be recovered before starting a replacement sale.");
  }
};
const save = (value) => { localStorage.setItem(STORAGE_KEY, JSON.stringify(value)); return value; };
const freshId = () => `basket-${crypto.randomUUID().replaceAll("-", "")}`;
const wireItems = (cart) => cart.map((item) => ({ productId: item.productId, quantity: item.quantity, unit: item.saleUnit || item.unit || "base", ...(item.provisionalOpeningStock ? { details: item.provisionalDetails, expectedRevision: item.provisionalExpectedRevision } : {}) }));
function payload(cart, paymentMethod, attempt) { return { protocolVersion: COORDINATED_BASKET_PROTOCOL_VERSION, attemptId: attempt.id, version: attempt.version, items: wireItems(cart), paymentMethod: PAYMENT[paymentMethod] || String(paymentMethod || "").toLowerCase() }; }
function errorFor(error, { preflight = false } = {}) {
  const message = String(error?.message || "Coordinated checkout could not be completed.");
  const code = String(error?.code || "").replace("functions/", "");
  // The classifier is read-only and runs before a coordinator or component
  // sale can be created. A missing/mismatched callable therefore has a known
  // non-commit outcome, unlike a later component-submission failure.
  if (preflight && ["not-found", "internal"].includes(code)) {
    return createAppError("Checkout service is updating. No sale was recorded. Refresh in a minute; if this continues, ask a manager to deploy matching POS and checkout-service versions.", { code: "basket/checkout-service-version", source: ERROR_FLAGS.SOURCE_FUNCTIONS, cause: error });
  }
  if (unknown(error)) return createAppError("The component outcome is unknown. Your saved basket is locked; reconnect and resume this exact purchase. Do not start a replacement sale.", { code: "basket/unknown-outcome", source: ERROR_FLAGS.SOURCE_FUNCTIONS, retryable: true, cause: error });
  return createAppError(message, { code: code || "basket/failed", source: ERROR_FLAGS.SOURCE_FUNCTIONS, cause: error });
}

export function getSavedCoordinatedBasket() { return load(); }
export function clearSavedCoordinatedBasket() { localStorage.removeItem(STORAGE_KEY); }
export async function quoteBasketCheckout(cart, paymentMethod) {
  try {
    const request = { protocolVersion: COORDINATED_BASKET_PROTOCOL_VERSION, items: wireItems(cart), paymentMethod: PAYMENT[paymentMethod] || String(paymentMethod || "").toLowerCase() };
    const fixture = browserTestCoordinator();
    const response = /** @type {any} */ (fixture?.classify
      ? await fixture.classify(request)
      : (await httpsCallable(functions, "quoteBasketCheckout")(request)).data);
    if (response?.capability !== "coordinated-basket-receipt/v1" || response.protocolVersion !== COORDINATED_BASKET_PROTOCOL_VERSION || !["secure", "legacy", "opening", "provisional", "coordinated"].includes(response.route)) {
      throw new Error("The server could not establish a checkout route. Refresh inventory and review the basket again; no sale was submitted.");
    }
    return response;
  } catch (error) { throw errorFor(error, { preflight: true }); }
}
export async function quoteCoordinatedBasket(cart, paymentMethod) {
  const existing = load();
  if (existing?.recoveryError) throw createAppError(existing.recoveryError, { code: "basket/invalid-saved-attempt", source: ERROR_FLAGS.SOURCE_VALIDATION });
  const attempt = existing && existing.status !== "completed" ? existing : { id: freshId(), version: 1 };
  try {
    const request = payload(cart, paymentMethod, attempt);
    const fixture = browserTestCoordinator();
    const response = /** @type {any} */ (fixture?.quote
      ? await fixture.quote(request)
      : (await httpsCallable(functions, "quoteCoordinatedBasket")(request)).data);
    if (response?.capability !== "coordinated-basket-receipt/v1" || response.protocolVersion !== COORDINATED_BASKET_PROTOCOL_VERSION) throw new Error("The server coordinator version does not match this POS. Refresh before retrying; no sale was submitted.");
    // A status transition can make a just-preflighted mixed basket ordinary.
    // This is an explicit server route result, not a generic-error fallback.
    if (["legacy", "opening", "provisional"].includes(response.route)) return { response };
    return save({ ...attempt, id: response.id, version: response.version, status: response.status, cart: wireItems(cart), paymentMethod: payload(cart, paymentMethod, attempt).paymentMethod, response });
  } catch (error) { throw errorFor(error); }
}
export async function submitCoordinatedBasket(cart, paymentMethod) {
  const attempt = load();
  if (attempt?.recoveryError) throw createAppError(attempt.recoveryError, { code: "basket/invalid-saved-attempt", source: ERROR_FLAGS.SOURCE_VALIDATION });
  if (!attempt?.id) throw createAppError("The saved coordinated quote is missing. Refresh and review the basket before confirming.", { code: "basket/missing-attempt", source: ERROR_FLAGS.SOURCE_VALIDATION });
  try {
    const response = /** @type {any} */ ((await httpsCallable(functions, "submitCoordinatedBasket")(payload(cart, paymentMethod, attempt))).data);
    const saved = save({ ...attempt, version: response.version, status: response.status, response });
    return saved;
  } catch (error) { throw errorFor(error); }
}
export async function discoverCoordinatedBaskets() {
  try {
    const fixture = browserTestCoordinator();
    const attempts = fixture?.discover
      ? await fixture.discover({ protocolVersion: COORDINATED_BASKET_PROTOCOL_VERSION })
      : /** @type {any} */ ((await httpsCallable(functions, "getCoordinatedBasketAttempts")({ protocolVersion: COORDINATED_BASKET_PROTOCOL_VERSION })).data)?.attempts || [];
    const attempt = attempts[0];
    if (attempt) save({ id: attempt.id, version: attempt.version, status: attempt.status, paymentMethod: attempt.paymentMethod, cart: attempt.groups.flatMap((group) => group.items || []), response: attempt });
    return attempts;
  } catch (error) { throw errorFor(error); }
}
export function buildCombinedReceipt(attempt) {
  const groups = attempt?.response?.groups || [];
  if (!groups.length || groups.some((group) => group.status !== "completed" || !group.sale)) return null;
  const components = groups.map((group) => group.sale);
  // Each persisted group retains the cart index. Match only against saved
  // component snapshots, then restore the customer's original basket order.
  const items = groups.flatMap((group) => (group.sale?.items || []).map((item) => ({ item, originalIndex: group.items?.find((line) => line.productId === item.productId && line.unit === (item.saleUnit || item.unit))?.originalIndex ?? Number.MAX_SAFE_INTEGER }))).sort((left, right) => left.originalIndex - right.originalIndex).map((entry) => entry.item);
  const sum = (key) => components.reduce((total, sale) => total + Number(sale[key] || sale.taxBreakdown?.[key] || 0), 0);
  return {
    combinedReceipt: true, componentSaleIds: components.map((sale) => sale.id), componentSales: components,
    // This is a display-only receipt snapshot, not an accounting sale or new ID.
    id: components.map((sale) => sale.id).join(", "), createdAt: components[components.length - 1]?.createdAt,
    createdBy: components[0]?.createdBy, items, subtotalAmount: sum("subtotalAmount"), netAmount: sum("netAmount"), grossAmount: sum("grossAmount"), totalAmount: sum("totalAmount"),
    taxBreakdown: { combinedSnapshots: true, enabled: components.some((sale) => sale.taxBreakdown?.enabled !== false), subtotal: sum("subtotalAmount"), vatAmount: sum("vatAmount"), nhilAmount: sum("nhilAmount"), getfundAmount: sum("getfundAmount"), taxAmount: sum("taxAmount"), pricingBasis: "component snapshots" }
  };
}
