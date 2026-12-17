import { saveProductToCloud } from "../services/cloudProductService.js";
import { reviewLegacyProductPackaging } from "../services/legacyPackagingReviewService.js";
import { createAppError, ERROR_FLAGS, logAppError, toUserMessage } from "../utils/errorUtils.js";
import { sortPresentationValues } from "../utils/presentationSort.js";
import { sortProductsForPresentation } from "../utils/presentationSort.js";

const CLOUD_SAVE_TIMEOUT_MS = 20000;

const { state, renderPage, saveState, navigate } = window.app;

let packagingReviewProductId = "";

function getCategoryOptions() {
  const categories = Array.isArray(state.settings?.categories) && state.settings.categories.length > 0
    ? state.settings.categories
    : ["Water", "Soft Drink", "Juice", "Energy Drink", "Tissues"];

  return categories;
}

function renderAddProduct(error = "") {
  const categoryOptions = sortPresentationValues(getCategoryOptions());
  const canEditCategory = state.user?.role === "admin";
  const packagingReviewList = canEditCategory ? renderPackagingReviewList() : "";

  renderPage(`
    <div class="page-title">
      <h2>➕ Add Product</h2>
      <p>Create the product record first. Use Receive Stock when suppliers deliver goods.</p>
    </div>

    ${error ? `<div class="message error">${error}</div>` : ""}

    <div class="form-column panel">
      <div class="form-row">
        <label for="name">Product Name</label>
        <input id="name">
      </div>

      <div class="form-row">
        <label for="category">Category</label>
        <input
          id="category"
          list="category-list"
          placeholder="${canEditCategory ? "Select or type a category" : "Category is read only"}"
          ${canEditCategory ? "" : "readonly"}
        >
        ${canEditCategory ? "" : `<small class="field-hint">Only admin can edit the category field.</small>`}
        <datalist id="category-list">
          ${categoryOptions.map((category) => `<option value="${escapeHtml(category)}"></option>`).join("")}
        </datalist>
      </div>

      <div class="form-row">
        <label for="baseUnit">Base Unit e.g. Bottle, Sachet</label>
        <input id="baseUnit" placeholder="Type a base unit">
      </div>

      <div class="form-row">
        <label for="bulkUnit">Bulk Unit e.g. Crate, Carton</label>
        <input id="bulkUnit" placeholder="Type a bulk unit">
      </div>

      <div class="form-row">
        <label for="unitsPerBulk">Base Units in Bulk Unit</label>
        <input id="unitsPerBulk" class="number-field" type="number" min="1" step="1">
      </div>

      <div class="form-row">
        <label for="lowStockThreshold">Reorder Level in Base Units</label>
        <input id="lowStockThreshold" class="number-field" type="number" min="0" step="1" value="10">
      </div>

      <button id="addProductButton" onclick="addProduct()">Add Product</button>
    </div>
    ${packagingReviewList}
  `);
}

function renderPackagingReviewList() {
  const products = state.products.filter((product) => Number(product.inventorySchemaVersion) !== 2 && product.active !== false && product.isActive !== false);
  return `
    <section class="panel">
      <h3>Review units &amp; packaging</h3>
      <p>Admin-only. Correct a legacy product’s verified unit setup and enter a fresh physical count. Historical receipts and sales are not changed.</p>
      ${products.length ? `<div class="form-column">${sortProductsForPresentation(products).map((product) => `
        <div class="inventory-row">
          <div><strong>${escapeHtml(product.name)}</strong><br><small>${escapeHtml(`${product.baseUnit || "base"} / ${product.bulkUnit || "bulk"} ×${product.unitsPerBulk || 1} · ${product.quantity || 0} ${product.baseUnit || "units"}`)}</small>${product.packagingNeedsReview ? "<br><small class=\"message error\">Packaging needs review</small>" : ""}</div>
          <button type="button" onclick="openPackagingReview('${eventProductId(product.id)}')">Review units &amp; packaging</button>
        </div>`).join("")}</div>` : "<p class=\"field-hint\">No active legacy products are available for review.</p>"}
    </section>`;
}

