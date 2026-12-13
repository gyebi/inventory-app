import { saveAuthorizedPriceChange } from "../services/priceChangeService.js";
import { buildPriceChangeRequest, formatPricePesewas, productPricePesewas, supportsBulkPriceChanges } from "../services/priceChangeCore.mjs";
import { logAppError, toUserMessage } from "../utils/errorUtils.js";
import { sortProductsForPresentation } from "../utils/presentationSort.js";

const app = /** @type {any} */ (window).app;
const { renderPage, saveState, state } = app;
let draft = { productId: "", basePrice: "", bulkPrice: "", notes: "" };
let pendingRequest = null;
let saving = false;

function selectedProduct() { return state.products.find((product) => product.id === draft.productId) || null; }
function priceSourceFor(product) {
  const setup = (state.openingStockProducts || []).find((entry) => entry.productId === product?.id && entry.status === "unverified");
  if (setup) return { ...product, inventorySchemaVersion: 2, sellingPricePesewas: setup.basePricePesewas, bulkSellingPricePesewas: setup.bulkPricePesewas, bulkEnabled: setup.bulkEnabled, bulkUnit: setup.bulkUnit, unitsPerBulk: setup.unitsPerBulk };
  const authorized = (state.provisionalOpeningStockProducts || []).find((entry) => entry.productId === product?.id && entry.status === "needs_review")?.authorizedDetailsByUnit || {};
  if (!authorized.base && !authorized.bulk) return product;
  return { ...product, inventorySchemaVersion: 2, sellingPricePesewas: authorized.base?.unitPricePesewas || null,
    bulkSellingPricePesewas: authorized.bulk?.unitPricePesewas || null,
    baseUnit: authorized.base?.baseUnit || authorized.bulk?.baseUnit || product?.baseUnit,
    bulkEnabled: Boolean(authorized.bulk), bulkUnit: authorized.bulk?.bulkUnit || null,
    unitsPerBulk: authorized.bulk?.unitsPerBulk || null };
}
function captureDraft() {
  const value = (id) => /** @type {HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null} */ (document.getElementById(id))?.value;
  draft = { productId: value("priceChangeProductId") ?? draft.productId, basePrice: value("newBaseSellingPrice") ?? draft.basePrice, bulkPrice: value("newBulkSellingPrice") ?? draft.bulkPrice, notes: value("priceChangeNotes") ?? draft.notes };
}
function activeFocus() {
  const element = document.activeElement;
  return element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement ? { id: element.id, start: element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.selectionStart : null, end: element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.selectionEnd : null } : null;
}
function restoreFocus(focus) { if (focus?.id) requestAnimationFrame(() => { const element = document.getElementById(focus.id); if (element instanceof HTMLElement) { element.focus(); if ((element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) && focus.start !== null && focus.end !== null) element.setSelectionRange(focus.start, focus.end); } }); }

