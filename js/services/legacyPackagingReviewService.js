import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase.js";
import { createAppError, ERROR_FLAGS } from "../utils/errorUtils.js";

export async function reviewLegacyProductPackaging(request) {
  try {
    const result = await httpsCallable(functions, "reviewLegacyProductPackaging")(request);
    const data = /** @type {any} */ (result.data);
    if (data?.committed !== true || !data?.auditId) throw new Error("The packaging review was not confirmed.");
    return data;
  } catch (error) {
    throw createAppError(String(error?.message || "Unable to save the packaging review."), {
      code: String(error?.code || "packaging-review/failed").replace(/^functions\//, ""),
      source: ERROR_FLAGS.SOURCE_FUNCTIONS,
      cause: error
    });
  }
}
