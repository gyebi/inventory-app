import { receivePurchaseInCloudTransaction } from "../services/cloudProductService.js";
import { submitVerifiedOpeningStockReceipt } from "../services/openingStockReceivingService.js";
import { isSecureSalesEnabled } from "../services/secureCheckoutService.js";
import { getUnresolvedSecureReceive, submitSecureReceive } from "../services/secureReceivingService.js";
import { parsePesewas, purchaseFromSecureReceiveAttempt } from "../services/secureReceivingCore.js";
import { calculateLegacyReceivedQuantity, isLegacyBulkPricingEnabled, resolveLegacyPriceInitialization } from "../services/legacyReceivingCore.js";
import { createAppError, ERROR_FLAGS, logAppError, toUserMessage } from "../utils/errorUtils.js";
import { sortProductsForPresentation } from "../utils/presentationSort.js";

const CLOUD_SAVE_TIMEOUT_MS = 12000;

let receiveSubmissionInFlight = false;
let secureMode = { status: "loading", enabled: null };
let secureModePromise = null;
// Retain the idempotency key while this form is retried after an uncertain
// network result. A changed form deliberately starts a different delivery.
let openingDeliveryAttempt = null;

const {
  createStockBatchId,
  ensureStockState,
  isBatchExpired,
  navigate,
  renderPage,
  saveState,
  state
} = window.app;

function renderReceiveStock(error = "", suppliedValues = {}) {
  ensureStockState();
  const reconciliationRequired = (state.openingStockProducts || [])
    .map((setup) => ({ setup, product: state.products.find((product) => product.id === setup.productId) }))
    .filter(({ setup, product }) => setup.status === "unverified" && Number(product?.quantity || 0) > 0);

  if (state.products.length === 0) {
    renderPage(`
      <div class="page-title">
        <h2>Receive Stock</h2>
        <p>Create product records before receiving supplier purchases.</p>
      </div>
      <div class="message error">Add a product before receiving stock.</div>
      <button onclick="navigate('addProduct')">Add Product</button>
    `);
    return;
  }

  const unresolvedAttempt = getUnresolvedSecureReceive();
  const restoredValues = valuesFromUnresolvedAttempt(unresolvedAttempt);
  const values = restoredValues || suppliedValues;
  const lines = Array.isArray(values.lines) && values.lines.length > 0
    ? values.lines
    : [createEmptyLine()];
  const locked = Boolean(unresolvedAttempt || receiveSubmissionInFlight);
  const controlsDisabled = locked ? "disabled" : "";
  const modeReady = secureMode.status === "ready";
  const secureModeEnabled = secureMode.enabled === true;
  const saveDisabled = receiveSubmissionInFlight || !modeReady ? "disabled" : "";
  const supplierOptions = renderSupplierOptions(values.supplier);
  const defaultPurchaseDate = values.purchaseDate || getCurrentDateTimeValue();
  const defaultReceivedBy = values.receivedBy || state.user?.fullName || state.user?.username || "";

  renderPage(`
    <section id="receiveStockPage">
      <div class="page-title">
        <h2>Receive Stock</h2>
        <p>Record a supplier invoice with one or more product lines.</p>
      </div>

      ${error ? `<div class="message error">${escapeHtml(error)}</div>` : ""}
      ${renderSecureModeNotice()}
      ${reconciliationRequired.length ? `<div class="message error"><strong>Reconciliation required before receiving</strong><br>${reconciliationRequired.map(({ product }) => escapeHtml(product?.name || "Recorded-stock product")).join(", ")} has recorded legacy stock while Opening Stock is unverified. This purchase has <strong>not</strong> been saved. An active Admin must use <strong>Opening Stock → Reconciliation required</strong> and select <strong>Reconcile product</strong>. <button type="button" onclick="navigate('openingStock')">Open Opening Stock</button></div>` : ""}

      <div class="form-column panel purchase-form">
        <div class="form-row">
          <label for="stockSupplier">Supplier</label>
          <select id="stockSupplier" ${controlsDisabled}>
            <option value="">Choose supplier</option>
            ${supplierOptions}
          </select>
        </div>

        <div class="form-row">
          <label for="invoiceNumber">Invoice Number</label>
          <input id="invoiceNumber" value="${escapeHtml(values.invoiceNumber || "")}" ${controlsDisabled}>
        </div>

        <div class="form-row">
          <label for="purchaseDate">Purchase Date</label>
          <input id="purchaseDate" type="datetime-local" value="${escapeHtml(defaultPurchaseDate)}" ${controlsDisabled}>
        </div>

        <h3>Product Lines</h3>
        <div id="purchaseLines" class="purchase-lines">
          ${lines.map((line, index) => renderPurchaseLine(index, line, { locked, secureModeEnabled })).join("")}
        </div>

        <div id="purchaseSummary" class="sync-panel"></div>

        <div class="form-row">
          <label for="paymentStatus">Payment Type</label>
          <select id="paymentStatus" onchange="toggleReceiptDueDate()" ${controlsDisabled}>
            <option value="Credit" ${values.paymentStatus === "Credit" ? "selected" : ""}>Credit</option>
            <option value="Part Payment" ${values.paymentStatus === "Part Payment" ? "selected" : ""}>Part Payment</option>
            <option value="Paid in Full" ${values.paymentStatus === "Paid in Full" ? "selected" : ""}>Paid in Full</option>
          </select>
        </div>

        <div class="form-row" id="dueDateRow">
          <label for="dueDate">Due Date</label>
          <input id="dueDate" type="date" value="${escapeHtml(values.dueDate || "")}" ${controlsDisabled}>
          <small class="field-hint">Required for Credit and Part Payment purchases.</small>
        </div>

        <div class="form-row">
          <label for="receivedBy">Received By</label>
          <input id="receivedBy" value="${escapeHtml(defaultReceivedBy)}" ${controlsDisabled}>
          <small class="field-hint">The authenticated user is recorded as the secure receiving actor.</small>
        </div>

        <div class="form-row">
          <label for="purchaseNotes">Notes</label>
          <textarea id="purchaseNotes" rows="3" ${controlsDisabled}>${escapeHtml(values.notes || "")}</textarea>
        </div>

        ${secureModeEnabled ? `<small class="field-hint">Selling prices are managed separately and are not changed while receiving secure stock.</small>` : ""}

        <div class="purchase-actions">
          <button type="button" onclick="addPurchaseLine()" ${controlsDisabled}>Add Product Line</button>
          <button id="receiveStockButton" onclick="receiveStock()" ${saveDisabled}>${unresolvedAttempt ? "Retry secure purchase" : "Save Purchase"}</button>
        </div>
      </div>
    </section>
  `);

  updatePurchaseLineControls();
  toggleReceiptDueDate();
  updatePurchaseSummary();
  startSecureModeCheck();
}