function renderSellingPriceChanges(error = "", success = "", focus = null) {
  const products = sortProductsForPresentation(state.products); const product = selectedProduct(); const priceSource = priceSourceFor(product); const bulkEnabled = supportsBulkPriceChanges(priceSource || {});
  const baseUnit = priceSource?.baseUnit || "base unit"; const bulkUnit = priceSource?.bulkUnit || "bulk unit";
  const currentBase = productPricePesewas(priceSource || {}, "base"); const currentBulk = productPricePesewas(priceSource || {}, "bulk"); const baseEnabled = currentBase !== null;
  renderPage(`
    <div class="page-title"><h2>Price Changes</h2><p>Update future selling prices without changing completed sales, receipts, stock, or costs.</p></div>
    ${error ? `<div class="message error" role="alert">${escapeHtml(error)}</div>` : ""}${success ? `<div class="message success">${escapeHtml(success)}</div>` : ""}
    <form class="form-column panel" onsubmit="prepareSellingPriceChange(event)">
      <div class="form-row"><label for="priceChangeProductId">Product</label><select id="priceChangeProductId" onchange="selectPriceChangeProduct(this.value)" ${saving ? "disabled" : ""}><option value="">Choose product</option>${products.map((entry) => `<option value="${escapeHtml(entry.id)}" ${entry.id === draft.productId ? "selected" : ""}>${escapeHtml(entry.name)}</option>`).join("")}</select></div>
      ${product ? `<section id="priceChangePreview" class="sync-panel"><strong>${escapeHtml(product.name)}</strong><br>Current selling price per ${escapeHtml(baseUnit)}: ${formatPricePesewas(currentBase)}${bulkEnabled ? `<br>Current selling price per ${escapeHtml(bulkUnit)}: ${formatPricePesewas(currentBulk)}` : ""}</section>
      <p class="field-hint">Changes apply immediately after saving, to future sales only.</p>
      ${baseEnabled ? `<div class="form-row"><label for="newBaseSellingPrice">New selling price per ${escapeHtml(baseUnit)} (GH₵)</label><input id="newBaseSellingPrice" class="number-field" type="text" inputmode="decimal" autocomplete="off" value="${escapeHtml(draft.basePrice)}" oninput="rememberPriceChangeDraft()" ${saving ? "disabled" : ""}><small class="field-hint">Leave blank to keep the current price.</small></div>` : ""}
      ${bulkEnabled ? `<div class="form-row"><label for="newBulkSellingPrice">New selling price per ${escapeHtml(bulkUnit)} (GH₵)</label><input id="newBulkSellingPrice" class="number-field" type="text" inputmode="decimal" autocomplete="off" value="${escapeHtml(draft.bulkPrice)}" oninput="rememberPriceChangeDraft()" ${saving ? "disabled" : ""}><small class="field-hint">Leave blank to keep the current price. It is independent of the ${escapeHtml(baseUnit)} price.</small></div>` : ""}
      <div class="form-row"><label for="priceChangeNotes">Notes</label><textarea id="priceChangeNotes" rows="3" oninput="rememberPriceChangeDraft()" ${saving ? "disabled" : ""}>${escapeHtml(draft.notes)}</textarea></div>
      ${pendingRequest ? renderConfirmation(product) : ""}<button type="submit" ${saving || pendingRequest ? "disabled" : ""}>${saving ? "Saving…" : "Review price change"}</button><button type="button" onclick="navigate('dashboard')" ${saving ? "disabled" : ""}>Back to Dashboard</button>` : `<div class="sync-panel">Choose a product to see its current prices.</div>`}
    </form><h3>Price Change History</h3>${renderPriceChangeHistory()}`);
  restoreFocus(focus);
}

function renderConfirmation(product) {
  const parts = Object.entries(pendingRequest.changes).map(([key, value]) => { const unit = key === "basePricePesewas" ? product.baseUnit || "base unit" : product.bulkUnit || "bulk unit"; return `<li>${escapeHtml(unit)}: ${formatPricePesewas(pendingRequest.expectedPrices[key])} → ${formatPricePesewas(value)}</li>`; }).join("");
  return `<section class="sync-panel" aria-live="polite"><strong>Confirm price change</strong><ul>${parts}</ul><p>Changes apply immediately after saving, to future sales only.</p><button type="button" onclick="confirmSellingPriceChange()">Confirm and save</button><button type="button" onclick="cancelSellingPriceChange()">Edit prices</button></section>`;
}

