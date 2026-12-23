const result = document.getElementById("browser-test-result");
const scenario = new URLSearchParams(location.search).get("scenario") || "fresh-mixed";
const fail = (message) => { throw new Error(message); };
const assert = (condition, message) => { if (!condition) fail(message); };
const waitFor = async (predicate, message) => {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  fail(message);
};
const input = (id, value) => {
  const element = document.getElementById(id);
  assert(element instanceof HTMLInputElement, `Missing input #${id}`);
  element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
};
const select = (id, value) => {
  const element = document.getElementById(id);
  assert(element instanceof HTMLSelectElement, `Missing select #${id}`);
  element.value = value;
  element.dispatchEvent(new Event("change", { bubbles: true }));
};
const click = (selector) => {
  const element = document.querySelector(selector);
  assert(element instanceof HTMLButtonElement, `Missing button ${selector}`);
  element.click();
};
const clickPayment = (method) => {
  assert(typeof window.setSalePaymentMethod === "function", "POS payment selector is unavailable.");
  window.setSalePaymentMethod(method);
};

const details = { baseUnit: "Box", saleUnit: "base", unitPricePesewas: 400 };
const products = [
  { id: "bel-breeze", name: "Bel Breeze Can", active: true, quantity: 8, sellableQuantity: 8, baseUnit: "Can", sellingPrice: 2 },
  { id: "five-star", name: "5Star Energy", active: true, quantity: 0, sellableQuantity: 0, baseUnit: "Bottle", sellingPrice: 2.5 },
  { id: "ceres-big", name: "Ceres Big", active: true, quantity: 0, sellableQuantity: 0, baseUnit: "Box" }
];
const state = {
  products,
  openingStockProducts: [{ productId: "five-star", status: "unverified", revision: 1, baseUnit: "Bottle", basePricePesewas: 250, bulkEnabled: false }],
  sales: [],
  settings: { tax: { enabled: true, pricingBasis: "inclusive" } }
};
const calls = { coordinator: [], confirm: [], submit: [], cancel: [], normal: [] };
let savedCoordinatorResponse = null;

window.app = {
  state,
  ensureStockState() {},
  renderPage(content) { document.getElementById("page").innerHTML = `<section class="page-section">${content}</section>`; },
  getCurrentPage() { return "sales"; },
  getSellableQuantity(product) { return Number(product.sellableQuantity ?? product.quantity ?? 0); },
  formatReceiptCurrency(value) { return `GH₵${Number(value || 0).toFixed(2)}`; },
  openModal(content) { document.getElementById("modal").innerHTML = content; },
  closeModal() { document.getElementById("modal").innerHTML = ""; },
  saveState() {}
};
window.__jyaanoBrowserTestEligibility = (productId) => productId === "ceres-big"
  ? { eligible: true, contractVersion: 2, expectedRevision: 0, details, detailsByUnit: { base: details } }
  : { eligible: false };