function renderSecureModeNotice() {
  if (secureMode.status === "loading") {
    return `<div class="message">Checking secure inventory mode. You can complete the form while this check finishes.</div>`;
  }
  if (secureMode.status === "unavailable") {
    return `<div class="message error">Secure inventory mode could not be confirmed. Reconnect before saving; no legacy fallback will be chosen while mode is unknown. <button type="button" onclick="retrySecureModeCheck()">Retry mode check</button></div>`;
  }
  return "";
}

function startSecureModeCheck() {
  if (secureMode.status !== "loading" || secureModePromise) return;

  secureModePromise = isSecureSalesEnabled()
    .then((enabled) => {
      secureMode = { status: "ready", enabled };
      refreshReceivePageAfterModeCheck();
    })
    .catch(() => {
      secureMode = { status: "unavailable", enabled: null };
      refreshReceivePageAfterModeCheck();
    })
    .finally(() => {
      secureModePromise = null;
    });
}

function refreshReceivePageAfterModeCheck() {
  if (!document.getElementById("receiveStockPage")) return;
  renderReceiveStock("", collectPurchaseValuesAndLines());
}

function retrySecureModeCheck() {
  if (!document.getElementById("receiveStockPage")) return;
  const values = collectPurchaseValuesAndLines();
  secureMode = { status: "loading", enabled: null };
  secureModePromise = null;
  renderReceiveStock("", values);
}

function openingDeliveryPurchaseId(values, lines) {
  const fingerprint = JSON.stringify({
    supplier: values.supplier,
    invoiceNumber: values.invoiceNumber,
    purchaseDate: values.purchaseDate,
    paymentStatus: values.paymentStatus,
    dueDate: values.dueDate,
    receivedBy: values.receivedBy,
    notes: values.notes,
    lines: lines.map((line) => ({
      productId: line.productId,
      bulkQuantityReceived: line.bulkQuantityReceived,
      looseBaseQuantityReceived: line.looseBaseQuantityReceived,
      totalPurchaseCost: line.totalPurchaseCost,
      additionalExpenses: line.additionalExpenses,
      expiryDate: line.expiryDate
    }))
  });
  if (!openingDeliveryAttempt || openingDeliveryAttempt.fingerprint !== fingerprint) {
    openingDeliveryAttempt = { fingerprint, purchaseId: createPurchaseId() };
  }
  return openingDeliveryAttempt.purchaseId;
}

function renderSupplierOptions(selectedSupplier = "") {
  if (state.suppliers.length === 0) return `<option value="">No suppliers available</option>`;
  return state.suppliers.map((supplier) => `
    <option value="${escapeHtml(supplier.name)}" ${supplier.name === selectedSupplier ? "selected" : ""}>
      ${escapeHtml(supplier.name)}
    </option>
  `).join("");
}

