import { renderReceiptPage } from "../services/receiptService.js";
import { renderAndroidRawBtReceiptPage } from "../services/androidRawBtReceiptService.js";
import { createSale, getCheckoutConfirmation } from "../services/salesService.js";
import { getUnresolvedSecureCheckout } from "../services/secureCheckoutService.js";
import { getUnresolvedOpeningStockCheckout } from "../services/openingStockCheckoutService.js";
import { checkProvisionalOpeningStockEligibility, getUnresolvedProvisionalOpeningStockCheckout } from "../services/provisionalOpeningStockCheckoutService.js";
import { buildCombinedReceipt, cancelCoordinatedBasket, clearSavedCoordinatedBasket, confirmCoordinatedBasketPayment, discoverCoordinatedBaskets, getSavedCoordinatedBasket, quoteBasketCheckout, quoteCoordinatedBasket, refreshSavedCoordinatedBasket, submitCoordinatedBasket } from "../services/basketCoordinatorService.js";
import { getUnresolvedLegacyCheckout, submitLegacyCheckout } from "../services/legacyCheckoutService.js";
import { checkLegacyPosPrice, initializeLegacyProductPrice } from "../services/legacyPriceInitializationService.js";
import { logAppError, toUserMessage } from "../utils/errorUtils.js";
import { hasPermission } from "../services/authService.js";
import { fetchPrinterBridgeStatus } from "../services/printerBridgeService.js";
import { LEGACY_SALE_PAYMENT_METHODS } from "../services/legacySalePayment.js";
import { paymentForSubmission, paymentPreview } from "../services/posPayment.js";
import { buildProvisionalCartLine, supportsProvisionalSaleDetails } from "../services/provisionalSaleContract.mjs";
import { sortProductsForPresentation } from "../utils/presentationSort.js";

import { renderMptReceiptPage, renderWebSerialReceiptPage } from "../services/mptReceiptService.js";

const app = /** @type {any} */ (window).app;
const { ensureStockState, renderPage, state } = app;
let saleCart = [];
let selectedProductId = "";
let selectedSaleUnit = "bulk";
let selectedSalePaymentMethod = "Cash";
let paymentDraft = { cashReceived: "", momoAmount: "" };
let posPrinterStatus = { checked: false, loading: false, ready: null, message: "" };
let saleSubmissionInFlight = false;
let pendingCheckoutQuote = null;
let provisionalEligibility = { productId: "", loading: false, eligible: false, expectedRevision: 0, details: null, error: "" };
let provisionalDraft = {};
let productSearchOpen = true;
let salesNotice = "";
let requestedSalesFocus = "";
let coordinatedRecoveryDiscoveryStarted = false;
let initialPricePrompt = null;
let initialPriceSaving = false;

function captureSalesFocus() {
  const active = document.activeElement;
  if (!(active instanceof HTMLInputElement || active instanceof HTMLSelectElement || active instanceof HTMLButtonElement) || !active.id) return null;
  return { id: active.id, start: active instanceof HTMLInputElement ? active.selectionStart : null, end: active instanceof HTMLInputElement ? active.selectionEnd : null };
}
function restoreSalesFocus(focus) {
  const id = requestedSalesFocus || focus?.id;
  requestedSalesFocus = "";
  const element = id ? document.getElementById(id) : null;
  if (!(element instanceof HTMLElement)) return;
  element.focus();
  if (element instanceof HTMLInputElement && focus?.id === id && focus.start != null && focus.end != null) element.setSelectionRange(focus.start, focus.end);
}

function openingStockSetup(productId) {
  return (state.openingStockProducts || []).find((setup) => setup.productId === productId && setup.status === "unverified") || null;
}

function openingStockReconciliationRequired(product) {
  return Boolean(product && openingStockSetup(product.id) && Number(product.quantity || 0) > 0);
}

function supportsBulkSelling(product) {
  const opening = openingStockSetup(product?.id);
  const source = opening || product || {};
  // Packaging makes Bulk selectable; an approved Bulk price is checked by the
  // server before the line can enter the cart.
  return source.bulkEnabled !== false && Boolean(source.bulkUnit) &&
    Number(source.unitsPerBulk) >= 1;
}

function isPotentialProvisionalProduct(product) {
  return product && Number(product.inventorySchemaVersion) !== 2 &&
    product.active !== false && product.isActive !== false &&
    Number(product.quantity || 0) === 0 && Number(product.sellableQuantity || 0) === 0;
}

function rememberProvisionalDraft() {
  const value = (id) => /** @type {HTMLInputElement|HTMLSelectElement|null} */ (document.getElementById(id))?.value ?? "";
  provisionalDraft = {
    baseUnit: value("provisionalBaseUnit"), saleUnit: value("provisionalSaleUnit") || "base",
    bulkUnit: value("provisionalBulkUnit"), unitsPerBulk: value("provisionalUnitsPerBulk"),
    unitPrice: value("provisionalUnitPrice"), quantity: value("provisionalQuantity")
  };
}

function provisionalDetailsMatch(left, right) {
  return left?.baseUnit === right?.baseUnit && left?.saleUnit === right?.saleUnit && left?.bulkUnit === right?.bulkUnit &&
    Number(left?.unitsPerBulk ?? 0) === Number(right?.unitsPerBulk ?? 0) && Number(left?.unitPricePesewas) === Number(right?.unitPricePesewas);
}
function provisionalPackagingMatches(left, right) {
  return left?.baseUnit === right?.baseUnit && left?.bulkUnit === right?.bulkUnit && Number(left?.unitsPerBulk ?? 0) === Number(right?.unitsPerBulk ?? 0);
}
function provisionalCartPackaging(productId) {
  return saleCart.find((item) => item.provisionalOpeningStock && item.productId === productId &&
    item.provisionalDetails?.bulkUnit && Number.isSafeInteger(item.provisionalDetails?.unitsPerBulk))?.provisionalDetails || null;
}
function provisionalCartDetails(productId, saleUnit) {
  return saleCart.find((item) => item.provisionalOpeningStock && item.productId === productId &&
    item.provisionalDetails?.saleUnit === saleUnit)?.provisionalDetails || null;
}
function provisionalPreviewText(draft) {
  const quantity = Number(draft.quantity);
  if (!Number.isInteger(quantity) || quantity <= 0) return "Enter a whole quantity to preview the represented base units.";
  if (draft.saleUnit === "base") return `${quantity} ${draft.baseUnit || "base units"} selected for sale.`;
  const conversion = Number(draft.unitsPerBulk);
  if (!Number.isInteger(conversion) || conversion <= 0) return "Enter a whole base-units-per-bulk value to preview the represented base units.";
  return `${quantity} ${draft.bulkUnit || "bulk units"} × ${conversion} ${draft.baseUnit || "base units"} = ${quantity * conversion} ${draft.baseUnit || "base units"}`;
}
function updateProvisionalPreview() {
  rememberProvisionalDraft();
  const preview = document.getElementById("provisionalConversionPreview");
  if (!preview) return;
  preview.textContent = provisionalPreviewText(provisionalDraft);
}
function changeProvisionalSaleUnit() {
  rememberProvisionalDraft();
  const saved = provisionalCartDetails(selectedProductId, provisionalDraft.saleUnit) ||
    provisionalEligibility.detailsByUnit?.[provisionalDraft.saleUnit];
  if (saved?.unitPricePesewas) provisionalDraft.unitPrice = String(Number(saved.unitPricePesewas) / 100);
  const input = /** @type {HTMLInputElement|null} */ (document.getElementById("provisionalUnitPrice"));
  if (input && saved?.unitPricePesewas) input.value = provisionalDraft.unitPrice;
  updateProvisionalPreview();
}