function eventProductId(productId) {
  return encodeURIComponent(String(productId)).replace(/'/g, "%27");
}

function getPackagingReviewProduct() {
  return state.products.find((product) => product.id === packagingReviewProductId) || null;
}

function renderPackagingReview(error = "", values = {}, notice = "") {
  const product = getPackagingReviewProduct();
  if (!product) {
    packagingReviewProductId = "";
    renderAddProduct(error || "That product is no longer available. Reload Products and try again.");
    return;
  }
  const oldBase = String(product.baseUnit || "base unit");
  const oldBulk = String(product.bulkUnit || "bulk unit");
  const oldUnits = Number(product.unitsPerBulk || 1);
  renderPage(`
    <div class="page-title">
      <h2>Review units &amp; packaging</h2>
      <p>Admin-only audited reconciliation for ${escapeHtml(product.name)}.</p>
    </div>
    ${error ? `<div class="message error">${escapeHtml(error)}</div>` : ""}
    ${notice ? `<div class="message success">${escapeHtml(notice)}</div>` : ""}
    <div class="form-column panel">
      <div class="sync-panel"><strong>Old setup</strong><br>${escapeHtml(`${oldBase} / ${oldBulk} ×${oldUnits}`)}<br>Recorded stock: ${escapeHtml(`${Number(product.quantity || 0)} ${oldBase}`)}</div>
      <div class="form-row"><label for="reviewBaseUnit">Verified base unit</label><input id="reviewBaseUnit" value="${escapeHtml(values.baseUnit || "")}" oninput="updatePackagingReviewPreview()" placeholder="e.g. Bottle"></div>
      <div class="form-row"><label for="reviewBulkUnit">Verified bulk unit</label><input id="reviewBulkUnit" value="${escapeHtml(values.bulkUnit || "")}" oninput="updatePackagingReviewPreview()" placeholder="e.g. Pack"></div>
      <div class="form-row"><label for="reviewUnitsPerBulk">Base units in verified bulk unit</label><input id="reviewUnitsPerBulk" type="number" min="1" step="1" value="${escapeHtml(values.unitsPerBulk || "")}" oninput="updatePackagingReviewPreview()"></div>
      <div class="form-row"><label for="reviewPhysicalCount">Physical count in the proposed base unit</label><input id="reviewPhysicalCount" type="number" min="0" step="1" value="${escapeHtml(values.reconciledBaseQuantity ?? "")}" oninput="updatePackagingReviewPreview()"></div>
      <div id="packagingReviewPreview" class="sync-panel"></div>
      <div class="form-row"><label for="reviewNotes">Reason and count notes</label><textarea id="reviewNotes" rows="4" placeholder="Describe the verified pack size and physical count.">${escapeHtml(values.notes || "")}</textarea></div>
      <p class="field-hint">Saving changes the product’s current units and quantity only from the physical count entered above. It does not convert the old quantity, change selling prices, or rewrite sales and receipts.</p>
      <button type="button" onclick="savePackagingReview()">Save reviewed packaging &amp; reconciled stock</button>
      <button type="button" onclick="backToProducts()">Cancel</button>
    </div>
  `);
  updatePackagingReviewPreview();
}

function collectPackagingReviewValues() {
  const inputValue = (id) => /** @type {HTMLInputElement | HTMLTextAreaElement | null} */ (document.getElementById(id))?.value || "";
  return {
    baseUnit: inputValue("reviewBaseUnit").trim(),
    bulkUnit: inputValue("reviewBulkUnit").trim(),
    unitsPerBulk: inputValue("reviewUnitsPerBulk"),
    reconciledBaseQuantity: inputValue("reviewPhysicalCount"),
    notes: inputValue("reviewNotes")
  };
}

function updatePackagingReviewPreview() {
  const preview = document.getElementById("packagingReviewPreview");
  const product = getPackagingReviewProduct();
  if (!preview || !product) return;
  const values = collectPackagingReviewValues();
  const proposedCount = values.reconciledBaseQuantity === "" ? null : Number(values.reconciledBaseQuantity);
  const validPackaging = values.baseUnit && values.bulkUnit && Number.isInteger(Number(values.unitsPerBulk)) && Number(values.unitsPerBulk) >= 1;
  const validCount = Number.isInteger(proposedCount) && proposedCount >= 0;
  const oldQuantity = Number(product.quantity || 0);
  const baseChanged = values.baseUnit && values.baseUnit !== product.baseUnit;
  const impact = !validCount ? "Enter a fresh physical count in the proposed base unit. No quantity will be converted automatically."
    : baseChanged ? `Old recorded stock: ${oldQuantity} ${escapeHtml(product.baseUnit || "base unit")}. Proposed reconciled stock: ${proposedCount} ${escapeHtml(values.baseUnit)}. Units changed, so no numeric stock difference is inferred.`
      : `Old recorded stock: ${oldQuantity} ${escapeHtml(product.baseUnit || "base unit")}. Proposed reconciled stock: ${proposedCount} ${escapeHtml(values.baseUnit || product.baseUnit || "base unit")}. Stock difference: ${proposedCount - oldQuantity}.`;
  preview.innerHTML = `<strong>Proposed setup</strong><br>${validPackaging ? escapeHtml(`${values.baseUnit} / ${values.bulkUnit} ×${Number(values.unitsPerBulk)}`) : "Enter all verified units and pack size."}<br><br><strong>Stock impact</strong><br>${impact}`;
}

function openPackagingReview(encodedProductId) {
  if (state.user?.role !== "admin") {
    renderAddProduct("Only an Admin can review units and packaging.");
    return;
  }
  packagingReviewProductId = decodeURIComponent(encodedProductId);
  renderPackagingReview();
}

function backToProducts() {
  packagingReviewProductId = "";
  renderAddProduct();
}

async function savePackagingReview() {
  const product = getPackagingReviewProduct();
  const values = collectPackagingReviewValues();
  const unitsPerBulk = Number(values.unitsPerBulk);
  const reconciledBaseQuantity = Number(values.reconciledBaseQuantity);
  if (!product) return backToProducts();
  if (!values.baseUnit || !values.bulkUnit || !Number.isInteger(unitsPerBulk) || unitsPerBulk < 1) return renderPackagingReview("Enter a verified base unit, bulk unit, and whole-number pack size.", values);
  if (values.baseUnit.toLowerCase() === "each" && values.bulkUnit.toLowerCase() === "each" && unitsPerBulk === 1) return renderPackagingReview("Each / Each ×1 remains unresolved. Enter the verified packaging.", values);
  if (!Number.isInteger(reconciledBaseQuantity) || reconciledBaseQuantity < 0) return renderPackagingReview("Enter the physical count as a whole number of proposed base units.", values);
  if (!values.notes.trim()) return renderPackagingReview("Enter notes describing the verified pack size and physical count.", values);
  try {
    const confirmed = await reviewLegacyProductPackaging({
      productId: product.id,
      expected: { packaging: { baseUnit: product.baseUnit, bulkUnit: product.bulkUnit, unitsPerBulk: Number(product.unitsPerBulk) }, quantity: Number(product.quantity || 0) },
      proposed: { baseUnit: values.baseUnit, bulkUnit: values.bulkUnit, unitsPerBulk },
      reconciledBaseQuantity,
      notes: values.notes.trim()
    });
    Object.assign(product, confirmed.product || {});
    saveState();
    renderPackagingReview("", {}, `Saved with packaging audit ${confirmed.auditId}. The POS can now check the corrected units against their existing approved prices.`);
  } catch (error) {
    renderPackagingReview(toUserMessage(error, "Unable to save the reviewed packaging."), values);
  }
}

function createNewProductId() {
  return `prod_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
}

function setAddProductProcessing(isProcessing) {
  const button = document.getElementById("addProductButton");

  if (!button) {
    return;
  }

  button.disabled = isProcessing;
  button.innerHTML = isProcessing
    ? `<span class="button-spinner" aria-hidden="true"></span>Saving product...`
    : "Add Product";
}

function renderProductSaved(product) {
  renderPage(`
    <div class="page-title">
      <h2>Product Saved</h2>
      <p>${product.name} is now available for stock receiving and sales setup.</p>
    </div>

    <div class="message success">Product record saved successfully.</div>

    <div class="form-column panel">
      <button onclick="renderAddProduct()">Add Another Product</button>
      <button onclick="navigate('dashboard')">Dashboard</button>
    </div>
  `);
}

async function addProduct() {
  const name = document.getElementById("name").value.trim();
  const category = document.getElementById("category").value;
  const baseUnit = document.getElementById("baseUnit").value.trim();
  const bulkUnit = document.getElementById("bulkUnit").value.trim();
  const unitsPerBulk = Number(document.getElementById("unitsPerBulk").value);
  const lowStockThreshold = Number(document.getElementById("lowStockThreshold").value);
  const duplicateProduct = state.products.some(
    (product) => product.name.toLowerCase() === name.toLowerCase()
  );

  if (!name) {
    renderAddProduct("Enter the product name before saving.");
    return;
  }

  if (duplicateProduct) {
    renderAddProduct("A product with this name already exists.");
    return;
  }

  if (!baseUnit) {
    renderAddProduct("Choose the base unit used for single-item stock counts.");
    return;
  }

  if (!bulkUnit) {
    renderAddProduct("Choose the bulk unit used when receiving grouped stock.");
    return;
  }

  if (!Number.isInteger(unitsPerBulk) || unitsPerBulk <= 0) {
    renderAddProduct("Units per bulk must be a whole number greater than zero.");
    return;
  }

  if (!Number.isInteger(lowStockThreshold) || lowStockThreshold < 0) {
    renderAddProduct("Reorder level must be a whole number of base units.");
    return;
  }

  const product = {
    id: createNewProductId(),
    name,
    category,
    baseUnit,
    bulkUnit,
    unitsPerBulk,
    lowStockThreshold,
    quantity: 0
  };

  try {
    setAddProductProcessing(true);
    await withTimeout(
      saveProductToCloud(product),
      CLOUD_SAVE_TIMEOUT_MS,
      "Firestore is taking too long to create this product. Check your internet connection, Firebase config, and Firestore rules before trying again."
    );
  } catch (error) {
    setAddProductProcessing(false);
    logAppError("Product save failed", error);
    renderAddProduct(toUserMessage(error, "Unable to save product to Firestore. Check your connection and try again."));
    return;
  }

  if (!state.products.some((item) => item.id === product.id)) {
    state.products.push(product);
    saveState();
  }

  renderProductSaved(product);
}

function formatStock(product) {
  const fullBulk = Math.floor(product.quantity / product.unitsPerBulk);
  const remainder = product.quantity % product.unitsPerBulk;

  return `${fullBulk} ${product.bulkUnit}(s) and ${remainder} ${product.baseUnit}(s)`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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

  return Promise.race([
    promise.finally(() => clearTimeout(timeoutId)),
    timeout
  ]);
}

const globalWindow = /** @type {any} */ (window);
globalWindow.renderAddProduct = renderAddProduct;
globalWindow.addProduct = addProduct;
globalWindow.formatStock = formatStock;
globalWindow.openPackagingReview = openPackagingReview;
globalWindow.backToProducts = backToProducts;
globalWindow.updatePackagingReviewPreview = updatePackagingReviewPreview;
globalWindow.savePackagingReview = savePackagingReview;