function renderPurchaseLine(index, line = {}, { locked, secureModeEnabled }) {
  const disabled = locked ? "disabled" : "";
  const product = getProductById(line.productId);
  const bulkUnit = product?.bulkUnit || "bulk unit";
  const baseUnit = product?.baseUnit || "base unit";
  const sellingPrice = secureModeEnabled ? "" : renderLegacySellingPriceFields(index, line, product, disabled);

  return `
    <div class="purchase-line card" data-line-index="${index}">
      <div class="purchase-line-header">
        <strong>Line ${index + 1}</strong>
        <button type="button" onclick="removePurchaseLine(${index})" ${disabled}>Remove</button>
      </div>

      <div class="form-row">
        <label for="lineProduct_${index}">Product</label>
        <select id="lineProduct_${index}" class="line-product" onchange="handlePurchaseLineProductChange(${index})" ${disabled}>
          ${renderProductOptions(line.productId)}
        </select>
      </div>

      <div class="form-row">
        <label for="lineBatch_${index}">Batch Number</label>
        <input id="lineBatch_${index}" class="line-batch" type="text" value="${escapeHtml(line.batchId || "")}" readonly>
      </div>

      <div class="form-row">
        <label for="lineBulkQuantity_${index}">Bulk quantity received (${escapeHtml(bulkUnit)})</label>
        <input id="lineBulkQuantity_${index}" class="number-field line-bulk-quantity" type="number" min="0" step="1" value="${escapeHtml(line.bulkQuantityReceived ?? "")}" oninput="updatePurchaseSummary()" ${disabled}>
        <small class="field-hint">Blank means zero.</small>
      </div>

      <div class="form-row">
        <label for="lineLooseBaseQuantity_${index}">Loose base units received (${escapeHtml(baseUnit)})</label>
        <input id="lineLooseBaseQuantity_${index}" class="number-field line-loose-base-quantity" type="number" min="0" step="1" value="${escapeHtml(line.looseBaseQuantityReceived ?? "")}" oninput="updatePurchaseSummary()" ${disabled}>
        <small class="field-hint">Blank means zero.</small>
      </div>

      <div class="form-row">
        <label for="lineTotalPurchaseCost_${index}">Total purchase cost</label>
        <input id="lineTotalPurchaseCost_${index}" class="number-field line-total-purchase-cost" type="number" min="0" step="0.01" value="${escapeHtml(line.totalPurchaseCost ?? line.totalBulkCost ?? "")}" oninput="updatePurchaseSummary()" ${disabled}>
        <small class="field-hint">Total for this entire line, including bulk and loose units; not a per-pack price.</small>
      </div>

      <div class="form-row">
        <label for="lineAdditionalExpenses_${index}">Additional Expenses</label>
        <input id="lineAdditionalExpenses_${index}" class="number-field line-additional-expenses" type="number" min="0" step="0.01" value="${escapeHtml(line.additionalExpenses || "")}" oninput="updatePurchaseSummary()" ${disabled}>
      </div>

      ${sellingPrice}

      <div class="form-row">
        <label for="lineExpiry_${index}">Expiry Date</label>
        <input id="lineExpiry_${index}" class="line-expiry" type="date" value="${escapeHtml(line.expiryDate || "")}" ${disabled}>
      </div>

      <div class="sync-panel line-preview"></div>
    </div>
  `;
}

function renderLegacySellingPriceFields(index, line, product, disabled) {
  const basePrice = storedPositivePrice(product?.sellingPrice);
  const bulkEnabled = isLegacyBulkPricingEnabled(product);
  const bulkPrice = bulkEnabled ? storedPositivePrice(product?.bulkSellingPrice) : null;
  const baseUnit = escapeHtml(product?.baseUnit || "base unit");
  const bulkUnit = escapeHtml(product?.bulkUnit || "bulk unit");
  const priceField = ({ id, className, label, existingPrice, value }) => existingPrice
    ? `
      <div class="form-row">
        <label for="${id}">${label}</label>
        <input id="${id}" class="number-field" type="number" value="${existingPrice.toFixed(2)}" readonly aria-readonly="true">
        <small class="field-hint">Existing price (read-only).</small>
      </div>
    `
    : `
      <div class="form-row">
        <label for="${id}">${label}</label>
        <input id="${id}" class="number-field ${className}" type="number" inputmode="decimal" min="0.01" step="0.01" value="${escapeHtml(value || "")}" ${disabled}>
        <small class="field-hint">Set this missing price once. Enter a positive GH₵ amount with at most two decimal places.</small>
      </div>
    `;

  return `
    ${priceField({
      id: `lineUnitSellingPrice_${index}`,
      className: "line-unit-selling-price",
      label: `Selling price per ${baseUnit} (GH₵)`,
      existingPrice: basePrice,
      value: line.unitSellingPrice
    })}
    ${bulkEnabled ? priceField({
      id: `lineBulkSellingPrice_${index}`,
      className: "line-bulk-selling-price",
      label: `Selling price per ${bulkUnit} (GH₵)`,
      existingPrice: bulkPrice,
      value: line.bulkSellingPrice
    }) : ""}
    <small class="field-hint">Later selling-price changes belong in Price Changes.</small>
  `;
}