function renderPriceChangeHistory() {
  if (!Array.isArray(state.priceChanges) || state.priceChanges.length === 0) return `<div class="card">No selling-price changes have been recorded yet.</div>`;
  return `<div class="list-grid">${state.priceChanges.slice().sort((left, right) => new Date(right.savedAt || right.createdAt || 0) - new Date(left.savedAt || left.createdAt || 0)).map((entry) => {
    const changes = entry.changes || (entry.newSellingPrice ? { basePricePesewas: { oldPricePesewas: Math.round(Number(entry.oldSellingPrice || 0) * 100), newPricePesewas: Math.round(Number(entry.newSellingPrice || 0) * 100) } } : {});
    const lines = Object.entries(changes).map(([key, change]) => `${key === "basePricePesewas" ? "Base" : "Bulk"}: ${formatPricePesewas(change.oldPricePesewas)} → ${formatPricePesewas(change.newPricePesewas)}`).join("<br>");
    return `<div class="card"><strong>${escapeHtml(getProductName(entry.productId))}</strong><br>${lines || "Legacy price record"}<br>Saved: ${escapeHtml(entry.savedAt || entry.createdAt || "N/A")}<br>By: ${escapeHtml(entry.actor?.fullName || entry.createdBy?.fullName || "Unknown")}<br>Notes: ${escapeHtml(entry.notes || "N/A")}</div>`;
  }).join("")}</div>`;
}

function selectPriceChangeProduct(productId) { draft = { productId, basePrice: "", bulkPrice: "", notes: draft.notes }; pendingRequest = null; renderSellingPriceChanges(); }
function rememberPriceChangeDraft() { captureDraft(); }
function prepareSellingPriceChange(event) {
  event?.preventDefault?.(); const focus = activeFocus(); captureDraft();
  try { pendingRequest = buildPriceChangeRequest({ product: priceSourceFor(selectedProduct()), baseInput: draft.basePrice, bulkInput: draft.bulkPrice, notes: draft.notes }); renderSellingPriceChanges("", ""); }
  catch (error) { renderSellingPriceChanges(String(error?.message || "Enter valid selling prices."), "", focus); }
}
async function confirmSellingPriceChange() {
  if (!pendingRequest || saving) return; saving = true; const focus = activeFocus(); renderSellingPriceChanges("", "", focus);
  try {
    const result = await saveAuthorizedPriceChange(pendingRequest); const index = state.products.findIndex((product) => product.id === result.product.id);
    if (index >= 0) state.products[index] = { ...state.products[index], ...result.product };
    if (result.openingStockSetup) { const setupIndex = state.openingStockProducts.findIndex((entry) => entry.productId === result.openingStockSetup.productId); if (setupIndex >= 0) state.openingStockProducts[setupIndex] = { ...state.openingStockProducts[setupIndex], ...result.openingStockSetup }; }
    if (result.provisionalOpeningStock) { const provisionalIndex = state.provisionalOpeningStockProducts.findIndex((entry) => entry.productId === result.provisionalOpeningStock.productId); if (provisionalIndex >= 0) state.provisionalOpeningStockProducts[provisionalIndex] = { ...state.provisionalOpeningStockProducts[provisionalIndex], ...result.provisionalOpeningStock }; }
    const existing = state.priceChanges.findIndex((entry) => entry.id === result.priceChange.id); if (existing >= 0) state.priceChanges[existing] = result.priceChange; else state.priceChanges.push(result.priceChange);
    draft = { productId: result.product.id, basePrice: "", bulkPrice: "", notes: "" }; pendingRequest = null; saveState(); renderSellingPriceChanges("", "Selling prices saved. Future quotes now use the new price.");
  } catch (error) { logAppError("Price change save failed", error); renderSellingPriceChanges(toUserMessage(error, "Unable to save the price change."), "", focus); }
  finally { saving = false; }
}
function cancelSellingPriceChange() { pendingRequest = null; renderSellingPriceChanges(); }
function getProductName(productId) { return state.products.find((product) => product.id === productId)?.name || "Unknown product"; }
function escapeHtml(value) { return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"); }
const pageWindow = /** @type {any} */ (window);
pageWindow.renderSellingPriceChanges = renderSellingPriceChanges; pageWindow.selectPriceChangeProduct = selectPriceChangeProduct; pageWindow.rememberPriceChangeDraft = rememberPriceChangeDraft; pageWindow.prepareSellingPriceChange = prepareSellingPriceChange; pageWindow.confirmSellingPriceChange = confirmSellingPriceChange; pageWindow.cancelSellingPriceChange = cancelSellingPriceChange;