function renderProvisionalEntry(product, unresolvedCheckout) {
  if (provisionalEligibility.productId !== product.id || provisionalEligibility.loading) {
    if (provisionalEligibility.productId !== product.id && !provisionalEligibility.loading) void loadProvisionalEligibility(product.id);
    return `<p class="field-hint">Checking whether this unconfigured legacy product can be sold provisionally…</p>`;
  }
  if (!provisionalEligibility.eligible) return provisionalEligibility.error
    ? `<div class="message error">${escapeHtml(provisionalEligibility.error)}</div>`
    : `<p class="field-hint">This product needs approved setup or stock review before it can be sold.</p>`;
  const defaults = provisionalEligibility.details || {};
  const byUnit = provisionalEligibility.detailsByUnit || {};
  const chosenUnit = provisionalDraft.saleUnit || byUnit.bulk?.saleUnit || byUnit.base?.saleUnit || defaults.saleUnit || "base";
  const selectedDetails = byUnit[chosenUnit] || defaults;
  const packaging = provisionalCartPackaging(product.id) || byUnit.bulk || byUnit.base || defaults;
  const draft = { baseUnit: packaging.baseUnit || "", saleUnit: chosenUnit, bulkUnit: packaging.bulkUnit || "", unitsPerBulk: packaging.unitsPerBulk || "", unitPrice: selectedDetails.unitPricePesewas ? Number(selectedDetails.unitPricePesewas) / 100 : "", quantity: "", ...provisionalDraft };
  const bulk = draft.saleUnit === "bulk";
  const conversion = escapeHtml(provisionalPreviewText(draft));
  return `<div class="message success"><strong>Complete details to sell</strong><br><small>These details are provisional and await manager review. They do not change approved product setup.</small></div>
    <div class="form-row"><label for="provisionalBaseUnit">Base-unit label</label><input id="provisionalBaseUnit" maxlength="40" value="${escapeHtml(draft.baseUnit)}" oninput="updateProvisionalPreview()"></div>
    <div class="form-row"><label for="provisionalSaleUnit">Selected sale unit</label><select id="provisionalSaleUnit" onchange="changeProvisionalSaleUnit()"><option value="base" ${!bulk ? "selected" : ""}>Base</option><option value="bulk" ${bulk ? "selected" : ""}>Bulk</option></select></div>
    <div class="form-row"><label for="provisionalBulkUnit">Bulk-unit label</label><input id="provisionalBulkUnit" maxlength="40" value="${escapeHtml(draft.bulkUnit)}" oninput="updateProvisionalPreview()"></div><div class="form-row"><label for="provisionalUnitsPerBulk">Base units per bulk</label><input id="provisionalUnitsPerBulk" type="number" inputmode="numeric" min="1" step="1" value="${escapeHtml(draft.unitsPerBulk)}" oninput="updateProvisionalPreview()"></div>
    <div class="form-row"><label for="provisionalUnitPrice">Selling price per selected unit (GHS)</label><input id="provisionalUnitPrice" type="number" inputmode="decimal" min="0.01" step="0.01" value="${escapeHtml(draft.unitPrice)}" oninput="updateProvisionalPreview()"></div>
    <div class="form-row"><label for="provisionalQuantity">Quantity</label><input id="provisionalQuantity" type="number" inputmode="numeric" min="1" step="1" value="${escapeHtml(draft.quantity)}" oninput="updateProvisionalPreview()"></div><p id="provisionalConversionPreview" class="field-hint" aria-live="polite">${conversion}</p>
    <button class="sale-add-button" type="button" onclick="addProvisionalSaleCartItem()" ${unresolvedCheckout ? "disabled" : ""}>Add provisional sale</button>`;
}

async function loadProvisionalEligibility(productId) {
  provisionalEligibility = { productId, loading: true, eligible: false, expectedRevision: 0, details: null, error: "" };
  try {
    const result = /** @type {any} */ (await checkProvisionalOpeningStockEligibility(productId));
    if (provisionalEligibility.productId === productId) provisionalEligibility = { productId, loading: false, eligible: result?.eligible === true, expectedRevision: Number(result?.expectedRevision || 0), details: result?.details || null, detailsByUnit: result?.detailsByUnit || {}, contractVersion: Number(result?.contractVersion || 1), error: "" };
  } catch (error) {
    if (provisionalEligibility.productId === productId) provisionalEligibility = { productId, loading: false, eligible: false, expectedRevision: 0, details: null, error: toUserMessage(error, "Unable to confirm provisional-sale eligibility. Reconnect and try again.") };
  }
  if (app.getCurrentPage?.() === "sales") renderSales();
}

function addProvisionalSaleCartItem() {
  if (basketIsLocked()) {
    renderSales("This basket is locked while its saved checkout is confirmed. Resume that checkout before changing the cart.");
    return;
  }
  rememberProvisionalDraft();
  const product = state.products.find((item) => item.id === selectedProductId);
  if (!product || !provisionalEligibility.eligible) {
    renderSales("Complete valid provisional unit, price, and quantity details before adding the sale."); return;
  }
  let payload;
  try {
    payload = buildProvisionalCartLine({ productId: product.id, quantity: provisionalDraft.quantity,
      expectedRevision: provisionalEligibility.expectedRevision, draft: provisionalDraft });
  } catch (error) {
    renderSales(String(error?.message || "Complete valid provisional unit, price, and quantity details before adding the sale.")); return;
  }
  const { quantity, details } = payload;
  const saleUnit = details.saleUnit;
  if (!supportsProvisionalSaleDetails(provisionalEligibility.contractVersion || 1, details)) {
    renderSales("This POS version requires the matching provisional-checkout Functions update before a sale with packaging can be added. No cart details were changed."); return;
  }
  // The coordinator preflights and records mixed legacy groups separately at
  // checkout. Keep provisional compatibility checks scoped to provisional
  // lines so an existing verified/opening line is not mistaken for one.
  const sameUnit = saleCart.find((item) => item.provisionalOpeningStock && item.productId === product.id && item.saleUnit === saleUnit);
  const sameProduct = saleCart.filter((item) => item.provisionalOpeningStock && item.productId === product.id);
  if (sameProduct.some((item) => item.provisionalExpectedRevision !== provisionalEligibility.expectedRevision || !provisionalPackagingMatches(item.provisionalDetails, details))) {
    renderSales("This product already has different provisional packaging in the cart. Remove the conflicting line and explicitly correct the details before continuing."); return;
  }
  if (sameUnit) {
    if (!provisionalDetailsMatch(sameUnit.provisionalDetails, details)) {
      renderSales("This product and unit already has a different provisional price or packaging. Remove that line and explicitly correct it; its details were not changed."); return;
    }
    sameUnit.quantity += quantity;
  } else {
    if (saleCart.length >= 20) { renderSales("A provisional opening-stock sale supports up to 20 lines."); return; }
    saleCart.push({ productId: payload.productId, quantity, saleUnit,
      unit: saleUnit === "bulk" ? details.bulkUnit : details.baseUnit,
      provisionalOpeningStock: true, provisionalDetails: details,
      provisionalExpectedRevision: payload.expectedRevision });
  }
  provisionalDraft = {};
  salesNotice = `${product.name} ${saleUnit === "bulk" ? details.bulkUnit : details.baseUnit} line added to the cart.`;
  renderSales();
}

function formatSaleStock(product) {
  const quantity = getCommittedBaseQuantity(product);
  if (!supportsBulkSelling(product)) return `${quantity} ${product?.baseUnit || "base unit"}(s)`;
  const unitsPerBulk = Number(product?.unitsPerBulk || 1) > 0 ? Number(product.unitsPerBulk) : 1;
  return `${Math.floor(quantity / unitsPerBulk)} ${product?.bulkUnit || "bulk unit"}(s) and ${quantity % unitsPerBulk} ${product?.baseUnit || "base unit"}(s)`;
}

function getCommittedBaseQuantity(product) {
  return app.getSellableQuantity(product);
}

