import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase.js";
import { toUserMessage } from "../utils/errorUtils.js";
import { sortProductsForPresentation } from "../utils/presentationSort.js";
import { hasPermission } from "../services/authService.js";
import { approveVerifiedOpeningStockReceipt } from "../services/openingStockReceivingService.js";

const app = /** @type {any} */ (window).app;
const { renderPage, state } = app;
let selectedProductId = "";
let message = "";
let reconciliationProductId = "";
let reconciliationPreview = null;
let reconciliationAttemptKey = "";
const reviewDrafts = new Map();
const reviewErrors = new Map();
let reviewFocusId = "";

const setupFor = (productId) => (state.openingStockProducts || []).find((entry) => entry.productId === productId) || null;
const eligible = () => sortProductsForPresentation(state.products.filter((product) => Number(product.inventorySchemaVersion) !== 2 && product.active !== false && product.isActive !== false && Number(product.quantity || 0) === 0 && Number(product.sellableQuantity || 0) === 0));
const pesewas = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 && Math.round(amount * 100) === amount * 100 ? Math.round(amount * 100) : null;
};
const inputValue = (id) => /** @type {HTMLInputElement|HTMLTextAreaElement|null} */ (document.getElementById(id))?.value || "";
const checked = (id) => /** @type {HTMLInputElement|null} */ (document.getElementById(id))?.checked === true;
const optionValue = (id) => /** @type {HTMLSelectElement|null} */ (document.getElementById(id))?.value || "";

