import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase.js";

export const GHANA_TIME_ZONE = "Africa/Accra";

export function ghanaBusinessDate(value = new Date()) {
  const parts = /** @type {{ year: string, month: string, day: string }} */ (new Intl.DateTimeFormat("en-CA", { timeZone: GHANA_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(value).reduce((all, part) => ({ ...all, [part.type]: part.value }), /** @type {Record<string, string>} */ ({})));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export async function fetchEndOfDaySalesReport(businessDate) {
  const response = await httpsCallable(functions, "getEndOfDaySalesReport")({ businessDate });
  return /** @type {any} */ (response.data);
}