function renderProductOptions(selectedProductId = "") {
  return sortProductsForPresentation(state.products)
    .map((product) => `<option value="${product.id}" ${product.id === selectedProductId ? "selected" : ""}>${escapeHtml(product.name)}</option>`)
    .join("");
}

function getLinePurchaseCost(line) {
  const values = /** @type {any} */ (line);
  return values?.totalPurchaseCost ?? values?.totalBulkCost;
}

function addPurchaseLine() {
  if (getUnresolvedSecureReceive()) return;
  const values = collectPurchaseValuesAndLines();
  renderReceiveStock("", { ...values, lines: [...values.lines, createEmptyLine()] });
}

function removePurchaseLine(indexToRemove) {
  if (getUnresolvedSecureReceive()) return;
  const values = collectPurchaseValuesAndLines();
  const lines = values.lines.filter((_, index) => index !== indexToRemove);
  renderReceiveStock("", { ...values, lines: lines.length ? lines : [createEmptyLine()] });
}

function handlePurchaseLineProductChange(index) {
  const values = collectPurchaseValuesAndLines();
  if (!values.lines[index]) return;
  // A price draft belongs to the previously selected product. Re-render only
  // for this selection change so text entry itself remains uninterrupted.
  values.lines[index].unitSellingPrice = "";
  values.lines[index].bulkSellingPrice = "";
  renderReceiveStock("", values);
}

function updatePurchaseLineControls() {
  const lines = document.querySelectorAll(".purchase-line");
  lines.forEach((line) => {
    const button = /** @type {HTMLButtonElement | null} */ (line.querySelector(".purchase-line-header button"));
    if (button) button.disabled = button.disabled || lines.length <= 1;
  });
}

function updatePurchaseSummary() {
  const summary = document.getElementById("purchaseSummary");
  const lines = collectPurchaseLines();
  let totalAmount = 0;
  let totalBaseUnits = 0;

  lines.forEach((line, index) => {
    const product = getProductById(line.productId);
    let received;
    try {
      received = calculateLegacyReceivedQuantity({ ...line, unitsPerBulk: getUnitsPerBulk(product) });
    } catch {
      received = { bulkQuantityReceived: Number(line.bulkQuantityReceived || 0), looseBaseQuantityReceived: Number(line.looseBaseQuantityReceived || 0), unitsPerBulk: getUnitsPerBulk(product), quantityReceived: 0 };
    }
    const totalLandedCost = Number(getLinePurchaseCost(line) ?? 0) + Number(line.additionalExpenses || 0);
    const preview = document.querySelector(`[data-line-index="${index}"] .line-preview`);
    totalAmount += totalLandedCost;
    totalBaseUnits += received.quantityReceived;

    if (preview) {
      preview.innerHTML = product ? `
        <strong>${escapeHtml(product.name)}</strong><br>
        Batch: ${escapeHtml(line.batchId || "pending")}<br>
        ${received.bulkQuantityReceived} ${escapeHtml(product.bulkUnit || "bulk unit")}(s) × ${received.unitsPerBulk} ${escapeHtml(product.baseUnit || "base unit")}(s) + ${received.looseBaseQuantityReceived} loose ${escapeHtml(product.baseUnit || "base unit")}(s) = ${received.quantityReceived} ${escapeHtml(product.baseUnit || "base unit")}(s)<br>
        Total landed cost: ${formatCurrency(totalLandedCost)}<br>
        Unit cost: ${formatCurrency(received.quantityReceived ? totalLandedCost / received.quantityReceived : 0)} = landed cost ÷ total base quantity
        ${secureMode.enabled === false ? renderLegacyPricePreview(product, line) : ""}
      ` : "Choose a product to preview this line.";
    }
  });

  if (summary) {
    summary.innerHTML = `
      <strong>Purchase Summary</strong><br>
      Product lines: ${lines.length}<br>
      Total unit quantity received: ${totalBaseUnits}<br>
      Total landed cost: ${formatCurrency(totalAmount)}
    `;
  }
}

function renderLegacyPricePreview(product, line) {
  const base = line.unitSellingPrice || product?.sellingPrice;
  const bulk = line.bulkSellingPrice || product?.bulkSellingPrice;
  return `${base ? `<br>Base selling price: ${formatCurrency(base)}` : ""}` +
    `${isLegacyBulkPricingEnabled(product) && bulk ? `<br>Bulk selling price: ${formatCurrency(bulk)}` : ""}`;
}

function setReceiveStockProcessing(isProcessing) {
  receiveSubmissionInFlight = isProcessing;
  const button = document.getElementById("receiveStockButton");
  if (!button) return;
  button.disabled = isProcessing;
  button.innerHTML = isProcessing
    ? `<span class="button-spinner" aria-hidden="true"></span>Saving purchase...`
    : "Save Purchase";
}