function renderOpeningStock(error = "") {
  const products = eligible();
  if (!selectedProductId || !products.some((product) => product.id === selectedProductId)) selectedProductId = products[0]?.id || "";
  const product = products.find((entry) => entry.id === selectedProductId);
  const setup = product ? setupFor(product.id) : null;
  const status = setup?.status || "not enabled";
  const needsReview = (state.provisionalOpeningStockProducts || []).filter((entry) => entry.status === "needs_review");
  const pendingDeliveries = (state.openingStockReceiptRequests || []).filter((entry) => entry.status === "pending");
  const reconciliation = (state.openingStockProducts || []).map((entry) => ({ entry, product: state.products.find((candidate) => candidate.id === entry.productId) })).filter(({ entry, product }) => entry.status === "unverified" && Number(product?.quantity || 0) > 0);
  renderPage(`
    <div class="page-title"><h2>◉ Opening Stock</h2><p>Admin-only: enable unverified selling, then count physical stock before normal checkout begins.</p></div>
    ${error ? `<div class="message error">${escapeHtml(error)}</div>` : ""}${message ? `<div class="message success">${escapeHtml(message)}</div>` : ""}
    ${hasPermission("manage_settings") ? `<section class="panel"><h3>Needs review</h3>${needsReview.length ? needsReview.map((entry) => renderProvisionalReview(entry)).join("") : "<p class=\"field-hint\">No provisional product details are awaiting review.</p>"}</section>` : ""}
    ${reconciliation.length ? `<section class="panel"><h3>Reconciliation required</h3>${reconciliation.map(({ entry, product }) => `<div class="message error"><strong>${escapeHtml(product?.name || entry.productId)}</strong> has recorded legacy stock (${Number(product?.quantity || 0)}) while its Opening Stock count is unverified. No POS sale, receiving action, or ordinary count was committed for this product. ${state.user?.role === "admin" ? `An active Admin must use <strong>Opening Stock → Reconciliation required</strong>. <button type="button" onclick="openOpeningReconciliation('${escapeHtml(entry.productId)}')">Reconcile ${escapeHtml(product?.name || entry.productId)}</button>` : "Ask an active Admin to use Opening Stock → Reconciliation required."}</div>`).join("")}${renderOpeningReconciliation(reconciliation)}</section>` : ""}
    ${hasPermission("manage_settings") && pendingDeliveries.length ? `<section class="panel"><h3>Verified delivery approvals</h3>${pendingDeliveries.map((entry) => `<div class="card"><strong>${escapeHtml(entry.productName || entry.productId)}</strong><br>${Number(entry.bulkQuantityReceived || 0)} ${escapeHtml(entry.bulkUnit || "bulk")}(s) + ${Number(entry.looseBaseQuantityReceived || 0)} ${escapeHtml(entry.baseUnit || "base unit")} = ${Number(entry.quantityReceived || 0)} ${escapeHtml(entry.baseUnit || "base unit")}<br><small>Pending approval; sellable stock is unchanged.</small><br><button type="button" onclick="approveOpeningReceipt('${escapeHtml(entry.requestId || entry.id)}', ${Number(entry.revision)})">Approve delivery</button></div>`).join("")}</section>` : ""}
    ${product ? `<div class="form-column panel">
      <div class="form-row"><label for="openingProduct">Eligible zero-stock legacy product</label><select id="openingProduct" onchange="selectOpeningProduct(this.value)">${products.map((entry) => `<option value="${escapeHtml(entry.id)}" ${entry.id === product.id ? "selected" : ""}>${escapeHtml(entry.name)}</option>`).join("")}</select></div>
      <p class="field-hint">Status: <strong>${escapeHtml(status)}</strong>. v2 products and products with recorded stock are deliberately excluded.</p>
      ${status === "not enabled" || status === "unverified" ? `<div class="form-row"><label for="openingBaseUnit">Base unit</label><input id="openingBaseUnit" value="${escapeHtml(setup?.baseUnit || product.baseUnit || "")}"></div>
      <div class="form-row"><label for="openingBulkUnit">Bulk unit</label><input id="openingBulkUnit" value="${escapeHtml(setup?.bulkUnit || product.bulkUnit || "")}"></div>
      <div class="form-row"><label for="openingUnits">Base units per bulk</label><input id="openingUnits" type="number" min="1" step="1" value="${Number(setup?.unitsPerBulk || product.unitsPerBulk || 1)}"></div>
      <div class="form-row"><label for="openingBasePrice">Approved base selling price (GHS)</label><input id="openingBasePrice" type="number" min="0.01" step="0.01" value="${setup ? Number(setup.basePricePesewas) / 100 : Number(product.sellingPrice || 0) || ""}"></div>
      <div class="form-row"><label for="openingBulkPrice">Approved bulk selling price (GHS)</label><input id="openingBulkPrice" type="number" min="0.01" step="0.01" value="${setup ? Number(setup.bulkPricePesewas) / 100 : Number(product.bulkSellingPrice || 0) || ""}"></div>
      <label><input id="openingConfirm" type="checkbox"> I confirm this product has no verified opening stock.</label>
      <button type="button" onclick="saveOpeningSetup()">Enable opening-stock selling</button>
      ${status === "unverified" ? `<button type="button" onclick="startOpeningCount()">Start physical count</button>` : ""}` : ""}
      ${status === "counting" ? `<div class="form-row"><label for="openingBatches">Counted batches, one per line: reference: base quantity</label><textarea id="openingBatches" rows="4" placeholder="Shelf A: 12\nShelf B: 3"></textarea><small>Use an empty list only to confirm explicit zero stock. No supplier, cost, or expiry is recorded.</small></div><button type="button" onclick="confirmOpeningCount()">Confirm count and activate stock</button><button type="button" onclick="cancelOpeningCount()">Abandon count and resume unverified selling</button>` : ""}
      ${status === "verified" ? `<p class="field-hint">Opening balance is verified. Normal stock-controlled checkout is active.</p>` : ""}
    </div>` : `<div class="card">There are no eligible legacy zero-stock products. Add a product first, or use the normal inventory workflow.</div>`}
  `);
  if (reviewFocusId) {
    const focusId = reviewFocusId;
    reviewFocusId = "";
    requestAnimationFrame(() => document.getElementById(focusId)?.focus());
  }
}

function reconciliationTarget(entries) {
  return entries.find(({ entry }) => entry.productId === reconciliationProductId) || null;
}