function getProductUnitLabel(product, saleUnit = "bulk") {
  if (!product) {
    return saleUnit;
  }

  const opening = openingStockSetup(product.id);
  return saleUnit === "base"
    ? (opening?.baseUnit || product.baseUnit || "base unit")
    : (opening?.bulkUnit || product.bulkUnit || "bulk unit");
}

function getSaleUnitDisplayLabel(product, saleUnit = "base") {
  return `${saleUnit === "bulk" ? "Bulk" : "Single"} (${getProductUnitLabel(product, saleUnit)})`;
}

function getSaleUnitPrice(product, saleUnit = "bulk") {
  if (!product) {
    return 0;
  }
  if (saleUnit === "bulk" && !supportsBulkSelling(product)) return 0;

  // Approved v2 prices are stored in pesewas; legacy prices are in cedis.
  if (product.inventorySchemaVersion === 2 && product.pricingStatus === "approved") {
    const base = product.sellingPricePesewas;
    const conversion = product.unitsPerBulk;
    const explicitBulk = product.bulkSellingPricePesewas;
    const baseValid = Number.isSafeInteger(base) && base > 0;
    const conversionValid = Number.isSafeInteger(conversion) && conversion > 0;
    const bulk = explicitBulk == null
      ? (baseValid && conversionValid ? base * conversion : NaN)
      : explicitBulk;
    const price = saleUnit === "base" ? base : bulk;

    if (baseValid && Number.isSafeInteger(price) && price > 0) {
      return price / 100;
    }
  }

  const opening = openingStockSetup(product.id);
  if (opening) return Number(saleUnit === "base" ? opening.basePricePesewas : opening.bulkPricePesewas) / 100;

  // Never offer a receipt price, a derived price, or the sibling unit's price
  // as a sellable POS amount. Checkout uses the same explicit-price rule.
  return Number(saleUnit === "base" ? product.sellingPrice || 0 : product.bulkSellingPrice || 0);
}

function toBaseQuantity(product, quantity, saleUnit = "bulk") {
  if (!product) {
    return 0;
  }

  const opening = openingStockSetup(product.id);
  return saleUnit === "base" || !supportsBulkSelling(product)
    ? quantity
    : quantity * Number(opening?.unitsPerBulk || product.unitsPerBulk || 1);
}

function getCartProductBaseQuantity(product) {
  if (!product) {
    return 0;
  }

  return saleCart
    .filter((item) => item.productId === product.id)
    .reduce((sum, item) => sum + toBaseQuantity(product, item.quantity, item.saleUnit), 0);
}

function formatBaseQuantity(product, quantity) {
  const unitLabel = product?.baseUnit || "base unit";
  return `${quantity} ${unitLabel}(s)`;
}

function getSaleAvailabilitySummary(product, saleUnit = "bulk") {
  if (!product) {
    return {
      committedBaseQuantity: 0,
      reservedBaseQuantity: 0,
      availableBaseQuantity: 0,
      unitLabel: saleUnit,
      unitPrice: 0
    };
  }

  const opening = openingStockSetup(product.id);
  const committedBaseQuantity = getCommittedBaseQuantity(product);
  const reservedBaseQuantity = getCartProductBaseQuantity(product);
  const availableBaseQuantity = opening ? null : Math.max(committedBaseQuantity - reservedBaseQuantity, 0);

  return {
    committedBaseQuantity,
    reservedBaseQuantity,
    availableBaseQuantity,
    unitLabel: getProductUnitLabel(product, saleUnit),
    unitPrice: getSaleUnitPrice(product, saleUnit)
  };
}

function renderSaleEntry(product, unresolvedCheckout) {
  const prompt = initialPricePrompt?.productId === product.id && initialPricePrompt.saleUnit === selectedSaleUnit ? initialPricePrompt : null;
  const baseUnitLabel = product.baseUnit || "base unit";
  const bulkUnitLabel = product.bulkUnit || "bulk unit";
  if (prompt) {
    const selectedLabel = getSaleUnitDisplayLabel(product, prompt.saleUnit);
    if (!prompt.mayInitialize) return `<div class="message error"><strong>${escapeHtml(selectedLabel)} has no approved selling price.</strong><br>Ask an active Admin to initialize this missing price. Existing prices must be changed in Price Changes.</div>`;
    return `<div class="message error"><strong>${escapeHtml(selectedLabel)} has no approved selling price.</strong><br>Set the first approved price before adding this same line to the basket. The other unit is unchanged.</div>
      <div class="form-row"><label for="initialSalePrice">Initial ${escapeHtml(selectedLabel)} selling price (GH₵)</label><input id="initialSalePrice" class="number-field" type="text" inputmode="decimal" autocomplete="off" placeholder="0.00" ${initialPriceSaving ? "disabled" : ""}></div>
      <button class="sale-add-button" type="button" onclick="initializeSelectedSalePrice()" ${unresolvedCheckout || initialPriceSaving ? "disabled" : ""}>${initialPriceSaving ? "Approving…" : `Approve ${escapeHtml(prompt.saleUnit === "bulk" ? "Bulk" : "Single")} price & add to cart`}</button>
      <p class="field-hint">This is an Admin-only first-price approval with an audit record. Use Price Changes for an approved price.</p>`;
  }
  return `<div class="form-row">
      <label for="saleUnit">Sale unit</label>
      <select id="saleUnit" onchange="updateSalePreview()">
        ${supportsBulkSelling(product) ? `<option value="bulk" ${selectedSaleUnit === "bulk" ? "selected" : ""}>Bulk (${bulkUnitLabel})</option>` : ""}
        <option value="base" ${selectedSaleUnit === "base" ? "selected" : ""}>Single (${baseUnitLabel})</option>
      </select>
    </div>
    <div class="form-row">
      <label for="qty">Quantity (${getSaleUnitDisplayLabel(product, selectedSaleUnit)})</label>
      <input id="qty" class="number-field" type="number" inputmode="numeric" min="1" step="1" enterkeyhint="done">
    </div>
    <p class="field-hint">${state.settings?.tax?.pricingBasis === "inclusive" ? "Tax inclusive: the entered unit price already includes applicable taxes." : "Tax exclusive: applicable taxes are added to the entered unit price at checkout."}</p>
    <button class="sale-add-button" type="button" onclick="addSaleCartItem()" ${unresolvedCheckout ? "disabled" : ""}>Add to cart</button>`;
}

function getCartTotal() {
  return saleCart.reduce((sum, item) => {
    if (item.provisionalOpeningStock) return sum + (Number(item.provisionalDetails?.unitPricePesewas || 0) / 100 * item.quantity);
    const product = state.products.find((candidate) => candidate.id === item.productId);
    const unitPrice = getSaleUnitPrice(product, item.saleUnit);

    return sum + (unitPrice * item.quantity);
  }, 0);
}

function renderCartItems() {
  if (saleCart.length === 0) {
    return `<div class="sale-cart-empty">No products added yet.</div>`;
  }

  return saleCart.map((item, index) => {
    const product = state.products.find((candidate) => candidate.id === item.productId);
    const unitLabel = item.provisionalOpeningStock ? (item.provisionalDetails.saleUnit === "bulk" ? item.provisionalDetails.bulkUnit : item.provisionalDetails.baseUnit) : getSaleUnitDisplayLabel(product, item.saleUnit);
    const unitPrice = item.provisionalOpeningStock ? Number(item.provisionalDetails.unitPricePesewas) / 100 : getSaleUnitPrice(product, item.saleUnit);
    const itemTotal = unitPrice * item.quantity;

    return `
      <div class="sale-cart-row">
        <div>
          <strong>${product?.name || "Unknown product"}</strong>
          <small>${item.quantity} ${unitLabel}(s)</small>
        </div>
        <div class="sale-cart-item-actions">
          <span>${window.app.formatReceiptCurrency(itemTotal)}</span>
          <div class="sale-quantity-controls" aria-label="Quantity controls for ${product?.name || "cart item"}">
            <button id="saleCartDecrease-${index}" type="button" aria-label="Decrease quantity" onclick="adjustSaleCartItem(${index}, -1)">−</button>
            <b>${item.quantity}</b>
            <button id="saleCartIncrease-${index}" type="button" aria-label="Increase quantity" onclick="adjustSaleCartItem(${index}, 1)">+</button>
          </div>
          <button class="sale-remove-button" type="button" onclick="removeSaleCartItem(${index})">Remove</button>
        </div>
      </div>
    `;
  }).join("");
}