function renderStockSaved(receipts, totalAmount, purchaseId) {
  renderPage(`
    <div class="page-title">
      <h2>Purchase Saved</h2>
      <p>Firebase confirmed ${receipts.length} product line(s).</p>
    </div>
    <div class="message success">
      Purchase saved successfully. Total amount: ${formatCurrency(totalAmount)}.
      ${purchaseId ? `<br>Purchase ID: ${escapeHtml(purchaseId)}` : ""}
    </div>
    <div class="inventory-list">
      ${receipts.map((receipt) => renderSavedReceipt(receipt)).join("")}
    </div>
    <div class="form-column panel">
      <button onclick="renderReceiveStock()">Receive Another Purchase</button>
      <button onclick="navigate('inventory')">View Inventory</button>
      <button onclick="navigate('reports')">View Reports</button>
      <button onclick="navigate('dashboard')">Dashboard</button>
    </div>
  `);
}

function renderSavedReceipt(receipt) {
  return `
    <div class="inventory-row">
      <div><strong>Product:</strong> ${escapeHtml(receipt.product || receipt.productNameSnapshot)}</div>
      <div><strong>Supplier:</strong> ${escapeHtml(receipt.supplier || "N/A")}</div>
      <div><strong>Invoice:</strong> ${escapeHtml(receipt.invoiceNumber || "N/A")}</div>
      <div><strong>Batch Number:</strong> ${escapeHtml(receipt.batchId || "N/A")}</div>
      <div><strong>Date Received:</strong> ${formatReceiptTime(receipt.purchaseDate || receipt.receivedAt)}</div>
      <div><strong>Payment:</strong> ${escapeHtml(receipt.paymentStatus || "N/A")}</div>
      <div><strong>Due Date:</strong> ${escapeHtml(receipt.dueDate || "N/A")}</div>
      <div><strong>Received:</strong> ${Number(receipt.bulkQuantityReceived || 0)} ${escapeHtml(receipt.bulkUnit || "bulk unit")}(s) + ${Number(receipt.looseBaseQuantityReceived || 0)} ${escapeHtml(receipt.baseUnit || "base unit")}(s) = ${receipt.baseQuantity ?? receipt.quantityReceived} ${escapeHtml(receipt.baseUnit || "base unit")}(s)</div>
      <div><strong>Total purchase cost:</strong> ${formatCurrency(receipt.totalPurchaseCost ?? receipt.totalBulkCost)}</div>
      <div><strong>Additional Expenses:</strong> ${formatCurrency(receipt.additionalExpenses)}</div>
      <div><strong>Total Landed Cost:</strong> ${formatCurrency(receipt.totalLandedCost)}</div>
      <div><strong>Unit Cost:</strong> ${formatCurrency(receipt.unitCost)}</div>
      <div><strong>Expiry Date:</strong> ${escapeHtml(receipt.expiryDate || "N/A")}</div>
    </div>
  `;
}

async function receiveStock() {
  ensureStockState();
  if (receiveSubmissionInFlight) return;

  if (secureMode.status !== "ready") {
    renderReceiveStock("Secure inventory mode must be confirmed before saving. Reconnect and retry the mode check.", collectPurchaseValuesAndLines());
    return;
  }

  const values = collectPurchaseValues();
  const lines = collectPurchaseLines();
  const formError = validatePurchase(values, lines, { requireSellingPrice: secureMode.enabled === false });
  if (formError) {
    renderReceiveStock(formError, { ...values, lines });
    return;
  }

  try {
    setReceiveStockProcessing(true);
    if (secureMode.enabled) {
      const confirmed = await submitSecureReceive(buildSecurePurchase(values, lines));
      const receipts = confirmed.lines.map((line) => ({
        ...line,
        supplier: confirmed.supplier,
        invoiceNumber: confirmed.invoiceNumber,
        purchaseDate: confirmed.purchaseDate,
        paymentStatus: confirmed.paymentStatus,
        dueDate: confirmed.dueDate,
        notes: confirmed.notes
      }));
      renderStockSaved(receipts, confirmed.totalLandedCost, confirmed.purchaseId);
      return;
    }

    await saveLegacyPurchase(values, lines);
  } catch (error) {
    logAppError("Purchase save failed", error);
    renderReceiveStock(toUserMessage(error, "Unable to save purchase. Check your connection and retry."), { ...values, lines });
  } finally {
    setReceiveStockProcessing(false);
  }
}