function renderOpeningReconciliation(entries) {
  const target = reconciliationTarget(entries);
  if (!target || state.user?.role !== "admin") return "";
  const { entry: setup, product } = target;
  const receipts = (state.stockReceipts || []).filter((receipt) => receipt.productId === product.id)
    .sort((left, right) => String(left.id).localeCompare(String(right.id)));
  const preview = reconciliationPreview?.productId === product.id ? reconciliationPreview : null;
  const bulkEnabled = setup.bulkEnabled !== false && Boolean(setup.bulkUnit) && Number(setup.unitsPerBulk) >= 1;
  return `<div class="card" id="opening-reconciliation-form"><h4>Reconcile ${escapeHtml(product.name || product.id)}</h4>
    <p>This resolves a legacy balance conflict. The <strong>current physical count</strong> becomes the one verified balance. Existing receipts and sales remain untouched; receipt quantities are never added again and sales records are not treated as proof of stock movement.</p>
    <dl class="review-summary"><dt>Recorded catalog balance</dt><dd>${Number(product.quantity)} ${escapeHtml(setup.baseUnit)}</dd><dt>Approved packaging</dt><dd>${escapeHtml(setup.baseUnit)}${bulkEnabled ? ` · ${Number(setup.unitsPerBulk)} per ${escapeHtml(setup.bulkUnit)}` : " · individual only"}</dd></dl>
    <label><input id="reconciliation-packaging-verified" type="checkbox"> I have verified the approved packaging shown above against the product.</label>
    <div class="form-row"><label for="reconciliation-physical-count">Current physical count (${escapeHtml(setup.baseUnit)})</label><input id="reconciliation-physical-count" type="number" min="0" step="1" value="${preview ? Number(preview.physicalBaseQuantity) : ""}"><small>Count what is physically present now. Do not derive this from the catalog balance or receipts.</small></div>
    <div class="form-row"><label for="reconciliation-explanation">Why does this legacy balance need reconciliation?</label><textarea id="reconciliation-explanation" rows="3" maxlength="4000" placeholder="Explain the historical mismatch and the physical-count evidence.">${escapeHtml(preview?.explanation || "")}</textarea></div>
    <h5>Receipt audit decisions</h5>${receipts.length ? receipts.map((receipt) => `<div class="form-row"><label for="reconciliation-receipt-${escapeHtml(receipt.id)}">${escapeHtml(receipt.invoiceNumber || receipt.purchaseId || receipt.id)} · ${escapeHtml(receipt.receivedAt || receipt.createdAt || "completion time unavailable")}</label><select id="reconciliation-receipt-${escapeHtml(receipt.id)}"><option value="">Choose audit decision</option><option value="true" ${preview?.receiptDecisions?.find((entry) => entry.receiptId === receipt.id)?.includedInAudit === true ? "selected" : ""}>Include as historical evidence</option><option value="false" ${preview?.receiptDecisions?.find((entry) => entry.receiptId === receipt.id)?.includedInAudit === false ? "selected" : ""}>Exclude from this explanation</option></select></div>`).join("") : "<p class=\"field-hint\">No stock receipts are recorded for this product.</p>"}
    <button type="button" onclick="previewOpeningReconciliation('${escapeHtml(product.id)}')">Show before/after preview</button>
    ${preview ? `<section class="message success"><strong>Preview — not committed</strong><br>Before: ${Number(preview.before.recordedProductQuantity)} ${escapeHtml(setup.baseUnit)} recorded. After: ${Number(preview.after.verifiedCurrentBalance)} ${escapeHtml(setup.baseUnit)} verified from the physical count. Receipt quantities will not be added. ${Number(preview.anomalySummary.saleRecords || 0)} sale record(s) remain audit anomalies, not proof of sales.<br><button type="button" onclick="confirmOpeningReconciliation('${escapeHtml(product.id)}')">Confirm reconciliation atomically</button></section>` : ""}
  </div>`;
}