function renderSales(error = "") {
  const priorFocus = captureSalesFocus();
  ensureStockState();
  const coordinatedAttempt = getSavedCoordinatedBasket();
  const coordinatedRecoveryError = coordinatedAttempt?.recoveryError || "";
  if ((!coordinatedAttempt || coordinatedRecoveryError) && !coordinatedRecoveryDiscoveryStarted) {
    coordinatedRecoveryDiscoveryStarted = true;
    void discoverCoordinatedBaskets().then((attempts) => {
      if (attempts.length && app.getCurrentPage?.() === "sales") renderSales("A saved coordinated purchase was recovered for this cashier.");
    }).catch(() => {});
  }
  const unresolvedCoordinatedAttempt = coordinatedAttempt && coordinatedAttempt.status !== "completed" ? coordinatedAttempt : null;
  const unresolvedCheckout = getUnresolvedSecureCheckout() || getUnresolvedOpeningStockCheckout() || getUnresolvedProvisionalOpeningStockCheckout() || getUnresolvedLegacyCheckout() || unresolvedCoordinatedAttempt;

  // An uncertain callable response can still have committed. Restore its exact
  // persisted request after a refresh so the cashier can only retry that key.
  if (unresolvedCheckout && saleCart.length === 0) {
    const payload = unresolvedCheckout.payloadJson ? JSON.parse(unresolvedCheckout.payloadJson) : { items: coordinatedAttempt?.cart || coordinatedAttempt?.response?.items || coordinatedAttempt?.response?.groups?.flatMap((group) => group.items || []) || [], paymentMethod: coordinatedAttempt?.paymentMethod };
    saleCart = Array.isArray(payload.items) ? payload.items.map((item) => {
      const product = state.products.find((entry) => entry.id === item.productId);
      if (item.details) return { productId: item.productId, quantity: item.quantity, saleUnit: item.details.saleUnit,
        unit: item.details.saleUnit === "bulk" ? item.details.bulkUnit : item.details.baseUnit,
        provisionalOpeningStock: true, provisionalDetails: item.details, provisionalExpectedRevision: item.expectedRevision };
      return { productId: item.productId, quantity: item.quantity, saleUnit: item.unit, unit: getProductUnitLabel(product, item.unit) };
    }) : payload.details ? [{
      productId: payload.productId, quantity: payload.quantity, saleUnit: payload.details.saleUnit,
      unit: payload.details.saleUnit === "bulk" ? payload.details.bulkUnit : payload.details.baseUnit,
      provisionalOpeningStock: true, provisionalDetails: payload.details,
      provisionalExpectedRevision: payload.expectedRevision
    }] : [];
    selectedSalePaymentMethod = ({ cash: "Cash", mobile_money: "MoMo", cash_mobile_money: "Cash + MoMo", card: "Card" })[payload.paymentMethod] || "Cash";
    if (payload.payment) {
      paymentDraft = {
        cashReceived: Number.isSafeInteger(payload.payment.cashReceivedPesewas) ? String(payload.payment.cashReceivedPesewas / 100) : "",
        momoAmount: Number.isSafeInteger(payload.payment.momoAppliedPesewas) ? String(payload.payment.momoAppliedPesewas / 100) : ""
      };
    }
  }

  if (state.products.length === 0) {
    renderPage(`
      <div class="page-title">
        <h2>💰 Record Sale</h2>
        <p>Sell from existing stock after products have been received.</p>
      </div>
      <div class="message error">Add a product before recording a sale.</div>
      <button onclick="navigate('addProduct')">Add Product</button>
    `);
    return;
  }

  const products = sortProductsForPresentation(state.products);
  const reconciliationRequired = products.filter(openingStockReconciliationRequired);

  if (!selectedProductId || !products.some((product) => product.id === selectedProductId)) {
    selectedProductId = products[0]?.id || "";
  }

  const selectedProduct = products.find((product) => product.id === selectedProductId) || products[0];
  if (!selectedProduct) {
    return;
  }

  const options = products.map(
    (product) => `<option value="${product.id}" ${product.id === selectedProduct.id ? "selected" : ""}>${product.name}</option>`
  ).join("");
  if (!supportsBulkSelling(selectedProduct)) selectedSaleUnit = "base";
  const { availableBaseQuantity } = getSaleAvailabilitySummary(selectedProduct, selectedSaleUnit);
  const productCards = sortProductsForPresentation(products
    .filter((product) => !openingStockReconciliationRequired(product) && (getCommittedBaseQuantity(product) > 0 || openingStockSetup(product.id) || isPotentialProvisionalProduct(product)))
    .map((product) => {
      const price = getSaleUnitPrice(product, selectedSaleUnit);
      const isSelected = product.id === selectedProduct.id;
    return `<button type="button" class="sale-product-card ${isSelected ? "is-selected" : ""}" data-sale-product-search="${escapeHtml(`${product.name} ${product.category || ""}`.toLowerCase())}" onclick="selectSaleProduct('${product.id}')"><strong>${escapeHtml(product.name)}</strong><small>${escapeHtml(product.category || getSaleUnitDisplayLabel(product, selectedSaleUnit))}</small><b>${price > 0 ? app.formatReceiptCurrency(price) : "Price required"}</b></button>`;
    })).join("");
  const localPrinter = localStorage.getItem("receiptPrinterType") === "mpt58";
  const canManagePrinter = hasPermission("manage_settings");
  const printerMessage =
    localStorage.getItem("receiptPrinterType") === "android-rawbt"
      ? "Android / RawBT selected"
      : localPrinter
    ? (posPrinterStatus.loading
      ? "Checking local printer…"
      : posPrinterStatus.ready === true
        ? "Local printer ready"
        : posPrinterStatus.ready === false
          ? "Local printer needs attention"
          : "Local printer selected")
    : "Browser receipt selected";

  renderPage(`
    <div class="page-title">
      <h2>💰 Record Sale</h2>
      <p>Choose a product, unit type, and quantity to complete a sale. Prices are tax inclusive when that option is enabled in Tax Settings; base and bulk prices remain independent.</p>
    </div>

    ${error ? `<div class="message error">${error}</div>` : ""}
    ${coordinatedRecoveryError ? `<div class="message error">${escapeHtml(coordinatedRecoveryError)}</div>` : ""}
    ${coordinatedAttempt?.status === "completed" && buildCombinedReceipt(coordinatedAttempt) ? `<div class="message success">A completed coordinated receipt is available on this device. <button type="button" onclick="openRecoveredCoordinatedReceipt()">Open receipt again</button></div>` : ""}
    <div class="sr-only" aria-live="polite">${escapeHtml(salesNotice)}</div>
    ${unresolvedCheckout ? `<div class="message error">A server checkout is awaiting confirmation. Its cart cannot be changed. Use “Review & complete sale” to retry the same server request.</div>` : ""}
    ${reconciliationRequired.length ? `<div class="message error"><strong>Reconciliation required — POS basket preserved</strong><br>${reconciliationRequired.map((product) => escapeHtml(product.name)).join(", ")} has recorded legacy stock while Opening Stock is unverified. No new sale was committed for that product. An active Admin must use <strong>Opening Stock → Reconciliation required</strong> and choose <strong>Reconcile product</strong>. <button type="button" onclick="navigate('openingStock')">Open Opening Stock</button></div>` : ""}

    <div class="sale-panel sale-pos-layout">
      <div class="sale-summary">
        <strong>Available Stock</strong>
        <span>${openingStockSetup(selectedProduct.id) ? "Opening stock: count still required" : formatSaleStock(selectedProduct)}</span>
        <small>${openingStockSetup(selectedProduct.id) ? "This Admin-approved item records sales without a stock deduction until the physical count is confirmed." : `Available for next sale: ${formatBaseQuantity(selectedProduct, availableBaseQuantity)}`}</small>
      </div>

      ${productSearchOpen ? `<section class="sale-product-picker" aria-label="Product selection">
        <div class="sale-section-heading"><div><h3>Find products</h3><p>Search, then tap an item to select it.</p></div></div>
        <input id="saleProductSearch" class="sale-product-search" type="search" inputmode="search" autocomplete="off" placeholder="Search products or categories" oninput="filterSaleProducts(this.value)">
        <div id="saleProductCards" class="sale-product-cards">${productCards || '<p class="sale-cart-empty">No sellable or approved opening-stock products match the current list.</p>'}</div>
      </section>` : `<section class="sale-product-picker sale-selected-product" aria-label="Selected product">
        <div class="sale-section-heading"><div><p class="jyaano-eyebrow">Selected product</p><h3>${escapeHtml(selectedProduct.name)}</h3><p>${escapeHtml(selectedProduct.category || "Ready to add to this sale")}</p></div><button id="searchAnotherProduct" type="button" onclick="searchAnotherSaleProduct()">Search another product</button></div>
      </section>`}

      <div class="form-column sale-entry-form">
        <div class="form-row">
          <label for="productIndex">Product</label>
          <select id="productIndex" onchange="selectSaleProduct(this.value)">${options}</select>
        </div>

        ${openingStockReconciliationRequired(selectedProduct) ? `<div class="message error"><strong>${escapeHtml(selectedProduct.name)} needs reconciliation.</strong><br>This POS basket remains unchanged. An active Admin must use Opening Stock → Reconciliation required → Reconcile product before this item can be sold.</div>` : (isPotentialProvisionalProduct(selectedProduct) && !openingStockSetup(selectedProduct.id) ? renderProvisionalEntry(selectedProduct, unresolvedCheckout) : renderSaleEntry(selectedProduct, unresolvedCheckout))}
      </div>

      <div class="sale-cart">
        <div class="sale-cart-header">
          <strong>Sale Items</strong>
          <span>${window.app.formatReceiptCurrency(getCartTotal())}</span>
        </div>
        <div class="sale-cart-list">
          ${renderCartItems()}
        </div>
        <div class="sale-payment-methods" role="group" aria-label="Payment method">
          <span>Payment method</span>
          ${LEGACY_SALE_PAYMENT_METHODS.map((method) => `<button class="${selectedSalePaymentMethod === method ? "is-selected" : ""}" type="button" aria-pressed="${selectedSalePaymentMethod === method}" onclick="setSalePaymentMethod('${method}')" ${unresolvedCheckout ? "disabled" : ""}>${method}</button>`).join("")}
        </div>
        <div class="sale-checkout-total"><span>Cart total</span><strong>${window.app.formatReceiptCurrency(getCartTotal())}</strong></div>
        <button id="completeSaleButton" class="sale-complete-button" onclick="confirmSale()" ${saleCart.length ? "" : "disabled"}>${unresolvedCheckout ? "Resume saved checkout" : "Review & complete sale"}</button>
        ${unresolvedCoordinatedAttempt?.response?.canCancel === true ? '<button id="cancelSavedCheckoutButton" type="button" onclick="cancelSavedCoordinatedCheckout()">Cancel saved checkout</button><small>Only cancel before submitting any component and after resolving any customer payment.</small>' : ""}
        <div class="sale-printer-status"><span class="${localPrinter && posPrinterStatus.ready === true ? "is-ready" : ""}">● ${printerMessage}</span>${canManagePrinter ? '<button type="button" onclick="navigate(\'printerSettings\')">Printer & reconnect</button>' : '<small>Printer settings are managed by authorized staff.</small>'}</div>
      </div>
    </div>
  `);

  restoreSalesFocus(priorFocus);

  if (localPrinter && canManagePrinter && !posPrinterStatus.checked && !posPrinterStatus.loading) {
    void refreshPosPrinterStatus();
  }
}