async function saveLegacyPurchase(values, lines) {
  if (lines.some((line) => Number(getProductById(line.productId)?.inventorySchemaVersion) === 2)) {
    throw createAppError("Authoritative v2 stock must be received through the secure receiving workflow.", {
      code: "inventory/authoritative-v2-legacy-receive-blocked",
      source: ERROR_FLAGS.SOURCE_VALIDATION
    });
  }
  const openingSetups = lines.map((line) => ({ line, setup: (state.openingStockProducts || []).find((entry) => entry.productId === line.productId) || null }));
  const blocked = openingSetups.find(({ setup }) => setup && setup.status !== "verified");
  if (blocked) {
    throw createAppError("Confirm opening stock first. Open that product in Opening Stock before recording a delivery.", {
      code: "opening-stock/confirm-first", source: ERROR_FLAGS.SOURCE_VALIDATION
    });
  }
  const verified = openingSetups.filter(({ setup }) => setup?.status === "verified");
  if (verified.length && verified.length !== lines.length) {
    throw createAppError("Record verified Opening Stock deliveries separately so their approval can be tracked before stock changes.", {
      code: "opening-stock/separate-delivery", source: ERROR_FLAGS.SOURCE_VALIDATION
    });
  }
  const purchaseId = verified.length ? openingDeliveryPurchaseId(values, lines) : createPurchaseId();
  const receipts = lines.map((line) => buildLegacyReceipt(values, line, purchaseId));
  const totalAmount = receipts.reduce((sum, receipt) => sum + Number(receipt.totalLandedCost || 0), 0);
  if (verified.length) {
    const pending = await Promise.all(receipts.map((receipt, index) => submitVerifiedOpeningStockReceipt({
      idempotencyKey: `opening-receipt-${purchaseId}-${index}`,
      productId: receipt.productId,
      bulkQuantity: Number(receipt.bulkQuantityReceived || 0),
      looseBaseQuantity: Number(receipt.looseBaseQuantityReceived || 0),
      supplier: receipt.supplier, invoiceNumber: receipt.invoiceNumber, purchaseDate: receipt.purchaseDate,
      paymentStatus: receipt.paymentStatus, dueDate: receipt.dueDate || "", notes: receipt.notes || "", receivedBy: receipt.receivedBy,
      totalPurchaseCostPesewas: Math.round(Number(receipt.totalPurchaseCost || 0) * 100),
      additionalExpensesPesewas: Math.round(Number(receipt.additionalExpenses || 0) * 100), expiryDate: receipt.expiryDate || ""
    })));
    openingDeliveryAttempt = null;
    renderPendingOpeningReceipts(receipts, totalAmount, pending.map((entry) => entry.receipt));
    return;
  }
  const cloudResult = await withTimeout(
    receivePurchaseInCloudTransaction({
      lines: receipts.map((receipt, index) => ({
        productId: receipt.productId,
        quantityReceived: receipt.quantityReceived,
        receipt,
        priceInitialization: {
          baseSellingPrice: lines[index].unitSellingPrice,
          bulkSellingPrice: lines[index].bulkSellingPrice
        }
      }))
    }),
    CLOUD_SAVE_TIMEOUT_MS,
    "We could not confirm whether this purchase was saved. The form is retained. Do not submit it again automatically; check stock receipts or reconnect before deciding how to proceed."
  );

  applyLegacyPurchaseLocally({ receipts, cloudLines: cloudResult?.lines || [] });
  renderStockSaved(receipts, totalAmount, purchaseId);
}

function renderPendingOpeningReceipts(receipts, totalAmount, pending) {
  renderPage(`
    <div class="page-title"><h2>Delivery awaiting approval</h2><p>The delivery was recorded, but verified stock has not changed.</p></div>
    <div class="message success">${receipts.length} delivery line(s) are pending Manager or Admin approval. Current sellable stock is unchanged. Total amount: ${formatCurrency(totalAmount)}.</div>
    <div class="inventory-list">${pending.map((entry) => `<div class="inventory-row"><strong>${escapeHtml(entry.productName)}</strong><br>${Number(entry.bulkQuantityReceived || 0)} ${escapeHtml(entry.bulkUnit || "bulk")}(s) + ${Number(entry.looseBaseQuantityReceived || 0)} ${escapeHtml(entry.baseUnit)} = ${Number(entry.quantityReceived)} ${escapeHtml(entry.baseUnit)}<br>Approval reference: ${escapeHtml(entry.id)}</div>`).join("")}</div>
    <button onclick="navigate('openingStock')">Review Opening Stock</button>
    <button onclick="renderReceiveStock()">Receive Another Purchase</button>
  `);
}

function validatePurchase(values, lines, { requireSellingPrice }) {
  if (!values.supplier) return "Enter the supplier.";
  if (!values.invoiceNumber) return "Enter the invoice number.";
  if (!values.purchaseDate) return "Enter the purchase date.";
  if (!values.receivedBy) return "Enter who received the stock.";
  if (isCreditLikePayment(values.paymentStatus) && !values.dueDate) return "Enter a due date for Credit or Part Payment purchases.";
  if (!lines.length) return "Add at least one product line.";

  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1;
    if (!getProductById(line.productId)) return `Choose a product for line ${lineNumber}.`;
    try { calculateLegacyReceivedQuantity({ ...line, unitsPerBulk: getUnitsPerBulk(getProductById(line.productId)) }); } catch (error) { return `${error.message} Line ${lineNumber}.`; }
    if (parsePesewas(getLinePurchaseCost(line)) === null) return `Enter a valid total purchase cost for line ${lineNumber}.`;
    if (parsePesewas(line.additionalExpenses, { blankAsZero: true }) === null) return `Enter valid additional expenses for line ${lineNumber}.`;
    if (line.expiryDate && isBatchExpired(line.expiryDate)) return `Expiry date on line ${lineNumber} cannot be in the past.`;
  }

  if (requireSellingPrice) {
    const linesByProduct = new Map();
    lines.forEach((line) => {
      const grouped = linesByProduct.get(line.productId) || [];
      grouped.push(line);
      linesByProduct.set(line.productId, grouped);
    });
    for (const [productId, productLines] of linesByProduct) {
      try {
        resolveLegacyPriceInitialization(getProductById(productId), productLines.map((line) => ({
          baseSellingPrice: line.unitSellingPrice,
          bulkSellingPrice: line.bulkSellingPrice
        })));
      } catch (error) {
        return `${error.message} ${getProductById(productId)?.name || "Selected product"}.`;
      }
    }
  }

  return "";
}