window.__jyaanoBrowserTestLegacyPrice = () => ({ status: "approved" });
window.__jyaanoBrowserTestCoordinator = {
  async classify(request) {
    if (scenario === "missing-classifier" || scenario === "opaque-classifier-error") {
      const error = new Error(scenario === "missing-classifier" ? "not-found [404]" : "internal [0]");
      error.code = scenario === "missing-classifier" ? "functions/not-found" : "functions/internal";
      throw error;
    }
    const groupFor = (line) => {
      if (scenario === "stale-homogeneous") return "legacy";
      return line.details ? "provisional" : line.productId === "five-star" ? "opening" : "legacy";
    };
    const types = [...new Set(request.items.map(groupFor))];
    if (types.length > 1) return { capability: "coordinated-basket-receipt/v1", protocolVersion: 1, route: "coordinated" };
    const type = types[0];
    const quote = { quoteFingerprint: `browser-${type}-quote`, ...(scenario === "admin-price-authorization" && type === "provisional" ? { mayAuthorizeEnteredPrices: true } : {}), sale: { subtotalAmount: type === "legacy" ? 8 : 12, totalAmount: type === "legacy" ? 8 : 12, taxBreakdown: { pricingBasis: "inclusive", nhilRate: 2.5, getfundRate: 2.5, vatRate: 15, nhilAmount: 0.17, getfundAmount: 0.17, vatAmount: 1 } } };
    return { capability: "coordinated-basket-receipt/v1", protocolVersion: 1, route: type, quote };
  },
  async quote(request) {
    calls.coordinator.push(request);
    if (scenario === "classification-race") return {
      capability: "coordinated-basket-receipt/v1", protocolVersion: 1, route: "legacy",
      quote: { quoteFingerprint: "browser-race-legacy-quote", sale: { subtotalAmount: 8, totalAmount: 8, taxBreakdown: { pricingBasis: "inclusive", nhilRate: 2.5, getfundRate: 2.5, vatRate: 15, nhilAmount: 0.17, getfundAmount: 0.17, vatAmount: 1 } } }
    };
    const groupFor = (line) => line.details ? "provisional" : line.productId === "five-star" ? "opening" : "legacy";
    const types = [...new Set(request.items.map(groupFor))];
    savedCoordinatorResponse = {
      capability: "coordinated-basket-receipt/v1", protocolVersion: 1,
      id: request.attemptId, version: request.version, status: "ready",
      paymentMethod: request.paymentMethod, items: request.items, canCancel: true,
      groups: types.map((type) => ({ type, status: "pending", items: request.items.filter((line) => groupFor(line) === type) })),
      completedAmount: 0, remainingAmount: 19
    };
    return savedCoordinatorResponse;
  },
  async confirm(request) {
    calls.confirm.push(request);
    assert(savedCoordinatorResponse, "Payment confirmation had no saved server quote.");
    const payment = request.paymentMethod === "mobile_money"
      ? { method: "mobile_money", momoAppliedPesewas: 1900, cashReceivedPesewas: 0 }
      : request.paymentMethod === "cash_mobile_money"
        ? { method: "cash_mobile_money", momoAppliedPesewas: request.payment.momoAmountPesewas, cashReceivedPesewas: request.payment.cashReceivedPesewas }
        : { method: "cash", momoAppliedPesewas: 0, cashReceivedPesewas: request.payment.cashReceivedPesewas };
    savedCoordinatorResponse = { ...savedCoordinatorResponse, payment, canCancel: true };
    return savedCoordinatorResponse;
  },
  async submit(request) {
    calls.submit.push(request);
    assert(savedCoordinatorResponse?.payment, "Submit was attempted before server payment confirmation.");
    const groups = savedCoordinatorResponse.groups.map((group, index) => ({ ...group, status: "completed", saleId: `browser-sale-${index}`, sale: {
      id: `browser-sale-${index}`, createdAt: "2026-12-23T12:00:00.000Z", createdBy: { fullName: "Browser Cashier" }, totalAmountPesewas: [800, 500, 600][index] || 0,
      items: group.items.map((line) => ({ productId: line.productId, name: line.productId, quantity: line.quantity, saleUnit: line.details?.saleUnit || line.unit, unitPrice: 1, total: line.quantity }))
    }}));
    savedCoordinatorResponse = { ...savedCoordinatorResponse, status: "completed", canCancel: false, groups, componentSaleIds: groups.map((group) => group.saleId), completedAmount: 19, remainingAmount: 0 };
    return savedCoordinatorResponse;
  },
  async cancel(request) {
    calls.cancel.push(request);
    assert(savedCoordinatorResponse?.canCancel, "Cancellation was offered after submission started.");
    savedCoordinatorResponse = { ...savedCoordinatorResponse, status: "cancelled", canCancel: false };
    return savedCoordinatorResponse;
  },
  async discover() { return []; }
};
window.__jyaanoBrowserTestCheckout = {
  getCheckoutConfirmation(request) {
    calls.normal.push(request);
    return {
      secure: false, openingStock: false, provisionalOpeningStock: true, quoteFingerprint: "browser-provisional-quote",
      sale: { subtotalAmount: 12, totalAmount: 12, taxBreakdown: { pricingBasis: "inclusive", nhilRate: 2.5, getfundRate: 2.5, vatRate: 15, nhilAmount: 0.25, getfundAmount: 0.25, vatAmount: 1.5 } }
    };
  }
};