function reviewDraft(entry) {
  const saved = entry.approvalDraftForRevision === entry.revision ? entry.approvalDraft : null;
  const latest = entry.latest || {};
  return reviewDrafts.get(entry.productId) || {
    baseUnit: saved?.baseUnit ?? latest.baseUnit ?? "",
    bulkEnabled: saved?.bulkEnabled ?? latest.saleUnit === "bulk",
    bulkUnit: saved?.bulkUnit ?? latest.bulkUnit ?? "",
    unitsPerBulk: saved?.unitsPerBulk ?? latest.unitsPerBulk ?? "",
    basePrice: saved?.basePricePesewas ? String(saved.basePricePesewas / 100) : "",
    bulkPrice: saved?.bulkPricePesewas ? String(saved.bulkPricePesewas / 100) : ""
  };
}

function fieldError(errors, field) {
  return errors?.[field] ? `<small class="field-error" role="alert">${escapeHtml(errors[field])}</small>` : "";
}

function renderProvisionalReview(entry) {
  const detailsByUnit = entry.latestByUnit || (entry.latest?.saleUnit ? { [entry.latest.saleUnit]: entry.latest } : {});
  const latest = entry.latest || detailsByUnit.bulk || detailsByUnit.base || {};
  const prefix = `review-${entry.productId}`;
  const product = state.products.find((item) => item.id === entry.productId);
  const name = product?.name || entry.productId;
  const draft = reviewDraft(entry);
  const errors = reviewErrors.get(entry.productId) || {};
  const cashierBase = detailsByUnit.base;
  const cashierBulk = detailsByUnit.bulk;
  const packaging = cashierBulk || cashierBase || latest;
  const bulkSummary = packaging.bulkUnit
    ? `${packaging.unitsPerBulk || "?"} ${packaging.baseUnit || "individual units"} per ${packaging.bulkUnit}`
    : "No bulk packaging was submitted";
  return `<div class="card" data-review-product="${escapeHtml(entry.productId)}"><h4>${escapeHtml(name)}</h4>
    <section class="review-submission" aria-label="Cashier submission">
      <strong>Cashier submission — read only</strong>
      <p class="field-hint">Revision ${Number(entry.revision || 0)} · submitted by ${escapeHtml(latest?.enteredBy?.fullName || entry.latestEnteredBy?.fullName || "staff")}</p>
      <dl class="review-summary"><dt>Individual unit</dt><dd>${escapeHtml(packaging.baseUnit || "Not supplied")}</dd><dt>Individual price submitted</dt><dd>${cashierBase?.unitPricePesewas ? `GHS ${(Number(cashierBase.unitPricePesewas) / 100).toFixed(2)}` : "Not submitted"}</dd><dt>Bulk price submitted</dt><dd>${cashierBulk?.unitPricePesewas ? `GHS ${(Number(cashierBulk.unitPricePesewas) / 100).toFixed(2)}` : "Not submitted"}</dd><dt>Bulk details</dt><dd>${escapeHtml(bulkSummary)}</dd></dl>
    </section>
    <section class="review-approval" aria-label="Approval form">
      <h5>Approve selling details</h5>
      <p class="field-hint">Prices are independently approved; one is never calculated from the other.</p>
      ${errors.summary ? `<div class="message error">${escapeHtml(errors.summary)}</div>` : ""}
      <div class="form-row"><label for="${prefix}-base">Individual unit</label><input id="${prefix}-base" value="${escapeHtml(draft.baseUnit)}" oninput="updateReviewLabels('${escapeHtml(entry.productId)}')" aria-invalid="${Boolean(errors.baseUnit)}">${fieldError(errors, "baseUnit")}</div>
      <label><input id="${prefix}-bulk-enabled" type="checkbox" ${draft.bulkEnabled ? "checked" : ""} onchange="toggleReviewBulk('${escapeHtml(entry.productId)}')"> Sold in packs/cartons too</label>
      ${draft.bulkEnabled ? `<div class="form-row"><label for="${prefix}-bulk">Bulk unit</label><input id="${prefix}-bulk" value="${escapeHtml(draft.bulkUnit)}" oninput="updateReviewLabels('${escapeHtml(entry.productId)}')" aria-invalid="${Boolean(errors.bulkUnit)}">${fieldError(errors, "bulkUnit")}</div>
      <div class="form-row"><label for="${prefix}-conversion">${escapeHtml(draft.baseUnit || "Individual units")} per ${escapeHtml(draft.bulkUnit || "bulk unit")}</label><input id="${prefix}-conversion" type="number" min="1" step="1" value="${escapeHtml(draft.unitsPerBulk)}" aria-invalid="${Boolean(errors.unitsPerBulk)}">${fieldError(errors, "unitsPerBulk")}</div>` : ""}
      <div class="form-row"><label for="${prefix}-base-price">Price per ${escapeHtml(draft.baseUnit || "individual unit")} (GHS)</label><input id="${prefix}-base-price" type="number" min="0.01" step="0.01" value="${escapeHtml(draft.basePrice)}" aria-invalid="${Boolean(errors.basePrice)}">${fieldError(errors, "basePrice")}</div>
      ${draft.bulkEnabled ? `<div class="form-row"><label for="${prefix}-bulk-price">Price per ${escapeHtml(draft.bulkUnit || "bulk unit")} (GHS)</label><input id="${prefix}-bulk-price" type="number" min="0.01" step="0.01" value="${escapeHtml(draft.bulkPrice)}" aria-invalid="${Boolean(errors.bulkPrice)}">${fieldError(errors, "bulkPrice")}</div>` : ""}
      <div class="button-row"><button type="button" onclick="saveReviewDraft('${escapeHtml(entry.productId)}', ${Number(entry.revision)})">Save draft</button><button type="button" onclick="approveReview('${escapeHtml(entry.productId)}', ${Number(entry.revision)})">Approve selling details</button></div>
    </section>
  </div>`;
}