function basketIsLocked() {
  const coordinatedAttempt = getSavedCoordinatedBasket();
  return Boolean(getUnresolvedSecureCheckout() || getUnresolvedOpeningStockCheckout() || getUnresolvedProvisionalOpeningStockCheckout() || getUnresolvedLegacyCheckout() ||
    (coordinatedAttempt && coordinatedAttempt.status !== "completed"));
}

async function refreshPosPrinterStatus() {
  posPrinterStatus.loading = true;
  try {
    const status = await fetchPrinterBridgeStatus();
    posPrinterStatus = {
      checked: true,
      loading: false,
      ready: status.ready === true,
      message: status.message || ""
    };
  } catch (error) {
    posPrinterStatus = {
      checked: true,
      loading: false,
      ready: false,
      message: error?.message || "Receipt print service is unavailable."
    };
  }

  if (app.getCurrentPage?.() === "sales") {
    renderSales();
  }
}

function setSaleProcessing(isProcessing) {
  const button = document.getElementById("completeSaleButton");

  if (!button) {
    return;
  }

  button.disabled = isProcessing;
  button.innerHTML = isProcessing
    ? `<span class="button-spinner" aria-hidden="true"></span>Processing sale...`
    : "Complete Sale";
}

function updateSalePreview() {
  const productId = document.getElementById("productIndex")?.value;
  const saleUnit = document.getElementById("saleUnit")?.value || selectedSaleUnit;
  const product = state.products.find((item) => item.id === productId);
  const summary = document.querySelector(".sale-summary");
  const quantityLabel = document.querySelector("label[for='qty']");
  const unitSelect = document.getElementById("saleUnit");

  if (!product || !summary || !quantityLabel || !unitSelect) {
    return;
  }

  selectedProductId = product.id;
  selectedSaleUnit = saleUnit === "bulk" && !supportsBulkSelling(product) ? "base" : saleUnit;
  if (initialPricePrompt && (initialPricePrompt.productId !== product.id || initialPricePrompt.saleUnit !== selectedSaleUnit)) initialPricePrompt = null;
  if (isPotentialProvisionalProduct(product) && !openingStockSetup(product.id) && provisionalEligibility.productId !== product.id) {
    provisionalDraft = {};
    void loadProvisionalEligibility(product.id);
    return;
  }
  const {
    availableBaseQuantity,
    unitLabel
  } = getSaleAvailabilitySummary(product, saleUnit);
  quantityLabel.textContent = `Quantity (${getSaleUnitDisplayLabel(product, saleUnit)})`;
  unitSelect.innerHTML = `
    ${supportsBulkSelling(product) ? `<option value="bulk" ${selectedSaleUnit === "bulk" ? "selected" : ""}>Bulk (${product.bulkUnit || "bulk unit"})</option>` : ""}
    <option value="base" ${selectedSaleUnit === "base" ? "selected" : ""}>Single (${product.baseUnit || "base unit"})</option>
  `;

  summary.innerHTML = `
    <strong>Available Stock</strong>
    <span>${formatSaleStock(product)}</span>
    <small>Available for next sale: ${formatBaseQuantity(product, availableBaseQuantity)}</small>
  `;
}