function buildSecurePurchase(values, lines) {
  return {
    supplier: values.supplier,
    invoiceNumber: values.invoiceNumber,
    purchaseDate: values.purchaseDate,
    paymentStatus: values.paymentStatus,
    dueDate: values.dueDate,
    notes: values.notes,
    receivedByNote: values.receivedBy,
    lines: lines.map((line) => ({
      productId: line.productId,
      bulkQuantityReceived: Number(line.bulkQuantityReceived || 0),
      looseBaseQuantityReceived: Number(line.looseBaseQuantityReceived || 0),
      totalPurchaseCostPesewas: parsePesewas(getLinePurchaseCost(line)),
      additionalExpensesPesewas: parsePesewas(line.additionalExpenses, { blankAsZero: true }),
      expiryBusinessDate: line.expiryDate
    }))
  };
}

function buildLegacyReceipt(values, line, purchaseId) {
  const product = getProductById(line.productId);
  const quantities = calculateLegacyReceivedQuantity({ ...line, unitsPerBulk: getUnitsPerBulk(product) });
  const { bulkQuantityReceived, looseBaseQuantityReceived, quantityReceived } = quantities;
  const totalPurchaseCost = Number(getLinePurchaseCost(line));
  const additionalExpenses = Number(line.additionalExpenses || 0);
  const totalLandedCost = totalPurchaseCost + additionalExpenses;
  const batchId = line.batchId || createStockBatchId();

  return {
    id: batchId,
    purchaseId,
    batchId,
    productId: product.id,
    product: product.name,
    category: product.category || "",
    supplier: values.supplier,
    invoiceNumber: values.invoiceNumber,
    invoiceDetails: values.invoiceNumber,
    purchaseDate: values.purchaseDate,
    paymentStatus: values.paymentStatus,
    dueDate: values.dueDate,
    notes: values.notes,
    receivedBy: values.receivedBy,
    receivedAt: values.purchaseDate,
    bulkQuantityReceived,
    looseBaseQuantityReceived,
    baseUnitsReceived: quantityReceived,
    quantityReceived,
    unitsPerBulk: quantities.unitsPerBulk,
    receivedQuantityBreakdown: { bulkQuantityReceived, looseBaseQuantityReceived, unitsPerBulk: quantities.unitsPerBulk, totalBaseQuantity: quantityReceived },
    totalPurchaseCost,
    // Legacy reports still read this field; it is the line total, not a per-bulk price.
    totalBulkCost: totalPurchaseCost,
    additionalExpenses,
    totalLandedCost,
    unitCost: totalLandedCost / quantityReceived,
    unitSellingPrice: Number(line.unitSellingPrice),
    baseUnit: product.baseUnit || "base unit",
    bulkUnit: product.bulkUnit || "bulk unit",
    expiryDate: line.expiryDate
  };
}

function applyLegacyPurchaseLocally({ receipts, cloudLines = [] }) {
  receipts.forEach((receipt, index) => {
    const product = getProductById(receipt.productId);
    const cloudLine = cloudLines[index];
    const receiptId = cloudLine?.receiptId || receipt.id;
    const savedReceipt = {
      ...receipt,
      ...(cloudLine?.sellingPrice ? { unitSellingPrice: cloudLine.sellingPrice } : {})
    };

    state.stock.push({ ...savedReceipt, id: receipt.batchId, quantity: receipt.quantityReceived });
    state.stockReceipts.push({ ...savedReceipt, id: receiptId });

    if (!product) return;
    product.quantity = Number(product.quantity || 0) + receipt.quantityReceived;
    if (cloudLine?.sellingPrice) product.sellingPrice = cloudLine.sellingPrice;
    if (cloudLine?.bulkPricingEnabled && cloudLine.bulkSellingPrice) product.bulkSellingPrice = cloudLine.bulkSellingPrice;
  });

  saveState();
}

function collectPurchaseValuesAndLines() {
  return { ...collectPurchaseValues(), lines: collectPurchaseLines() };
}