async function addBase(productId, quantity) {
  select("productIndex", productId);
  select("saleUnit", "base");
  input("qty", quantity);
  click(".sale-add-button");
  await waitFor(() => document.querySelector(".sale-cart-list")?.textContent.includes(products.find((product) => product.id === productId)?.name || ""), `Base product ${productId} did not enter the cart.`);
}
async function addProvisional(quantity = "3") {
  select("productIndex", "ceres-big");
  await waitFor(() => document.getElementById("provisionalQuantity"), "Eligible provisional entry did not render.");
  input("provisionalBaseUnit", "Box");
  input("provisionalUnitPrice", "4");
  input("provisionalQuantity", quantity);
  click(".sale-add-button");
}
async function addMixedBasket() {
  await addBase("bel-breeze", "1");
  await addBase("five-star", "2");
  await addProvisional("3");
  assert(document.querySelector(".sale-cart")?.textContent.includes("GH₵19.00"), "Synthetic mixed basket did not preserve the GHS 19 inclusive total.");
}
function savedAttempt(status) {
  return {
    id: "basket-browser-saved-attempt-0001", version: 1, status, paymentMethod: "cash",
    cart: [{ productId: "bel-breeze", quantity: 1, unit: "base" }, { productId: "ceres-big", quantity: 3, unit: "base", details, expectedRevision: 0 }],
    response: { groups: [] }
  };
}