function selectOpeningProduct(productId) { selectedProductId = productId; message = ""; renderOpeningStock(); }
async function call(name, data) { return (await httpsCallable(functions, name)(data)).data; }
function activeSetup() { return setupFor(selectedProductId); }

async function saveOpeningSetup() {
  const setup = activeSetup();
  const payload = { productId: selectedProductId, baseUnit: inputValue("openingBaseUnit").trim(), bulkUnit: inputValue("openingBulkUnit").trim(), unitsPerBulk: Number(inputValue("openingUnits")), basePricePesewas: pesewas(inputValue("openingBasePrice")), bulkPricePesewas: pesewas(inputValue("openingBulkPrice")), expectedRevision: Number(setup?.revision || 0), confirmUncounted: checked("openingConfirm") };
  try { await call("configureOpeningStockProduct", payload); message = "Opening-stock selling is enabled after server confirmation."; renderOpeningStock(); } catch (error) { renderOpeningStock(toUserMessage(error, "Unable to save opening-stock setup.")); }
}
async function startOpeningCount() {
  const setup = activeSetup();
  try { await call("startOpeningStockCount", { productId: selectedProductId, expectedRevision: setup?.revision }); message = "Count started. Sales and stock changes for this product are now paused."; renderOpeningStock(); } catch (error) { renderOpeningStock(toUserMessage(error, "Unable to start the physical count.")); }
}
function parseBatches(value) {
  if (!value.trim()) return [];
  return value.split("\n").filter(Boolean).map((line) => { const match = /^(.+?):\s*(\d+)$/.exec(line.trim()); if (!match || Number(match[2]) < 1) throw new Error("Use one batch per line as reference: positive whole base quantity."); return { reference: match[1].trim(), baseQuantity: Number(match[2]) }; });
}
async function confirmOpeningCount() {
  const setup = activeSetup();
  try { await call("confirmOpeningStockCount", { productId: selectedProductId, expectedRevision: setup?.revision, batches: parseBatches(inputValue("openingBatches")) }); message = "Opening balance confirmed. Normal stock-controlled checkout is active."; renderOpeningStock(); } catch (error) { renderOpeningStock(toUserMessage(error, error?.message || "Unable to confirm the physical count.")); }
}
async function cancelOpeningCount() {
  const setup = activeSetup();
  try { await call("cancelOpeningStockCount", { productId: selectedProductId, expectedRevision: setup?.revision }); message = "Count abandoned. Unverified selling resumed; stock was not changed."; renderOpeningStock(); } catch (error) { renderOpeningStock(toUserMessage(error, "Unable to abandon the physical count.")); }
}
function openOpeningReconciliation(productId) {
  reconciliationProductId = productId;
  reconciliationPreview = null;
  reconciliationAttemptKey = "";
  message = "Review the physical count and every historical receipt decision before previewing this reconciliation.";
  renderOpeningStock();
  requestAnimationFrame(() => document.getElementById("opening-reconciliation-form")?.scrollIntoView({ block: "start" }));
}
function reconciliationPayload(productId) {
  const product = state.products.find((entry) => entry.id === productId);
  const setup = setupFor(productId);
  if (!product || !setup) throw new Error("This product changed. Reload Opening Stock → Reconciliation required.");
  if (!checked("reconciliation-packaging-verified")) throw new Error("Verify the approved packaging before previewing reconciliation.");
  const physicalBaseQuantity = Number(inputValue("reconciliation-physical-count"));
  if (!Number.isSafeInteger(physicalBaseQuantity) || physicalBaseQuantity < 0) throw new Error("Enter the current physical count as a whole number of base units.");
  const explanation = inputValue("reconciliation-explanation").trim();
  const receipts = (state.stockReceipts || []).filter((receipt) => receipt.productId === productId);
  const receiptDecisions = receipts.map((receipt) => {
    const raw = optionValue(`reconciliation-receipt-${receipt.id}`);
    if (raw !== "true" && raw !== "false") throw new Error(`Choose an audit decision for receipt ${receipt.invoiceNumber || receipt.purchaseId || receipt.id}.`);
    return { receiptId: receipt.id, includedInAudit: raw === "true" };
  });
  const bulkEnabled = setup.bulkEnabled !== false && Boolean(setup.bulkUnit) && Number(setup.unitsPerBulk) >= 1;
  return {
    productId, expectedSetupRevision: Number(setup.revision), expectedProductQuantity: Number(product.quantity),
    packaging: { baseUnit: setup.baseUnit, bulkEnabled, bulkUnit: bulkEnabled ? setup.bulkUnit : null, unitsPerBulk: bulkEnabled ? Number(setup.unitsPerBulk) : null },
    physicalBaseQuantity, receiptDecisions, explanation
  };
}
async function previewOpeningReconciliation(productId) {
  try {
    const preview = /** @type {any} */ (await call("previewOpeningStockReconciliation", reconciliationPayload(productId)));
    reconciliationPreview = { ...preview, productId };
    reconciliationAttemptKey = "";
    message = "Preview loaded. Review the before/after balance, then confirm once.";
    renderOpeningStock();
  } catch (error) {
    reconciliationPreview = null;
    renderOpeningStock(toUserMessage(error, error?.message || "No reconciliation was committed. Refresh the product and try again."));
  }
}
async function confirmOpeningReconciliation(productId) {
  if (!reconciliationPreview?.previewFingerprint) { renderOpeningStock("Show a current before/after preview before confirming reconciliation."); return; }
  try {
    const key = reconciliationAttemptKey || `opening-reconciliation-${crypto.randomUUID().replaceAll("-", "")}`;
    reconciliationAttemptKey = key;
    const result = /** @type {any} */ (await call("confirmOpeningStockReconciliation", {
      ...reconciliationPayload(productId), idempotencyKey: key,
      expectedPreviewFingerprint: reconciliationPreview.previewFingerprint
    }));
    reconciliationPreview = null;
    reconciliationAttemptKey = "";
    message = `Reconciliation committed. ${Number(result?.reconciliation?.physicalBaseQuantity || 0)} verified ${setupFor(productId)?.baseUnit || "base units"}; historical receipts and sales were preserved.`;
    renderOpeningStock();
  } catch (error) {
    const code = String(error?.code || "").replace(/^functions\//, "");
    const uncertain = ["unavailable", "deadline-exceeded", "resource-exhausted", "network-request-failed"].includes(code);
    renderOpeningStock(uncertain
      ? "The reconciliation outcome is uncertain. Do not create a new confirmation; retry the same Reconciliation required action after reconnecting."
      : toUserMessage(error, error?.message || "No reconciliation was committed. Refresh the preview before trying again."));
  }
}
function captureReviewDraft(productId) {
  const prefix = `review-${productId}`;
  const draft = {
    baseUnit: inputValue(`${prefix}-base`).trim(),
    bulkEnabled: checked(`${prefix}-bulk-enabled`),
    bulkUnit: inputValue(`${prefix}-bulk`).trim(),
    unitsPerBulk: inputValue(`${prefix}-conversion`).trim(),
    basePrice: inputValue(`${prefix}-base-price`).trim(),
    bulkPrice: inputValue(`${prefix}-bulk-price`).trim()
  };
  reviewDrafts.set(productId, draft);
  return draft;
}

function validateReviewDraft(productId, draft) {
  const errors = {};
  const hasControlCharacter = (value) => [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
  const labelError = (value, requiredMessage) => {
    if (!value) return requiredMessage;
    if (value.length > 40 || hasControlCharacter(value)) return "Use a short unit name of up to 40 printable characters.";
    return "";
  };
  errors.baseUnit = labelError(draft.baseUnit, "Enter the individual unit name.");
  if (!errors.baseUnit) delete errors.baseUnit;
  if (!pesewas(draft.basePrice)) errors.basePrice = "Enter a valid approved price per individual unit.";
  if (draft.bulkEnabled) {
    errors.bulkUnit = labelError(draft.bulkUnit, "Enter the bulk unit name.");
    if (!errors.bulkUnit) delete errors.bulkUnit;
    if (!Number.isSafeInteger(Number(draft.unitsPerBulk)) || Number(draft.unitsPerBulk) < 1) errors.unitsPerBulk = "Enter a whole number of individual units per bulk.";
    if (!errors.unitsPerBulk && draft.baseUnit.toLowerCase() === draft.bulkUnit.toLowerCase() && Number(draft.unitsPerBulk) !== 1) errors.unitsPerBulk = "Matching unit names require a conversion of one.";
    if (!pesewas(draft.bulkPrice)) errors.bulkPrice = "Enter a valid approved price per bulk.";
  }
  if (Object.keys(errors).length) {
    const product = state.products.find((item) => item.id === productId);
    errors.summary = `Check the selling details for ${product?.name || productId}; no selling details were approved.`;
  }
  return errors;
}

function reviewPayload(productId, expectedRevision, decision, draft) {
  const approval = {
    baseUnit: draft.baseUnit,
    bulkEnabled: draft.bulkEnabled,
    basePricePesewas: pesewas(draft.basePrice),
    bulkPricePesewas: draft.bulkEnabled ? pesewas(draft.bulkPrice) : null,
    bulkUnit: draft.bulkEnabled ? draft.bulkUnit : null,
    unitsPerBulk: draft.bulkEnabled && draft.unitsPerBulk !== "" ? Number(draft.unitsPerBulk) : null
  };
  return { productId, expectedRevision, decision, approval };
}

function focusFirstReviewError(productId, errors) {
  const prefix = `review-${productId}`;
  const names = [["baseUnit", "base"], ["bulkUnit", "bulk"], ["unitsPerBulk", "conversion"], ["basePrice", "base-price"], ["bulkPrice", "bulk-price"]];
  reviewFocusId = `${prefix}-${names.find(([field]) => errors[field])?.[1] || "base"}`;
}

function updateReviewLabels(productId) {
  const prefix = `review-${productId}`;
  const baseUnit = inputValue(`${prefix}-base`).trim() || "individual unit";
  const bulkUnit = inputValue(`${prefix}-bulk`).trim() || "bulk unit";
  const setLabel = (id, value) => {
    const label = document.querySelector(`label[for="${id}"]`);
    if (label) label.textContent = value;
  };
  setLabel(`${prefix}-conversion`, `${baseUnit} per ${bulkUnit}`);
  setLabel(`${prefix}-base-price`, `Price per ${baseUnit} (GHS)`);
  setLabel(`${prefix}-bulk-price`, `Price per ${bulkUnit} (GHS)`);
}

function reviewErrorSummary(productId, error) {
  const product = state.products.find((item) => item.id === productId);
  if (error?.code === "aborted") return `${product?.name || productId} changed while it was being reviewed. Your entered draft is still here; reload the current revision before approving.`;
  if (error?.code === "permission-denied") return `You do not have permission to approve selling details for ${product?.name || productId}.`;
  if (error?.code === "failed-precondition" && /physical count/i.test(error?.message || "")) return `Cannot change bulk selling for ${product?.name || productId} while its physical count is active. Your entered draft was preserved.`;
  if (error?.code === "failed-precondition" && /approved setup/i.test(error?.message || "")) return `${product?.name || productId} already has approved selling details, so this review cannot replace its current packaging. Your entered draft was preserved.`;
  if (error?.code === "failed-precondition") return `${product?.name || productId} cannot be approved in its current stock workflow. Your entered draft was preserved.`;
  return `Check the selling details for ${product?.name || productId}; they were not approved. Your entered values were preserved.`;
}

function toggleReviewBulk(productId) {
  const draft = captureReviewDraft(productId);
  reviewDrafts.set(productId, draft);
  reviewErrors.delete(productId);
  reviewFocusId = `review-${productId}-${draft.bulkEnabled ? "bulk" : "base-price"}`;
  renderOpeningStock();
}

async function saveReviewDraft(productId, expectedRevision) {
  const draft = captureReviewDraft(productId);
  const activeId = document.activeElement?.id || "";
  reviewErrors.delete(productId);
  try {
    await call("reviewProvisionalOpeningStockProduct", reviewPayload(productId, expectedRevision, "draft", draft));
    message = "Approval draft saved. This product remains in Needs review and is not yet authorised for selling.";
    renderOpeningStock();
  } catch (error) {
    reviewErrors.set(productId, { summary: reviewErrorSummary(productId, error) });
    reviewFocusId = activeId;
    renderOpeningStock();
  }
}

async function approveReview(productId, expectedRevision) {
  const draft = captureReviewDraft(productId);
  const activeId = document.activeElement?.id || "";
  const errors = validateReviewDraft(productId, draft);
  if (Object.keys(errors).length) {
    reviewErrors.set(productId, errors);
    focusFirstReviewError(productId, errors);
    renderOpeningStock();
    return;
  }
  reviewErrors.delete(productId);
  try {
    await call("reviewProvisionalOpeningStockProduct", reviewPayload(productId, expectedRevision, "approve", draft));
    reviewDrafts.delete(productId);
    message = "Selling details approved. Physical stock count is still pending.";
    renderOpeningStock();
  } catch (error) {
    reviewErrors.set(productId, { summary: reviewErrorSummary(productId, error) });
    reviewFocusId = activeId;
    renderOpeningStock();
  }
}
async function approveOpeningReceipt(receiptId, expectedRevision) {
  try {
    await approveVerifiedOpeningStockReceipt({ receiptId, expectedRevision });
    message = "Delivery approved. Verified stock was increased once.";
    renderOpeningStock();
  } catch (error) {
    renderOpeningStock(toUserMessage(error, "Unable to approve the delivery."));
  }
}
function escapeHtml(value) { return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"); }

const globalWindow = /** @type {any} */ (window);
globalWindow.renderOpeningStock = renderOpeningStock;
globalWindow.selectOpeningProduct = selectOpeningProduct;
globalWindow.saveOpeningSetup = saveOpeningSetup;
globalWindow.startOpeningCount = startOpeningCount;
globalWindow.confirmOpeningCount = confirmOpeningCount;
globalWindow.cancelOpeningCount = cancelOpeningCount;
globalWindow.openOpeningReconciliation = openOpeningReconciliation;
globalWindow.previewOpeningReconciliation = previewOpeningReconciliation;
globalWindow.confirmOpeningReconciliation = confirmOpeningReconciliation;
globalWindow.toggleReviewBulk = toggleReviewBulk;
globalWindow.updateReviewLabels = updateReviewLabels;
globalWindow.saveReviewDraft = saveReviewDraft;
globalWindow.approveReview = approveReview;
globalWindow.approveOpeningReceipt = approveOpeningReceipt;