function collectPurchaseValues() {
  return {
    supplier: document.getElementById("stockSupplier")?.value.trim() || "",
    invoiceNumber: document.getElementById("invoiceNumber")?.value.trim() || "",
    purchaseDate: document.getElementById("purchaseDate")?.value || "",
    paymentStatus: document.getElementById("paymentStatus")?.value || "Credit",
    dueDate: document.getElementById("dueDate")?.value || "",
    receivedBy: document.getElementById("receivedBy")?.value.trim() || "",
    notes: document.getElementById("purchaseNotes")?.value.trim() || ""
  };
}

function collectPurchaseLines() {
  return Array.from(document.querySelectorAll(".purchase-line")).map((line) => ({
    productId: line.querySelector(".line-product")?.value || "",
    batchId: line.querySelector(".line-batch")?.value || "",
    bulkQuantityReceived: line.querySelector(".line-bulk-quantity")?.value || "",
    looseBaseQuantityReceived: line.querySelector(".line-loose-base-quantity")?.value || "",
    totalPurchaseCost: line.querySelector(".line-total-purchase-cost")?.value || "",
    additionalExpenses: line.querySelector(".line-additional-expenses")?.value || "",
    expiryDate: line.querySelector(".line-expiry")?.value || "",
    unitSellingPrice: line.querySelector(".line-unit-selling-price")?.value || "",
    bulkSellingPrice: /** @type {HTMLInputElement | null} */ (line.querySelector(".line-bulk-selling-price"))?.value || ""
  }));
}

function valuesFromUnresolvedAttempt(attempt) {
  const purchase = purchaseFromSecureReceiveAttempt(attempt);
  if (!purchase) return null;

  return {
    supplier: purchase.supplier,
    invoiceNumber: purchase.invoiceNumber,
    purchaseDate: purchase.purchaseDate,
    paymentStatus: purchase.paymentStatus,
    dueDate: purchase.dueDate,
    notes: purchase.notes,
    receivedBy: purchase.receivedByNote,
    lines: purchase.lines.map((line) => ({
      productId: line.productId,
      batchId: createStockBatchId(),
      bulkQuantityReceived: line.bulkQuantityReceived ?? (line.unit === "bulk" ? line.quantity : 0),
      looseBaseQuantityReceived: line.looseBaseQuantityReceived ?? (line.unit === "base" ? line.quantity : 0),
      totalPurchaseCost: formatPesewas(line.totalPurchaseCostPesewas ?? line.totalBulkCostPesewas),
      additionalExpenses: formatPesewas(line.additionalExpensesPesewas),
      expiryDate: line.expiryBusinessDate,
      unitSellingPrice: "",
      bulkSellingPrice: ""
    }))
  };
}

function createEmptyLine() {
  return {
    productId: sortProductsForPresentation(state.products)[0]?.id || "",
    batchId: createStockBatchId(),
    bulkQuantityReceived: "",
    looseBaseQuantityReceived: "",
    totalPurchaseCost: "",
    additionalExpenses: "",
    unitSellingPrice: "",
    bulkSellingPrice: "",
    expiryDate: ""
  };
}

function toggleReceiptDueDate() {
  const dueDateRow = document.getElementById("dueDateRow");
  if (dueDateRow) dueDateRow.style.display = isCreditLikePayment(document.getElementById("paymentStatus")?.value) ? "block" : "none";
}

function getProductById(productId) {
  return state.products.find((product) => product.id === productId);
}

function isCreditLikePayment(status = "") {
  return ["credit", "part payment"].includes(String(status).toLowerCase());
}

function getUnitsPerBulk(product) {
  const value = Number(product?.unitsPerBulk);
  return Number.isFinite(value) && value > 0 ? value : 1;
}

function storedPositivePrice(value) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function createPurchaseId() {
  return `purchase_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
}

function getCurrentDateTimeValue() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function formatPesewas(value) {
  return (Number(value || 0) / 100).toFixed(2);
}

function withTimeout(promise, timeoutMs, message) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(createAppError(message, {
      code: "firestore/save-timeout",
      source: ERROR_FLAGS.SOURCE_FIRESTORE,
      retryable: true
    })), timeoutMs);
  });
  return Promise.race([promise.finally(() => clearTimeout(timeoutId)), timeout]);
}

function formatCurrency(value) {
  return new Intl.NumberFormat(undefined, { style: "currency", currency: "GHS" }).format(Number(value || 0));
}

function formatReceiptTime(value) {
  const parsed = new Date(value);
  return value && !Number.isNaN(parsed.getTime()) ? parsed.toLocaleString() : (value || "N/A");
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

window.renderReceiveStock = renderReceiveStock;
window.receiveStock = receiveStock;
window.addPurchaseLine = addPurchaseLine;
window.removePurchaseLine = removePurchaseLine;
window.handlePurchaseLineProductChange = handlePurchaseLineProductChange;
window.updatePurchaseSummary = updatePurchaseSummary;
window.toggleReceiptDueDate = toggleReceiptDueDate;
window["retrySecureModeCheck"] = retrySecureModeCheck;
window.getCurrentDateTimeValue = getCurrentDateTimeValue;