async function addSaleCartItem(retry = null) {
  ensureStockState();
  if (basketIsLocked()) return;

  const productId = retry?.productId || document.getElementById("productIndex")?.value;
  const saleUnit = retry?.saleUnit || document.getElementById("saleUnit")?.value || "base";
  const quantity = Number(retry?.quantity ?? document.getElementById("qty")?.value);
  const product = state.products.find((item) => item.id === productId);

  if (!product) {
    renderSales("Choose a product before adding it to the sale.");
    return;
  }

  if (openingStockReconciliationRequired(product)) {
    renderSales(`${product.name} has recorded legacy stock while its Opening Stock count is unverified. No sale was committed and your basket was preserved. An active Admin must use Opening Stock → Reconciliation required → Reconcile product.`);
    return;
  }

  if (isPotentialProvisionalProduct(product) && !openingStockSetup(product.id)) {
    renderSales("This unconfigured legacy product can only be added through the server-confirmed provisional details form.");
    return;
  }
  if (saleUnit === "bulk" && !supportsBulkSelling(product)) {
    renderSales(`${product.name} is approved for individual-unit sales only.`);
    return;
  }

  if (!Number.isInteger(quantity) || quantity <= 0) {
    renderSales("Quantity must be a whole number greater than zero.");
    return;
  }

  selectedProductId = productId;
  selectedSaleUnit = saleUnit;

  if (Number(product.inventorySchemaVersion) !== 2 && !openingStockSetup(productId)) {
    try {
      const priceCheck = await checkLegacyPosPrice({ productId, saleUnit, quantity });
      if (priceCheck?.status === "missing_price") {
        initialPricePrompt = { productId, saleUnit, quantity, mayInitialize: priceCheck.mayInitialize === true,
          expectedSetup: priceCheck.expectedSetup, expectedQuantity: priceCheck.expectedQuantity };
        renderSales(`${getSaleUnitDisplayLabel(product, saleUnit)} needs an approved initial price before it can be added.`);
        return;
      }
      if (priceCheck?.status !== "approved" && priceCheck?.status !== "verified_opening_stock") {
        renderSales("This product must use its current server-approved checkout path. Refresh inventory and try again.");
        return;
      }
    } catch (error) {
      renderSales(toUserMessage(error, "Unable to confirm the approved price before adding this product."));
      return;
    }
  }
  initialPricePrompt = null;

  const requestedBaseQuantity = toBaseQuantity(product, quantity, saleUnit);
  const existingCartItem = saleCart.find((item) => item.productId === productId && item.saleUnit === saleUnit);
  const existingBaseQuantity = getCartProductBaseQuantity(product);
  const opening = openingStockSetup(productId);
  // Mixed legacy baskets are now admitted only to the server coordinator at
  // confirmation time. It preflights every component or rejects without a
  // fallback submission; existing homogeneous paths remain unchanged.

  if (!opening && requestedBaseQuantity + existingBaseQuantity > getCommittedBaseQuantity(product)) {
    renderSales(`Not enough stock available for ${product.name}. Reduce the quantity or refresh inventory before trying again.`);
    return;
  }

  if (existingCartItem) {
    existingCartItem.quantity += quantity;
  } else {
    saleCart.push({
      productId,
      quantity,
      unit: getProductUnitLabel(product, saleUnit),
      saleUnit
    });
  }

  renderSales();

  const quantityInput = document.getElementById("qty");
  if (quantityInput) {
    quantityInput.value = "";
  }
}

async function initializeSelectedSalePrice() {
  const prompt = initialPricePrompt;
  const product = state.products.find((item) => item.id === prompt?.productId);
  const raw = String(/** @type {HTMLInputElement | null} */ (document.getElementById("initialSalePrice"))?.value || "").trim();
  const pricePesewas = Math.round(Number(raw) * 100);
  if (!prompt || !product || !Number.isSafeInteger(pricePesewas) || pricePesewas < 1 || pricePesewas !== Number(raw) * 100) {
    renderSales("Enter a valid initial selling price with no more than two decimal places.");
    return;
  }
  try {
    initialPriceSaving = true;
    renderSales();
    const initialized = await initializeLegacyProductPrice({ productId: prompt.productId, saleUnit: prompt.saleUnit,
      expectedSetup: prompt.expectedSetup, expectedQuantity: prompt.expectedQuantity, pricePesewas,
      notes: `POS first-price approval for ${prompt.saleUnit === "bulk" ? "Bulk" : "Single"} unit before cart entry.` });
    Object.assign(product, initialized.product || {});
    initialPricePrompt = null;
    salesNotice = `${getSaleUnitDisplayLabel(product, prompt.saleUnit)} price approved (audit ${initialized.auditId}). Reviewing the same line again before it enters the cart.`;
    await addSaleCartItem({ productId: prompt.productId, saleUnit: prompt.saleUnit, quantity: prompt.quantity });
  } catch (error) {
    renderSales(toUserMessage(error, "Unable to approve the initial selling price. No cart line was added."));
  } finally {
    initialPriceSaving = false;
    if (initialPricePrompt && app.getCurrentPage?.() === "sales") renderSales();
  }
}

function removeSaleCartItem(index) {
  if (basketIsLocked()) return;
  saleCart.splice(index, 1);
  renderSales();
}

function adjustSaleCartItem(index, change) {
  if (basketIsLocked()) return;
  const item = saleCart[index];
  const product = state.products.find((candidate) => candidate.id === item?.productId);
  if (!item || !product) return;
  const nextQuantity = item.quantity + change;
  if (nextQuantity <= 0) {
    removeSaleCartItem(index);
    return;
  }
  const otherItemsBaseQuantity = saleCart
    .filter((_, itemIndex) => itemIndex !== index)
    .filter((candidate) => candidate.productId === product.id)
    .reduce((sum, candidate) => sum + toBaseQuantity(product, candidate.quantity, candidate.saleUnit), 0);
  if (!item.provisionalOpeningStock && !openingStockSetup(product.id) && toBaseQuantity(product, nextQuantity, item.saleUnit) + otherItemsBaseQuantity > getCommittedBaseQuantity(product)) {
    renderSales(`Not enough stock available for ${product.name}.`);
    return;
  }
  item.quantity = nextQuantity;
  renderSales();
}

function selectSaleProduct(productId) {
  if (!state.products.some((product) => product.id === productId)) return;
  selectedProductId = productId;
  initialPricePrompt = null;
  provisionalDraft = {};
  productSearchOpen = false;
  salesNotice = "";
  const product = state.products.find((entry) => entry.id === productId);
  if (isPotentialProvisionalProduct(product) && !openingStockSetup(productId)) void loadProvisionalEligibility(productId);
  requestedSalesFocus = isPotentialProvisionalProduct(product) && !openingStockSetup(productId) ? "searchAnotherProduct" : "qty";
  renderSales();
}

function searchAnotherSaleProduct() {
  productSearchOpen = true;
  requestedSalesFocus = "saleProductSearch";
  renderSales();
}

function filterSaleProducts(query = "") {
  const normalizedQuery = query.trim().toLowerCase();
  /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("[data-sale-product-search]")).forEach((card) => {
    card.hidden = Boolean(normalizedQuery) && !card.dataset.saleProductSearch.includes(normalizedQuery);
  });
}

function setSalePaymentMethod(method) {
  if (basketIsLocked()) return;
  selectedSalePaymentMethod = method;
  paymentDraft = { cashReceived: "", momoAmount: "" };
  renderSales();
}

function payablePesewas(confirmation) {
  if (confirmation?.coordinatedBasket) return Number.isSafeInteger(confirmation.totalAmountPesewas) ? confirmation.totalAmountPesewas : Math.round((Number(confirmation.completedAmount || 0) + Number(confirmation.remainingAmount || 0)) * 100);
  return Number(confirmation?.sale?.totalAmountPesewas) || Math.round(Number(confirmation?.sale?.totalAmount || 0) * 100);
}