async function run() {
  localStorage.clear();
  if (scenario === "unfinished") localStorage.setItem("jyaano_coordinated_basket_attempt", JSON.stringify(savedAttempt("partial")));
  if (scenario === "completed") localStorage.setItem("jyaano_coordinated_basket_attempt", JSON.stringify(savedAttempt("completed")));
  if (scenario === "malformed") localStorage.setItem("jyaano_coordinated_basket_attempt", "{not valid JSON");
  await import("/js/pages/sales.js");
  window.renderSales();

  if (scenario === "malformed") {
    assert(document.querySelector(".message.error")?.textContent.includes("cannot be read"), "Malformed saved state did not provide recovery guidance.");
    assert(calls.coordinator.length === 0 && state.sales.length === 0, "Malformed state attempted checkout or recorded a sale.");
    return;
  }
  if (scenario === "unfinished") {
    await waitFor(() => document.querySelector(".sale-cart-list")?.textContent.includes("Bel Breeze Can"), "Unfinished coordinator cart was not restored.");
    click("#completeSaleButton");
    await waitFor(() => document.querySelector("#modal")?.textContent.includes("Combined payable total"), "Unfinished attempt did not return to one confirmation.");
    assert(calls.coordinator[0]?.attemptId === "basket-browser-saved-attempt-0001", "Unfinished attempt was not retried with its stable identity.");
    return;
  }
  if (scenario === "homogeneous-provisional") {
    await addProvisional();
    click("#completeSaleButton");
    await waitFor(() => document.querySelector("#modal")?.textContent.includes("Final payable total"), "Homogeneous provisional basket did not use the normal confirmation.");
    assert(calls.normal.length === 0 && calls.coordinator.length === 0, "Homogeneous provisional basket did not use the authoritative ordinary quote.");
    assert(state.sales.length === 0, "Review alone created a sale.");
    return;
  }
  if (scenario === "admin-price-authorization") {
    await addProvisional();
    click("#completeSaleButton");
    await waitFor(() => document.querySelector("#modal")?.textContent.includes("Completing this sale will approve the entered selling price."), "Admin price authorization confirmation wording did not render.");
    assert(state.sales.length === 0, "Authorization wording appeared before a sale was committed.");
    return;
  }
  if (scenario === "stale-homogeneous") {
    await addBase("bel-breeze", "1");
    await addBase("five-star", "3");
    click("#completeSaleButton");
    await waitFor(() => document.querySelector("#modal")?.textContent.includes("Final payable total"), "Stale mixed metadata did not reconcile to ordinary checkout.");
    assert(calls.coordinator.length === 0, "A server-homogeneous basket entered the coordinator.");
    assert(document.querySelector("#modal")?.textContent.includes("GH₵8.00"), "Authoritative ordinary quote did not preserve the GHS 8 inclusive total.");
    assert(state.sales.length === 0, "Review alone created a sale.");
    return;
  }
  if (scenario === "classification-race") {
    await addMixedBasket();
    click("#completeSaleButton");
    await waitFor(() => document.querySelector("#modal")?.textContent.includes("Final payable total"), "A server route change during preflight did not reach ordinary checkout.");
    assert(calls.coordinator.length === 1, "The authoritative second preflight was not consulted.");
    assert(state.sales.length === 0, "Review alone created a sale.");
    return;
  }
  if (scenario === "missing-classifier" || scenario === "opaque-classifier-error") {
    await addBase("bel-breeze", "1");
    await addBase("five-star", "1");
    click("#completeSaleButton");
    await waitFor(() => document.querySelector(".message.error")?.textContent.includes("Checkout service is updating"), "Missing routing callable did not produce operator recovery guidance.");
    const message = document.querySelector(".message.error")?.textContent || "";
    assert(message.includes("No sale was recorded"), "Missing routing callable did not confirm the non-commit outcome.");
    assert(!message.includes("not-found") && !message.includes("internal"), "Routing classifier failure exposed transport details to the operator.");
    assert(calls.coordinator.length === 0 && state.sales.length === 0, "Routing classifier failure created a coordinator or sale.");
    return;
  }
  if (["payment-cash", "payment-momo", "payment-split", "completed-receipt", "cancel-ready"].includes(scenario)) {
    if (scenario === "payment-momo") clickPayment("MoMo");
    if (scenario === "payment-split") clickPayment("Cash + MoMo");
    await addMixedBasket();
    click("#completeSaleButton");
    await waitFor(() => document.querySelector("#modal")?.textContent.includes("Combined payable total"), "Mixed basket did not reach the payment confirmation.");
    if (scenario === "cancel-ready") {
      window.confirm = () => true;
      click("#cancelQuotedCheckoutButton");
      await waitFor(() => document.querySelector("#page")?.textContent.includes("was cancelled before submission"), "POS did not return from safe cancellation.");
      assert(savedCoordinatorResponse?.status === "cancelled" && calls.cancel.length === 1 && calls.submit.length === 0, "Ready checkout cancellation did not stop submission.");
      return;
    }
    if (scenario === "payment-split") {
      input("paymentMomoAmount", "5.00");
      input("paymentCashReceived", "14.00");
    }
    if (scenario === "payment-cash" || scenario === "completed-receipt") input("paymentCashReceived", "19.00");
    click("#confirmSaleButton");
    await waitFor(() => document.querySelector("#page")?.textContent.includes("SALES RECEIPT"), "Payment confirmation did not reach the customer receipt.");
    assert(calls.confirm.length === 1 && calls.submit.length === 1, "Checkout did not separately confirm payment then submit once.");
    assert(JSON.stringify(calls.submit[0]) === JSON.stringify({ protocolVersion: 1, attemptId: calls.coordinator[0].attemptId, version: 1 }), "Submission included mutable cart or payment data.");
    if (scenario === "payment-momo") assert(calls.confirm[0].payment.momoAmountPesewas === 1900, "MoMo confirmation did not use final payable total.");
    if (scenario === "payment-split") assert(calls.confirm[0].payment.momoAmountPesewas === 500 && calls.confirm[0].payment.cashReceivedPesewas === 1400, "Split payment values did not reach confirmation.");
    if (scenario === "completed-receipt") {
      window.renderSales();
      await waitFor(() => document.querySelector("#page")?.textContent.includes("Open receipt again"), "Completed receipt was not recoverable after returning to POS.");
      click("#page button");
      await waitFor(() => document.querySelector("#page")?.textContent.includes("SALES RECEIPT"), "Recovered completed receipt did not render.");
    }
    return;
  }
  await addMixedBasket();
  click("#completeSaleButton");
  await waitFor(() => document.querySelector("#modal")?.textContent.includes("Combined payable total"), "Mixed basket did not reach one combined confirmation.");
  assert(calls.coordinator.length === 1, "Mixed basket did not preflight exactly once.");
  assert(state.sales.length === 0 && products[0].sellableQuantity === 8, "Review alone created a sale or deducted stock.");
  if (scenario === "completed") {
    assert(calls.coordinator[0].attemptId !== "basket-browser-saved-attempt-0001", "Completed attempt incorrectly locked the next basket.");
  } else {
    assert(/^basket-/.test(calls.coordinator[0].attemptId), "Fresh basket did not receive a stable coordinator identity.");
  }
}

void run().then(() => {
  result.dataset.browserTestStatus = "pass";
  result.textContent = `PASS: basket review browser scenario ${scenario}`;
}).catch((error) => {
  result.dataset.browserTestStatus = "fail";
  result.textContent = `FAIL: ${error instanceof Error ? error.message : String(error)}`;
  console.error(error);
});
