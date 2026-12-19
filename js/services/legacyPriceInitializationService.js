import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase.js";
import { createAppError, ERROR_FLAGS } from "../utils/errorUtils.js";

const code = (error) => String(error?.code || "").replace(/^functions\//, "");
const appError = (error, fallback) => createAppError(String(error?.message || fallback), {
  code: code(error) || "legacy-price-initialization/failed", source: ERROR_FLAGS.SOURCE_FUNCTIONS, cause: error
});

export async function checkLegacyPosPrice({ productId, saleUnit, quantity }) {
  // The browser regression harness drives the actual Add to cart button with
  // a local callable fixture. Production and staging always use Functions.
  if (import.meta.env.MODE === "emulator" && globalThis.__jyaanoBrowserTestLegacyPrice) {
    return globalThis.__jyaanoBrowserTestLegacyPrice({ productId, saleUnit, quantity });
  }
  try {
    return /** @type {any} */ ((await httpsCallable(functions, "checkLegacyPosPrice")({ productId, saleUnit, quantity })).data);
  } catch (error) { throw appError(error, "Unable to confirm the current approved price."); }
}

export async function initializeLegacyProductPrice(request) {
  try {
    const response = /** @type {any} */ ((await httpsCallable(functions, "initializeLegacyProductPrice")(request)).data);
    if (response?.committed !== true || !response?.auditId) throw new Error("The initial-price approval was not confirmed.");
    return response;
  } catch (error) { throw appError(error, "Unable to initialize the selling price."); }
}