function paymentFields(totalPesewas) {
  if (selectedSalePaymentMethod === "MoMo") return `<div class="sale-payment-details"><strong>Payments</strong><span>Confirmed MoMo <b>${app.formatReceiptCurrency(totalPesewas / 100)}</b></span></div>`;
  if (selectedSalePaymentMethod === "Card") return "";
  const split = selectedSalePaymentMethod === "Cash + MoMo";
  return `<div class="sale-payment-details">
    <strong>Payments</strong>
    ${split ? `<label for="paymentMomoAmount">Confirmed MoMo amount (GHS)</label><input id="paymentMomoAmount" type="number" inputmode="decimal" min="0" step="0.01" value="${escapeHtml(paymentDraft.momoAmount)}" oninput="updatePaymentPreview()">` : ""}
    <label for="paymentCashReceived">Cash received (GHS)</label><div class="sale-payment-input"><input id="paymentCashReceived" type="number" inputmode="decimal" min="0" step="0.01" value="${escapeHtml(paymentDraft.cashReceived)}" oninput="updatePaymentPreview()"><button type="button" onclick="setExactCash()">Exact cash</button></div>
    <p id="paymentPreview" class="field-hint" aria-live="polite"></p>
  </div>`;
}

function setExactCash() {
  const total = payablePesewas(pendingCheckoutQuote);
  const momo = /** @type {HTMLInputElement|null} */ (document.getElementById("paymentMomoAmount"));
  const received = /** @type {HTMLInputElement|null} */ (document.getElementById("paymentCashReceived"));
  const momoPesewas = momo?.value ? Math.round(Number(momo.value) * 100) : 0;
  if (received) received.value = String(Math.max(0, total - momoPesewas) / 100);
  updatePaymentPreview();
}

function updatePaymentPreview() {
  const total = payablePesewas(pendingCheckoutQuote);
  const cashReceived = /** @type {HTMLInputElement|null} */ (document.getElementById("paymentCashReceived"))?.value || "";
  const momoAmount = /** @type {HTMLInputElement|null} */ (document.getElementById("paymentMomoAmount"))?.value || "";
  paymentDraft = { cashReceived, momoAmount };
  const preview = paymentPreview(selectedSalePaymentMethod, paymentDraft, total);
  const destination = document.getElementById("paymentPreview");
  if (!destination) return;
  if (!preview.valid) { destination.textContent = "Enter the confirmed amounts that cover the final payable total."; return; }
  destination.textContent = `Cash due: ${app.formatReceiptCurrency(preview.cashDuePesewas / 100)} · Change: ${app.formatReceiptCurrency(preview.changeGivenPesewas / 100)}`;
}

function openRecoveredCoordinatedReceipt() {
  const combined = buildCombinedReceipt(getSavedCoordinatedBasket());
  if (!combined) { renderSales("The saved receipt is incomplete. Resume the exact checkout instead of creating a replacement sale."); return; }
  const printerType = getSelectedPrinterType();
  if (printerType === "android-rawbt") renderAndroidRawBtReceiptPage(combined);
  else if (printerType === "mpt58") renderMptReceiptPage(combined);
  else if (printerType === "web-serial") renderWebSerialReceiptPage(combined);
  else renderReceiptPage(combined);
}

async function cancelSavedCoordinatedCheckout() {
  const attempt = getSavedCoordinatedBasket();
  if (!attempt?.response?.canCancel || saleSubmissionInFlight) return;
  if (!window.confirm("Cancel this saved checkout? This is safe only when no component sale was submitted and any customer payment has been returned or was never taken.")) return;
  try {
    saleSubmissionInFlight = true;
    const cancelled = await cancelCoordinatedBasket();
    clearSavedCoordinatedBasket();
    saleCart = [];
    pendingCheckoutQuote = null;
    app.closeModal();
    renderSales(`Saved checkout ${cancelled.id} was cancelled before submission. No stock was deducted.`);
  } catch (error) {
    renderSales(toUserMessage(error, "This checkout could not be cancelled. Resume the exact saved checkout instead."));
  } finally {
    saleSubmissionInFlight = false;
  }
}

async function confirmSale() {
  if (saleCart.length === 0) {
    renderSales("Add at least one product before completing the sale.");
    return;
  }
  if (saleSubmissionInFlight) return;
  try {
    saleSubmissionInFlight = true;
    setSaleProcessing(true);
    // Do not infer the route from the cart or listeners. This read-only server
    // preflight is the authority for approval, count and provisional status.
    const savedCoordinator = getSavedCoordinatedBasket();
    // Recovery refreshes only the server-saved basket. The browser never
    // supplies replacement lines for a partial checkout.
    const recoveredCoordinator = savedCoordinator && savedCoordinator.status !== "completed" && savedCoordinator.response?.groups?.length
      ? await refreshSavedCoordinatedBasket() : null;
    if (recoveredCoordinator?.status === "completed") {
      saleCart = []; pendingCheckoutQuote = null; openRecoveredCoordinatedReceipt(); return;
    }
    if (recoveredCoordinator?.status === "cancelled") {
      clearSavedCoordinatedBasket(); saleCart = []; pendingCheckoutQuote = null;
      renderSales("This saved checkout was cancelled. Start a new sale only after checking that no payment remains outstanding."); return;
    }
    if (recoveredCoordinator) {
      selectedSalePaymentMethod = ({ cash: "Cash", mobile_money: "MoMo", cash_mobile_money: "Cash + MoMo", card: "Card" })[recoveredCoordinator.paymentMethod] || "Cash";
      const priorPayment = recoveredCoordinator.payment || recoveredCoordinator.previousPayment;
      if (priorPayment) paymentDraft = {
        cashReceived: String(priorPayment.cashReceivedPesewas / 100),
        momoAmount: String(priorPayment.momoAppliedPesewas / 100)
      };
    }
    const routing = recoveredCoordinator ? null : await quoteBasketCheckout(saleCart, selectedSalePaymentMethod);
    const coordinatorResult = routing?.route === "coordinated" ? await quoteCoordinatedBasket(saleCart, selectedSalePaymentMethod) : null;
    const resolvedRoute = recoveredCoordinator ? "coordinated" : (coordinatorResult?.response?.route || routing?.route);
    const resolvedQuote = coordinatorResult?.response?.quote || routing?.quote;
    const confirmation = /** @type {any} */ (resolvedRoute === "coordinated"
      ? { coordinatedBasket: true, ...(recoveredCoordinator || coordinatorResult.response) }
      : resolvedRoute === "legacy"
        ? { legacy: true, ...resolvedQuote }
        : resolvedRoute === "opening"
          ? { secure: false, openingStock: true, ...resolvedQuote }
          : resolvedRoute === "provisional"
            ? { secure: false, openingStock: false, provisionalOpeningStock: true, ...resolvedQuote }
            : await getCheckoutConfirmation(saleCart, selectedSalePaymentMethod));
    pendingCheckoutQuote = confirmation.secure || confirmation.legacy || confirmation.openingStock || confirmation.provisionalOpeningStock || confirmation.coordinatedBasket ? confirmation : null;
    const tax = confirmation.sale?.taxBreakdown;
    const combinedTotal = confirmation.coordinatedBasket ? Number(confirmation.completedAmount || 0) + Number(confirmation.remainingAmount || 0) : null;
    const authoritativeTotals = (confirmation.secure || confirmation.legacy || confirmation.openingStock || confirmation.provisionalOpeningStock) ? `
      <div class="sale-confirmation-totals">
        <span>${tax.pricingBasis === "inclusive" ? "Net (tax included)" : "Subtotal"} <b>${app.formatReceiptCurrency(confirmation.sale.subtotalAmount)}</b></span>
        <span>NHIL (${Number(tax.nhilRate || 0).toFixed(1)}%) <b>${app.formatReceiptCurrency(tax.nhilAmount)}</b></span>
        <span>GETFund (${Number(tax.getfundRate || 0).toFixed(1)}%) <b>${app.formatReceiptCurrency(tax.getfundAmount)}</b></span>
        <span>VAT (${Number(tax.vatRate || 0).toFixed(1)}%) <b>${app.formatReceiptCurrency(tax.vatAmount)}</b></span>
        ${tax.pricingBasis === "inclusive" ? "<span><b>Taxes are included in the final payable total.</b></span>" : ""}
        <strong>Final payable total <b>${app.formatReceiptCurrency(confirmation.sale.totalAmount)}</b></strong>
      </div>
    ` : confirmation.coordinatedBasket ? `<strong>Combined payable total <b>${app.formatReceiptCurrency(combinedTotal)}</b></strong><small>One confirmation records the preflighted component sales in order. A single customer printout is available only after every component is saved.</small>` : `<strong>${app.formatReceiptCurrency(getCartTotal())}</strong>`;
    const authorizesEnteredPrice = confirmation.mayAuthorizeEnteredPrices === true || confirmation.groups?.some((group) => group.mayAuthorizeEnteredPrices === true);
    const payable = payablePesewas(confirmation);
    if (selectedSalePaymentMethod === "Cash" && !paymentDraft.cashReceived) paymentDraft.cashReceived = String(payable / 100);
    app.openModal(`
    <section class="sale-confirmation">
      <p class="jyaano-eyebrow">Checkout confirmation</p>
      <h3>Complete this sale?</h3>
      <p>${saleCart.length} line item${saleCart.length === 1 ? "" : "s"} · ${selectedSalePaymentMethod}</p>
      ${authoritativeTotals}
      ${paymentFields(payable)}
      ${authorizesEnteredPrice ? "<p class=\"field-hint\"><strong>Completing this sale will approve the entered selling price.</strong></p>" : ""}
      <small>Confirm once to record the sale. Receipt delivery is selected after the completed sale.</small>
      <div><button id="confirmSaleButton" class="sale-complete-button" type="button" onclick="recordSale()">Confirm & complete</button>${confirmation.coordinatedBasket && confirmation.canCancel === true ? '<button id="cancelQuotedCheckoutButton" type="button" onclick="cancelSavedCoordinatedCheckout()">Cancel saved checkout</button>' : ""}</div>
    </section>
    `);
    updatePaymentPreview();
  } catch (error) {
    pendingCheckoutQuote = null;
    logAppError("Checkout quote failed", error);
    renderSales(toUserMessage(error, "Unable to prepare the secure checkout. Reconnect and try again."));
  } finally {
    saleSubmissionInFlight = false;
    setSaleProcessing(false);
  }
}

