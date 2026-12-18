import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase.js";
import { createAppError, ERROR_FLAGS } from "../utils/errorUtils.js";

const code = (error) => String(error?.code || "").replace(/^functions\//, "");

export async function submitVerifiedOpeningStockReceipt(payload) {
  try {
    return /** @type {any} */ ((await httpsCallable(functions, "submitVerifiedOpeningStockReceipt")(payload)).data);
  } catch (error) {
    throw createAppError(String(error?.message || "Unable to record the pending opening-stock delivery."), { code: code(error) || "opening-stock-receipt/submit-failed", source: ERROR_FLAGS.SOURCE_FUNCTIONS, cause: error });
  }
}

export async function approveVerifiedOpeningStockReceipt(payload) {
  try {
    return /** @type {any} */ ((await httpsCallable(functions, "approveVerifiedOpeningStockReceipt")(payload)).data);
  } catch (error) {
    throw createAppError(String(error?.message || "Unable to approve the opening-stock delivery."), { code: code(error) || "opening-stock-receipt/approve-failed", source: ERROR_FLAGS.SOURCE_FUNCTIONS, cause: error });
  }
}
