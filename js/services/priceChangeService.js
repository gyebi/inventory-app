import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase.js";
import { createAppError, ERROR_FLAGS } from "../utils/errorUtils.js";

const code = (error) => String(error?.code || "").replace(/^functions\//, "");

export async function saveAuthorizedPriceChange(request) {
  try {
    const result = await httpsCallable(functions, "updateProductPrices")(request);
    const data = /** @type {any} */ (result?.data || {});
    if (data.committed !== true || !data.priceChange || !data.product) throw new Error("The price update was not confirmed.");
    return data;
  } catch (error) {
    throw createAppError(String(error?.details?.message || error?.message || "Unable to save the price change."), {
      code: code(error) || "price-change/save-failed", source: ERROR_FLAGS.SOURCE_FUNCTIONS, cause: error
    });
  }
}
