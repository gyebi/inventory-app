"use strict";

const { assertCoordinatorCaller, readCoordinatorFence } = require("./coordinatedComponentFence");

// The browser legacy checkout predates callable sales.  This small adapter is
// intentionally *not* a batch ledger: it retains the legacy product quantity
// and cost model, but gives a coordinator an idempotent, server-owned write.
const crypto = require("node:crypto");
const { createSaleTaxHelpers } = require("./saleTaxHelpers");
const { approvedLegacyUnitPricePesewas, approvedOpeningUnitPricePesewas, matchesVerifiedOpeningSetup } = require("./legacyPriceRules");
const { paymentLabel, validatePaymentDetails } = require("./paymentDetails");
const { deriveLegacyInventorySources, isSupersededHistoricalAllocation } = require("../shared/legacyInventoryProvenance.cjs");

function createCoordinatedLegacySaleService({ db, FieldValue, HttpsError, now = () => new Date() }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
  const { normalizedTax, calculateTax, legacyTax } = createSaleTaxHelpers({
    fail,
    add: (a, b, field) => { if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || b > Number.MAX_SAFE_INTEGER - a) fail("failed-precondition", `${field} exceeds supported precision.`); return a + b; },
    multiply: (a, b, field) => { if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0 || (a && b > Math.floor(Number.MAX_SAFE_INTEGER / a))) fail("failed-precondition", `${field} exceeds supported precision.`); return a * b; }
  });
  const payment = new Set(["cash", "mobile_money", "cash_mobile_money", "card"]);
  const legacyPaymentLabel = paymentLabel;
  const validKey = (key) => typeof key === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{15,127}$/.test(key);

  function input(data, committing = false) {
    const allowed = new Set(["idempotencyKey", "items", "paymentMethod", "payment", "expectedQuoteFingerprint"]);
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !allowed.has(key))) fail("invalid-argument", "Invalid legacy sale request.");
    if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > 20) fail("invalid-argument", "A sale must contain 1 to 20 lines.");
    if (!payment.has(data.paymentMethod)) fail("invalid-argument", "Choose a supported payment method.");
    if (committing && !validKey(data.idempotencyKey)) fail("invalid-argument", "A stable sale identity is required.");
    if (committing && !/^[a-f0-9]{64}$/.test(data.expectedQuoteFingerprint || "")) fail("failed-precondition", "Review the current legacy quote before completing this sale.");
    const lines = data.items.map((line) => {
      if (!line || typeof line !== "object" || Array.isArray(line) || Object.keys(line).some((key) => !["productId", "quantity", "unit"].includes(key))) fail("invalid-argument", "Invalid legacy sale line.");
      if (typeof line.productId !== "string" || !line.productId || line.productId.length > 128 || line.productId.includes("/")) fail("invalid-argument", "Invalid product ID.");
      if (!Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > 1000000 || !["base", "bulk"].includes(line.unit)) fail("invalid-argument", "Invalid sale quantity or unit.");
      return { productId: line.productId, quantity: line.quantity, unit: line.unit };
    });
    const duplicates = new Set();
    lines.forEach((line) => { const key = `${line.productId}\0${line.unit}`; if (duplicates.has(key)) fail("invalid-argument", "Combine duplicate product and unit lines."); duplicates.add(key); });
    return { idempotencyKey: data.idempotencyKey || "", items: lines, paymentMethod: data.paymentMethod, payment: data.payment, expectedQuoteFingerprint: data.expectedQuoteFingerprint || "" };
  }
  function actor(profile, uid) { return { uid, fullName: profile.fullName || profile.displayName || profile.username || uid, username: profile.username || "", role: profile.role }; }
  function quoteFingerprint(paymentMethod, items, tax) { return hash(JSON.stringify({ paymentMethod, items, tax })); }
  async function legacyBatches(transaction, productId, product) {
    // This is the existing legacy reconstruction model (receipts/opening
    // balances less recorded allocations), not an authoritative batch ledger.
    const [receipts, sales, adjustments, opening, reconciliation, openingSetup, receiptRequests] = await Promise.all([
      transaction.get(db.collection("stockReceipts").where("productId", "==", productId)),
      transaction.get(db.collection("sales")),
      transaction.get(db.collection("stockAdjustments").where("productId", "==", productId)),
      transaction.get(db.collection("openingStockBalances").doc(productId)),
      transaction.get(db.collection("openingStockReconciliations").doc(productId)),
      transaction.get(db.collection("openingStockProducts").doc(productId)),
      transaction.get(db.collection("openingStockReceiptRequests").where("productId", "==", productId))
    ]);
    const sources = deriveLegacyInventorySources({
      productId,
      receipts: receipts.docs.map((entry) => ({ id: entry.ref.path.split("/").pop(), ...(entry.data() || {}) })),
      openingBalance: opening.exists ? opening.data() : null,
      reconciliation: reconciliation.exists ? reconciliation.data() : null,
      openingSetup: openingSetup.exists ? openingSetup.data() : null,
      receiptRequests: receiptRequests.docs.map((entry) => ({ id: entry.ref.path.split("/").pop(), ...(entry.data() || {}) }))
    });
    if (sources.issues.length) fail("failed-precondition", "Reconciled inventory provenance needs review before checkout.");
    const batches = new Map();
    sources.activeReceipts.forEach((value) => { if (value.batchId) batches.set(value.batchId, { id: value.batchId, quantity: Number(value.quantityReceived || 0), expiryDate: value.expiryDate || "", receivedAt: value.receivedAt || "", costStatus: value.costStatus, unitCost: Number(value.unitCost || 0) }); });
    sources.openingBatches.forEach((entry) => { if (entry?.id) batches.set(entry.id, { id: entry.id, quantity: Number(entry.baseQuantity || 0), expiryDate: "", receivedAt: "", costStatus: "unknown", unitCost: null }); });
    if (!batches.size && Number(product.quantity || 0) > 0) batches.set(`cloud_initial_${productId}`, { id: `cloud_initial_${productId}`, quantity: Number(product.quantity || 0), expiryDate: "", receivedAt: "", costStatus: "known", unitCost: Number(product.costPrice || 0) });
    const historicalBatchIds = new Set(sources.historicalReceipts.map((entry) => entry.batchId));
    const deduct = (allocation, movement) => {
      if (historicalBatchIds.has(allocation?.batchId)) {
        const audit = reconciliation.exists ? reconciliation.data() : null;
        if (isSupersededHistoricalAllocation(movement, audit)) return;
        fail("failed-precondition", "An allocation against superseded stock is later than, or cannot be placed before, the confirmed count. Review its history before continuing.");
      }
      const batch = batches.get(allocation?.batchId); if (batch) batch.quantity -= Number(allocation.quantity ?? allocation.baseQuantity ?? 0);
    };
    sales.docs.forEach((entry) => {
      const movement = entry.data() || {};
      (movement.items || []).forEach((item) =>
        (item.batchAllocations || []).forEach((allocation) =>
          deduct(allocation, movement)));
    });
    adjustments.docs.forEach((entry) => { const value = entry.data() || {}; if (value.effectDirection !== "increase") (value.batchAllocations || []).forEach((allocation) => deduct(allocation, value)); });
    const values = [...batches.values()];
    if (values.some((batch) => !Number.isFinite(batch.quantity) || batch.quantity < 0)) fail("failed-precondition", "Existing legacy receipt allocations cannot be reconciled. Repair the affected history before checkout.");
    return values;
  }
  function allocateLegacy(batches, quantity) {
    let remaining = quantity;
    const allocations = [];
    for (const batch of batches.slice().filter((batch) => batch.quantity > 0).sort((a, b) => String(a.expiryDate || "9999-12-31").localeCompare(String(b.expiryDate || "9999-12-31")) || String(a.receivedAt).localeCompare(String(b.receivedAt)))) {
      const taken = Math.min(batch.quantity, remaining);
      if (taken > 0) { batch.quantity -= taken; remaining -= taken; allocations.push({ batchId: batch.id, quantity: taken, expiryDate: batch.expiryDate || "" }); }
      if (!remaining) break;
    }
    if (remaining) fail("failed-precondition", "Not enough sellable stock is available in reconciled legacy batches.");
    return allocations;
  }
  async function prepare(transaction, uid, request) {
    const [profileDoc, modeDoc, taxDoc] = await Promise.all([transaction.get(db.collection("users").doc(uid)), transaction.get(db.collection("settings").doc("secureSales")), transaction.get(db.collection("settings").doc("tax"))]);
    const profile = profileDoc.exists ? profileDoc.data() : null;
    if (!profile || !["admin", "sales"].includes(profile.role) || profile.active === false || profile.isActive === false) fail("permission-denied", "This staff account cannot create sales.");
    if (modeDoc.exists && modeDoc.data()?.enabled === true) fail("failed-precondition", "Secure inventory mode is enabled; legacy checkout is unavailable.");
    if (!taxDoc.exists) fail("failed-precondition", "Business tax settings must be saved first.");
    const products = new Map();
    for (const productId of new Set(request.items.map((line) => line.productId))) {
      const snap = await transaction.get(db.collection("products").doc(productId));
      if (!snap.exists) fail("not-found", `Product ${productId} was not found.`);
      const product = snap.data() || {};
      if (product.active === false || product.isActive === false || Number(product.inventorySchemaVersion) === 2) fail("failed-precondition", "This product is not eligible for verified legacy checkout.");
      // Opening and provisional lines must use their established callables.
      const [opening, provisional] = await Promise.all([transaction.get(db.collection("openingStockProducts").doc(productId)), transaction.get(db.collection("provisionalOpeningStockProducts").doc(productId))]);
      const openingSetup = opening.exists ? opening.data() || {} : null;
      if (openingSetup?.status === "unverified" || (provisional.exists && provisional.data()?.status === "needs_review")) fail("failed-precondition", "This product must use its opening-stock checkout path.");
      if (openingSetup?.status === "verified" && !matchesVerifiedOpeningSetup(product, openingSetup)) {
        fail("failed-precondition", "Verified Opening Stock setup differs from the catalog. Reconcile it before checkout.");
      }
      products.set(productId, { ref: snap.ref, product, openingSetup, batches: await legacyBatches(transaction, productId, product) });
    }
    let subtotalPesewas = 0;
    const demand = new Map();
    let totalCostPesewas = 0; let hasUnknownAllocatedCost = false;
    const items = request.items.map((line) => {
      const entry = products.get(line.productId); const { product } = entry;
      if (line.unit === "bulk" && product.bulkEnabled === false) fail("failed-precondition", "This product is approved for individual-unit sales only.");
      const unitsPerBulk = Number.isSafeInteger(product.unitsPerBulk) && product.unitsPerBulk > 0 ? product.unitsPerBulk : 1;
      const unitPricePesewas = approvedLegacyUnitPricePesewas(product, line.unit);
      if (!unitPricePesewas) fail("failed-precondition", `A current approved ${line.unit === "base" ? "Single" : "Bulk"} selling price is required before checkout.`);
      if (entry.openingSetup?.status === "verified" && unitPricePesewas !== approvedOpeningUnitPricePesewas(entry.openingSetup, line.unit)) {
        fail("failed-precondition", "Verified Opening Stock price differs from the approved setup. Reconcile it before checkout.");
      }
      const baseQuantity = line.unit === "bulk" ? line.quantity * unitsPerBulk : line.quantity;
      const unitCost = line.unit === "base" ? Number(product.costPrice || 0) : Number(product.bulkCostPrice ?? (Number(product.costPrice || 0) * unitsPerBulk));
      const lineTotalPesewas = unitPricePesewas * line.quantity;
      subtotalPesewas += lineTotalPesewas;
      demand.set(line.productId, (demand.get(line.productId) || 0) + baseQuantity);
      const batchAllocations = allocateLegacy(entry.batches, baseQuantity);
      if (batchAllocations.some((allocation) => { const batch = entry.batches.find((candidate) => candidate.id === allocation.batchId); return batch?.costStatus === "unknown" || batch?.unitCost === null; })) hasUnknownAllocatedCost = true;
      totalCostPesewas += Math.round(unitCost * 100) * line.quantity;
      return { productId: line.productId, name: String(product.name || line.productId), productNameSnapshot: String(product.name || line.productId), quantity: line.quantity, saleUnit: line.unit, unit: String(line.unit === "base" ? product.baseUnit || "base unit" : product.bulkUnit || "bulk unit"), unitsPerBulk, baseQuantity, actualQtySold: baseQuantity, unitPricePesewas, unitPrice: unitPricePesewas / 100, lineTotalPesewas, total: lineTotalPesewas / 100, batchAllocations };
    });
    for (const [productId, baseQuantity] of demand) if (Number(products.get(productId).product.quantity || 0) < baseQuantity) fail("failed-precondition", `Not enough stock for ${products.get(productId).product.name || productId}.`);
    const tax = calculateTax(subtotalPesewas, normalizedTax(taxDoc.data()));
    return { profile, products, items, demand, tax, profit: hasUnknownAllocatedCost ? null : (tax.netAmountPesewas - totalCostPesewas) / 100, costStatus: hasUnknownAllocatedCost ? "unknown" : "known", quoteFingerprint: quoteFingerprint(request.paymentMethod, items, tax) };
  }
  async function quoteLegacySale(request) {
    const uid = request.auth?.uid; if (!uid) fail("unauthenticated", "Sign in before completing a sale.");
    const parsed = input(request.data);
    return db.runTransaction(async (transaction) => { const quote = await prepare(transaction, uid, parsed); return { quoteFingerprint: quote.quoteFingerprint, sale: { committed: false, currency: "GHS", paymentMethod: legacyPaymentLabel(parsed.paymentMethod), createdBy: actor(quote.profile, uid), items: quote.items, subtotalPesewas: quote.tax.subtotalPesewas, subtotalAmount: quote.tax.subtotalPesewas / 100, netAmountPesewas: quote.tax.netAmountPesewas, netAmount: quote.tax.netAmountPesewas / 100, grossAmountPesewas: quote.tax.grossAmountPesewas, grossAmount: quote.tax.grossAmountPesewas / 100, totalAmountPesewas: quote.tax.totalAmountPesewas, totalAmount: quote.tax.totalAmountPesewas / 100, pricingBasis: quote.tax.pricingBasis, taxBreakdown: legacyTax(quote.tax), taxSettingsSnapshot: quote.tax } }; });
  }
  async function submitLegacySale(request) {
    const uid = request.auth?.uid; if (!uid) fail("unauthenticated", "Sign in before completing a sale.");
    const parsed = input(request.data, true); const requestHash = hash(`${uid}\0${parsed.idempotencyKey}`); const requestRef = db.collection("legacySaleRequests").doc(requestHash); const saleRef = db.collection("sales").doc(`LEG-${requestHash.slice(0, 24)}`); const intent = hash(JSON.stringify(parsed));
    assertCoordinatorCaller(request, parsed.idempotencyKey, fail);
    return db.runTransaction(async (transaction) => {
      await readCoordinatorFence({ transaction, db, request, uid, type: "legacy", key: parsed.idempotencyKey, quoteFingerprint: parsed.expectedQuoteFingerprint, fail });
      const existing = await transaction.get(requestRef);
      if (existing.exists) { const saved = existing.data() || {}; if (saved.uid !== uid || saved.intent !== intent || !saved.response) fail("already-exists", "This stable sale identity was already used with a different intent."); return saved.response; }
      // Read the deterministic sale before writes too: recovery remains safe if
      // an older request registry was pruned after its durable sale was kept.
      const existingSale = await transaction.get(saleRef);
      if (existingSale.exists) fail("already-exists", "A prior legacy sale uses this stable sale identity; do not submit a different intent.");
      const quote = await prepare(transaction, uid, parsed);
      if (quote.quoteFingerprint !== parsed.expectedQuoteFingerprint) fail("failed-precondition", "Prices, taxes, or stock changed before this sale was submitted. Review the refreshed quote.");
      const committedAt = now().toISOString(); const createdBy = actor(quote.profile, uid);
      const paymentDetails = validatePaymentDetails({ method: parsed.paymentMethod, payment: parsed.payment, totalAmountPesewas: quote.tax.totalAmountPesewas, fail, allowLegacyOmission: true });
      quote.demand.forEach((baseQuantity, productId) => transaction.update(quote.products.get(productId).ref, { quantity: Number(quote.products.get(productId).product.quantity || 0) - baseQuantity, updatedAt: FieldValue.serverTimestamp(), updatedBy: uid }));
      const sale = { id: saleRef.id, schemaVersion: 1, inventorySchemaVersion: 1, legacyCoordinator: true, costStatus: quote.costStatus, profit: quote.profit, currency: "GHS", paymentMethod: legacyPaymentLabel(parsed.paymentMethod), ...(paymentDetails ? { payment: paymentDetails } : {}), createdBy, user: createdBy.fullName, items: quote.items, productId: quote.items.length === 1 ? quote.items[0].productId : null, product: quote.items.length === 1 ? quote.items[0].name : "Multiple Items", qty: quote.items.length === 1 ? quote.items[0].quantity : quote.items.length, saleUnit: quote.items.length === 1 ? quote.items[0].unit : "items", saleUnitType: quote.items.length === 1 ? quote.items[0].saleUnit : "mixed", actualQtySold: quote.items.reduce((sum, item) => sum + item.baseQuantity, 0), subtotalPesewas: quote.tax.subtotalPesewas, subtotalAmount: quote.tax.subtotalPesewas / 100, netAmountPesewas: quote.tax.netAmountPesewas, netAmount: quote.tax.netAmountPesewas / 100, grossAmountPesewas: quote.tax.grossAmountPesewas, grossAmount: quote.tax.grossAmountPesewas / 100, totalAmountPesewas: quote.tax.totalAmountPesewas, totalAmount: quote.tax.totalAmountPesewas / 100, pricingBasis: quote.tax.pricingBasis, pricingCalculationVersion: quote.tax.pricingCalculationVersion, taxBreakdown: legacyTax(quote.tax), taxSettingsSnapshot: quote.tax, quoteFingerprint: quote.quoteFingerprint, createdAt: committedAt, committedAt, syncStatus: "synced", cloudSyncedAt: committedAt };
      const response = { committed: true, saleId: saleRef.id, sale }; transaction.set(saleRef, { ...sale, serverCreatedAt: FieldValue.serverTimestamp(), idempotencyKeyHash: requestHash }); transaction.set(requestRef, { schemaVersion: 1, uid, intent, saleId: saleRef.id, response, createdAt: committedAt, serverCreatedAt: FieldValue.serverTimestamp() }); return response;
    });
  }
  return { quoteLegacySale, submitLegacySale };
}
module.exports = { createCoordinatedLegacySaleService };
