const result = document.getElementById("browser-test-result");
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
  element.focus();
  element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
  return element;
};
const select = (id, value) => {
  const element = document.getElementById(id);
  assert(element instanceof HTMLSelectElement, `Missing select #${id}`);
  element.value = value;
  element.dispatchEvent(new Event("change", { bubbles: true }));
  return element;
};
const click = (selector) => {
  const element = document.querySelector(selector);
  assert(element instanceof HTMLButtonElement, `Missing button ${selector}`);
  element.click();
};

const products = [
  { id: "bel-breeze", name: "Bel Breeze Can", active: true, quantity: 0, sellableQuantity: 0, baseUnit: "Can", bulkUnit: "Pack", unitsPerBulk: 6, sellingPrice: 2, bulkSellingPrice: 12 },
  { id: "verified-jars", name: "Verified Jars", active: true, quantity: 12, sellableQuantity: 12, baseUnit: "Jar", bulkUnit: "Pallette", bulkEnabled: true, unitsPerBulk: 12, sellingPrice: 85, bulkSellingPrice: 1000, packagingNeedsReview: true }
];
const priceChecks = [];
const state = { products, openingStockProducts: [{ productId: "verified-jars", status: "verified", revision: 3, baseUnit: "Jar", bulkUnit: "Pallette", bulkEnabled: true, unitsPerBulk: 12, basePricePesewas: 8500, bulkPricePesewas: 100000 }], sales: [], settings: { tax: { enabled: true, pricingBasis: "inclusive" } } };
window.__jyaanoBrowserTestLegacyPrice = (request) => {
  priceChecks.push(request);
  return { status: request.productId === "verified-jars" ? "verified_opening_stock" : "approved", saleUnit: request.saleUnit, unitPricePesewas: request.productId === "verified-jars" ? (request.saleUnit === "bulk" ? 100000 : 8500) : 0 };
};
window.app = {
  state,
  ensureStockState() {},
  renderPage(content) { document.getElementById("page").innerHTML = `<section class="page-section">${content}</section>`; },
  getCurrentPage() { return "sales"; },
  getSellableQuantity(product) { return Number(product.sellableQuantity ?? product.quantity ?? 0); },
  formatReceiptCurrency(value) { return `GH₵${Number(value || 0).toFixed(2)}`; },
  openModal() {}, closeModal() {}, saveState() {}
};

async function runBrowserRegression() {
try {
  await import("/js/pages/sales.js");
  window.renderSales();
  await waitFor(() => document.getElementById("provisionalQuantity"), "Eligible provisional form did not render.");

  // Base sale: retained packaging must not force the line into bulk pricing.
  input("provisionalBaseUnit", "Can");
  select("provisionalSaleUnit", "base");
  input("provisionalBulkUnit", "Pack");
  input("provisionalUnitsPerBulk", "6");
  input("provisionalUnitPrice", "2");
  const baseQuantity = input("provisionalQuantity", "1");
  assert(document.activeElement === baseQuantity, "Base quantity input lost focus while typing.");
  assert(document.getElementById("provisionalConversionPreview").textContent.includes("1 Can selected"), "Base preview still asks for a quantity after a valid entry.");
  click(".sale-add-button");
  assert(document.querySelector(".sale-cart-list").textContent.includes("1 Can"), "Base provisional line was not added to the cart.");
  assert(document.querySelector(".sale-cart").textContent.includes("GH₵2.00"), "Base provisional line did not retain its independent GHS 2 price.");
  assert(document.getElementById("provisionalBulkUnit").value === "Pack" && document.getElementById("provisionalUnitsPerBulk").value === "6", "Base sale did not retain valid packaging.");

  // Bulk sale: packaging conversion and its own price remain independent.
  select("provisionalSaleUnit", "bulk");
  input("provisionalUnitPrice", "12");
  input("provisionalQuantity", "1");
  assert(document.getElementById("provisionalConversionPreview").textContent.includes("1 Pack × 6 Can = 6 Can"), "Bulk preview did not show the package conversion.");
  click(".sale-add-button");
  assert(document.querySelector(".sale-cart-list").textContent.includes("1 Pack"), "Bulk provisional line was not added to the cart.");
  assert(document.querySelector(".sale-cart").textContent.includes("GH₵14.00"), "Base and bulk provisional prices were not kept independent.");

  // A verified line may follow provisional lines, and another provisional line
  // may follow it; coordinator grouping handles this mixed basket later.
  select("productIndex", "verified-jars");
  select("saleUnit", "base");
  input("qty", "1");
  click(".sale-add-button");
  await waitFor(() => document.querySelector(".sale-cart-list").textContent.includes("Verified Jars"), "Verified Opening Stock line was not added through the actual Add to cart button.");
  assert(priceChecks.some((request) => request.productId === "verified-jars" && request.saleUnit === "base" && request.quantity === 1), "Verified Opening Stock Add to cart did not obtain the server-approved price handoff.");
  assert(document.querySelector(".sale-cart").textContent.includes("GH₵99.00"), "Verified Opening Stock line did not retain its approved GH₵85 Single price.");
  select("productIndex", "bel-breeze");
  await waitFor(() => document.getElementById("provisionalQuantity"), "Provisional form did not return after selecting it from a mixed cart.");
  select("provisionalSaleUnit", "base");
  input("provisionalUnitPrice", "2");
  input("provisionalQuantity", "1");
  click(".sale-add-button");
  assert(!document.querySelector(".message.error")?.textContent.includes("cannot be mixed"), "Provisional line was incorrectly blocked after another stock type.");
  assert(document.querySelector(".sale-cart-list").textContent.includes("2 Can"), "Provisional base line did not merge after another stock type.");

  // Invalid state reports a specific validation error rather than silently doing nothing.
  input("provisionalUnitPrice", "0");
  input("provisionalQuantity", "1");
  click(".sale-add-button");
  assert(document.querySelector(".message.error")?.textContent.includes("Selling price must be a positive amount"), "Invalid provisional price did not produce a useful visible error.");

  // Input handlers update only the preview and retain typing focus.
  const decimalPrice = input("provisionalUnitPrice", "12.34");
  assert(document.activeElement === decimalPrice && decimalPrice.value === "12.34", "Decimal price entry lost focus or value.");
  const multiDigitQuantity = input("provisionalQuantity", "12");
  assert(document.activeElement === multiDigitQuantity && multiDigitQuantity.value === "12", "Multi-digit quantity entry lost focus or value.");

  result.dataset.browserTestStatus = "pass";
  result.textContent = "PASS: provisional POS browser form regression coverage";
 } catch (error) {
  result.dataset.browserTestStatus = "fail";
  result.textContent = `FAIL: ${error instanceof Error ? error.message : String(error)}`;
  console.error(error);
 }
}

void runBrowserRegression();