async function recordSale() {
  ensureStockState();
  let refreshConfirmation = false;

  if (saleCart.length === 0) {
    renderSales("Add at least one product before completing the sale.");
    return;
  }

  if (saleSubmissionInFlight) return;
  try {
    saleSubmissionInFlight = true;
    setSaleProcessing(true);
    document.getElementById("confirmSaleButton")?.setAttribute("disabled", "disabled");
    const payment = paymentForSubmission(selectedSalePaymentMethod, paymentDraft, payablePesewas(pendingCheckoutQuote));
    if (pendingCheckoutQuote?.coordinatedBasket) {
      // Payment confirmation and component submission are intentionally
      // separate. The latter carries no browser cart/payment data: the saved
      // server attempt is the only authoritative submission payload.
      await confirmCoordinatedBasketPayment(selectedSalePaymentMethod, payment);
      const attempt = await submitCoordinatedBasket();
      const combined = buildCombinedReceipt(attempt);
      if (!combined) {
        pendingCheckoutQuote = { coordinatedBasket: true, ...attempt.response };
        app.closeModal();
        renderSales(`Saved ${app.formatReceiptCurrency(attempt.response.completedAmount)}. ${app.formatReceiptCurrency(attempt.response.remainingAmount)} remains. Completed items and payment method are locked; reconnect and retry this exact saved purchase.`);
        return;
      }
      saleCart = [];
      pendingCheckoutQuote = null;
      app.closeModal();
      const printerType = getSelectedPrinterType();
      if (printerType === "android-rawbt") renderAndroidRawBtReceiptPage(combined);
      else if (printerType === "mpt58") renderMptReceiptPage(combined);
      else if (printerType === "web-serial") renderWebSerialReceiptPage(combined);
      else renderReceiptPage(combined);
      return;
    }
    const sale = pendingCheckoutQuote?.legacy
      ? await submitLegacyCheckout({ cartItems: saleCart, paymentMethod: selectedSalePaymentMethod, payment, expectedQuoteFingerprint: pendingCheckoutQuote.quoteFingerprint })
      : await createSale(saleCart, selectedSalePaymentMethod, payment, pendingCheckoutQuote?.quoteFingerprint || "", pendingCheckoutQuote?.openingStock === true, pendingCheckoutQuote?.provisionalOpeningStock === true, pendingCheckoutQuote?.mayAuthorizeEnteredPrices === true);

    if (!state.sales.some((entry) => entry.id === sale.id)) state.sales.push(sale);
    app.saveState();
    saleCart = [];
    pendingCheckoutQuote = null;
    app.closeModal();

    const printerType = getSelectedPrinterType();

    if (printerType === "android-rawbt") {
      renderAndroidRawBtReceiptPage(sale);
    } else if (printerType === "mpt58") {
      renderMptReceiptPage(sale);
    } else if (printerType === "web-serial") {
      renderWebSerialReceiptPage(sale);
    } else {
      renderReceiptPage(sale);
    }

  } catch (error) {
    const message = toUserMessage(error, "Unable to complete the sale. Check stock availability and try again.");
    // These are known non-commits. Re-run the read-only authoritative quote and
    // show a new confirmation; unknown/partial outcomes remain on their saved
    // attempt and can never take this path.
    refreshConfirmation = !pendingCheckoutQuote?.coordinatedBasket && /Prices, taxes, stock, or eligibility changed before this sale was submitted|Prices or taxes changed before this sale was submitted|Selling details changed\. Review the refreshed checkout/i.test(message);
    if (refreshConfirmation) pendingCheckoutQuote = null;
    setSaleProcessing(false);
    logAppError("Sale completion failed", error);
    if (!refreshConfirmation) renderSales(message);
  } finally {
    saleSubmissionInFlight = false;
    if (refreshConfirmation) {
      app.closeModal();
      await confirmSale();
    }
  }
}

function getSelectedPrinterType() {
  return localStorage.getItem("receiptPrinterType") || "browser";
}

const globalWindow = /** @type {any} */ (window);
globalWindow.renderSales = renderSales;
globalWindow.updateSalePreview = updateSalePreview;
globalWindow.addSaleCartItem = addSaleCartItem;
globalWindow.initializeSelectedSalePrice = initializeSelectedSalePrice;
globalWindow.removeSaleCartItem = removeSaleCartItem;
globalWindow.adjustSaleCartItem = adjustSaleCartItem;
globalWindow.setExactCash = setExactCash;
globalWindow.setSalePaymentMethod = setSalePaymentMethod;
globalWindow.cancelSavedCoordinatedCheckout = cancelSavedCoordinatedCheckout;
globalWindow.openRecoveredCoordinatedReceipt = openRecoveredCoordinatedReceipt;
globalWindow.updatePaymentPreview = updatePaymentPreview;
globalWindow.selectSaleProduct = selectSaleProduct;
globalWindow.filterSaleProducts = filterSaleProducts;
globalWindow.setSalePaymentMethod = setSalePaymentMethod;
globalWindow.confirmSale = confirmSale;
globalWindow.recordSale = recordSale;
globalWindow.addProvisionalSaleCartItem = addProvisionalSaleCartItem;
globalWindow.rememberProvisionalDraft = rememberProvisionalDraft;
globalWindow.updateProvisionalPreview = updateProvisionalPreview;
globalWindow.changeProvisionalSaleUnit = changeProvisionalSaleUnit;
globalWindow.searchAnotherSaleProduct = searchAnotherSaleProduct;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
