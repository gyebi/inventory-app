"use strict";

// A coordinator is a durable recovery record, never an accounting sale.  Each
// component keeps the sale ID/idempotency semantics of its established path.
const crypto = require("node:crypto");
const { validatePaymentDetails } = require("./paymentDetails");

const PROTOCOL_VERSION = 1;
const CAPABILITY = "coordinated-basket-receipt/v1";
const GROUP_ORDER = ["legacy", "opening", "provisional"];

function createBasketCoordinatorService({ db, FieldValue, HttpsError, legacyService, openingStockService }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
  const saleIdFor = (uid, type, key) => {
    const h = hash(`${uid}\0${key}`);
    return type === "legacy" ? `LEG-${h.slice(0, 24)}` : type === "opening" ? `OSL-${h.slice(0, 24)}` : `POSL-${h.slice(0, 24)}`;
  };
  const requireAuth = (request) => { const uid = request.auth?.uid; if (!uid) fail("unauthenticated", "Sign in before using the coordinated basket."); return uid; };
  const attemptId = (value) => { if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(value)) fail("invalid-argument", "A stable coordinated basket ID is required."); return value; };
  const payment = (value) => { if (!["cash", "mobile_money", "cash_mobile_money", "card"].includes(value)) fail("invalid-argument", "Choose a supported payment method."); return value; };
  const clientInput = (data, { requireAttempt = false, requireVersion = false, minimumItems = 2 } = {}) => {
    const permitted = new Set(["protocolVersion", "attemptId", "version", "items", "paymentMethod", "payment"]);
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !permitted.has(key))) fail("invalid-argument", "Invalid coordinated basket request.");
    if (data.protocolVersion !== PROTOCOL_VERSION) fail("failed-precondition", "This POS needs a refresh before coordinated checkout can continue.");
    if (requireAttempt) attemptId(data.attemptId);
    if (requireVersion && (!Number.isSafeInteger(data.version) || data.version < 1)) fail("invalid-argument", "A coordinated basket version is required.");
    if (!Array.isArray(data.items) || data.items.length < minimumItems || data.items.length > 60) fail("invalid-argument", minimumItems === 1 ? "A basket must contain 1 to 60 lines." : "A coordinated basket must contain 2 to 60 lines.");
    const seen = new Set();
    const items = data.items.map((raw, index) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((key) => !["productId", "quantity", "unit", "details", "expectedRevision"].includes(key))) fail("invalid-argument", "Invalid coordinated basket line.");
      if (typeof raw.productId !== "string" || !raw.productId || raw.productId.includes("/") || !Number.isSafeInteger(raw.quantity) || raw.quantity < 1 || raw.quantity > 1000000 || !["base", "bulk"].includes(raw.unit)) fail("invalid-argument", "Invalid coordinated basket quantity or unit.");
      const duplicate = `${raw.productId}\0${raw.unit}`;
      if (seen.has(duplicate)) fail("invalid-argument", "Combine duplicate product and unit lines before checkout.");
      seen.add(duplicate);
      return { productId: raw.productId, quantity: raw.quantity, unit: raw.unit, originalIndex: index, ...(raw.details ? { details: raw.details } : {}), ...(raw.expectedRevision !== undefined ? { expectedRevision: raw.expectedRevision } : {}) };
    });
    return { attemptId: data.attemptId, version: data.version, paymentMethod: payment(data.paymentMethod), payment: data.payment, items };
  };
  async function activeSeller(uid) {
    const profile = await db.collection("users").doc(uid).get(); const value = profile.exists ? profile.data() : null;
    if (!value || !["admin", "sales"].includes(value.role) || value.active === false || value.isActive === false) fail("permission-denied", "This staff account cannot create sales.");
  }
  async function classify(uid, items, { allowSecureRoute = false } = {}) {
    await activeSeller(uid);
    const mode = await db.collection("settings").doc("secureSales").get();
    if (mode.exists && mode.data()?.enabled === true) {
      if (allowSecureRoute) return null;
      fail("failed-precondition", "Secure inventory mode does not support legacy coordinated baskets. Refresh and use secure checkout; no fallback was submitted.");
    }
    const groups = { legacy: [], opening: [], provisional: [] };
    for (const line of items) {
      const [product, opening, provisional] = await Promise.all([db.collection("products").doc(line.productId).get(), db.collection("openingStockProducts").doc(line.productId).get(), db.collection("provisionalOpeningStockProducts").doc(line.productId).get()]);
      if (!product.exists) fail("not-found", "A product in this basket is no longer available. Refresh inventory and review the basket again.");
      if (Number(product.data()?.inventorySchemaVersion) === 2) fail("failed-precondition", "Authoritative v2 products remain restricted to secure checkout.");
      const provisionalPending = provisional.exists && provisional.data()?.status === "needs_review";
      const openingUncounted = opening.exists && opening.data()?.status === "unverified";
      // A first provisional sale deliberately has no server record yet. Its
      // entered details are not a stock classification: quoteProvisionalSale
      // still proves zero-stock/no-history eligibility from server documents.
      // They do tell the coordinator which established callable must validate
      // this line instead of sending a zero-price product to legacy checkout.
      const requestsProvisional = line.details !== undefined || line.expectedRevision !== undefined;
      if (provisionalPending && openingUncounted) fail("failed-precondition", "A product in this basket has incomplete checkout setup. Refresh inventory and ask a manager to review it before continuing.");
      if (requestsProvisional && openingUncounted) fail("failed-precondition", "This product now has approved opening-stock setup. Refresh the basket before continuing.");
      if (provisionalPending || requestsProvisional) groups.provisional.push(line);
      else if (openingUncounted) groups.opening.push(line);
      else groups.legacy.push(line);
    }
    return GROUP_ORDER.filter((type) => groups[type].length).map((type) => ({ type, items: groups[type] }));
  }
  function quoteRequest(type, group, paymentMethod) {
    if (type === "provisional") return { items: group.items.map((line) => ({ productId: line.productId, quantity: line.quantity, details: line.details, expectedRevision: line.expectedRevision })), paymentMethod };
    return { items: group.items.map((line) => ({ productId: line.productId, quantity: line.quantity, unit: line.unit })), paymentMethod };
  }
  const basketFingerprint = (parsed) => hash(JSON.stringify({ paymentMethod: parsed.paymentMethod, payment: parsed.payment, items: parsed.items.map(({ originalIndex, ...item }) => item) }));
  const sameJson = (left, right) => JSON.stringify(left || null) === JSON.stringify(right || null);
  const quotedTotalPesewas = (groups) => groups.reduce((total, group) => {
    const value = Number(group.quote?.sale?.totalAmountPesewas);
    if (!Number.isSafeInteger(value) || value < 0) fail("internal", "A component quote did not contain a valid payable total.");
    return total + value;
  }, 0);
  async function quoteOne(request, group, paymentMethod) {
    const nested = { auth: request.auth, data: quoteRequest(group.type, group, paymentMethod) };
    if (group.type === "legacy") return legacyService.quoteLegacySale(nested);
    if (group.type === "opening") return openingStockService.quoteSale(nested);
    return openingStockService.quoteProvisionalSale(nested);
  }
  function snapshot(sale) {
    // Data comes from Firestore after a component is committed, never from a
    // browser response. It deliberately excludes user credentials/contact data.
    return JSON.parse(JSON.stringify(sale));
  }
  function publicAttempt(record) {
    const groups = record.groups.map((group) => ({ type: group.type, status: group.status, quoteFingerprint: group.quoteFingerprint, saleId: group.saleId || null, sale: group.sale || null, items: group.items, itemCount: group.items.length, mayAuthorizeEnteredPrices: group.quote?.mayAuthorizeEnteredPrices === true }));
    const completed = record.groups.filter((group) => group.status === "completed");
    const sum = (key) => completed.reduce((total, group) => total + Number(group.sale?.[key] || 0), 0);
    const outstanding = record.groups.filter((group) => group.status !== "completed").reduce((total, group) => total + Number(group.quote?.sale?.totalAmount || 0), 0);
    const items = (Array.isArray(record.items) ? record.items : groups.flatMap((group) => group.items || []))
      .map((item, fallbackIndex) => ({ ...item, originalIndex: Number.isSafeInteger(item.originalIndex) ? item.originalIndex : fallbackIndex }))
      .sort((left, right) => left.originalIndex - right.originalIndex);
    return { capability: CAPABILITY, protocolVersion: PROTOCOL_VERSION, id: record.id, version: record.version, status: record.status, paymentMethod: record.paymentMethod, ...(record.payment ? { payment: record.payment } : {}), paymentStatus: record.payment ? "confirmed" : "quoted", items, groups, completedAmount: sum("totalAmount"), remainingAmount: outstanding, componentSaleIds: completed.map((group) => group.saleId), completedAt: record.completedAt || null, canCancel: record.status === "ready" && !record.submissionStartedAt && groups.every((group) => group.status === "pending") };
  }
  async function quoteCoordinatedBasket(request) {
    const uid = requireAuth(request); const parsed = clientInput(request.data, { requireAttempt: true }); const ref = db.collection("purchaseAttempts").doc(`${uid}_${parsed.attemptId}`);
    const existing = await ref.get();
    if (existing.exists) {
      let record = existing.data() || {};
      if (record.uid !== uid) fail("permission-denied", "This purchase attempt belongs to another cashier.");
      record = await resolveSavedComponents(uid, ref, record);
      if (["completed", "cancelled"].includes(record.status) || record.groups.some((group) => ["submitting", "uncertain"].includes(group.status))) return publicAttempt(record);
      if (record.payment && record.groups.some((group) => group.status === "completed") && record.basketFingerprint !== basketFingerprint(parsed)) {
        fail("failed-precondition", "A component has already been saved. Its payment details are locked; resume the exact saved basket.");
      }
      // Quotes are versioned rather than overwritten. This branch is reachable
      // only before an unfinished component was submitted, so no uncertain
      // intent can be replaced. Completed component snapshots are immutable.
      const currentGroups = await classify(uid, parsed.items);
      if (currentGroups.length !== record.groups.length || currentGroups.some((group) => !record.groups.some((saved) => saved.type === group.type))) {
        fail("failed-precondition", "Eligibility changed the unfinished group structure. Resolve or restart only after support has reviewed this saved attempt.");
      }
      const nextGroups = [];
      for (const group of currentGroups) {
        const saved = record.groups.find((entry) => entry.type === group.type);
        if (saved?.status === "completed") { nextGroups.push(saved); continue; }
        nextGroups.push({ ...group, quote: await quoteOne(request, group, parsed.paymentMethod) });
      }
      const changed = nextGroups.some((group) => {
        const prior = record.groups.find((entry) => entry.type === group.type);
        return prior?.quoteFingerprint !== (group.quote?.quoteFingerprint || prior?.quoteFingerprint);
      });
      // Older POS builds use this quote call to save the entered payment just
      // before submitting. Keep that migration path, but make the saved,
      // normalized value (not the browser payload) the only submission source.
      const confirmedPayment = parsed.payment === undefined ? record.payment : validatePaymentDetails({ method: parsed.paymentMethod, payment: parsed.payment, totalAmountPesewas: quotedTotalPesewas(nextGroups), fail, allowLegacyOmission: true });
      if (!changed) {
        if (parsed.payment !== undefined && (!sameJson(record.payment, confirmedPayment) || record.paymentMethod !== parsed.paymentMethod)) {
          if (record.submissionStartedAt || record.groups.some((group) => group.status === "completed")) fail("failed-precondition", "Payment is already locked by this saved checkout. Resume the exact saved purchase.");
          record.paymentMethod = parsed.paymentMethod; record.payment = confirmedPayment; record.confirmedAt = new Date().toISOString();
          await ref.set({ paymentMethod: record.paymentMethod, payment: record.payment, confirmedAt: record.confirmedAt, serverConfirmedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        }
        return publicAttempt(record);
      }
      const nextVersion = record.version + 1;
      const groups = nextGroups.map((group, index) => {
        if (group.status === "completed") return group;
        return { type: group.type, items: group.items, quote: group.quote, quoteFingerprint: group.quote.quoteFingerprint, stableSaleKey: `basket-${parsed.attemptId}-v${nextVersion}-${index}-${group.type}`, intentFingerprint: hash(JSON.stringify({ type: group.type, paymentMethod: parsed.paymentMethod, items: group.items, quoteFingerprint: group.quote.quoteFingerprint })), status: "pending", saleId: null };
      });
      const paymentDetails = confirmedPayment;
      record = { ...record, version: nextVersion, basketFingerprint: basketFingerprint(parsed), paymentMethod: parsed.paymentMethod, ...(paymentDetails ? { payment: paymentDetails, confirmedAt: new Date().toISOString() } : {}), status: groups.some((group) => group.status === "completed") ? "partial" : "ready", items: parsed.items, groups, history: [...(record.history || []), { version: nextVersion, quotedAt: new Date().toISOString(), replacesVersion: record.version, groupQuoteFingerprints: groups.map((group) => group.quoteFingerprint || null) }] };
      await ref.set({ version: record.version, basketFingerprint: record.basketFingerprint, paymentMethod: record.paymentMethod, ...(paymentDetails ? { payment: paymentDetails, confirmedAt: record.confirmedAt, serverConfirmedAt: FieldValue.serverTimestamp() } : {}), status: record.status, items: record.items, groups: record.groups, history: record.history, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return publicAttempt(record);
    }
    const groups = await classify(uid, parsed.items);
    // Classification may change between the browser's routing preflight and
    // this call.  Before an attempt exists, return the newly authoritative
    // ordinary quote rather than creating a coordinator or asking the browser
    // to retry a generic 400. Existing attempts remain fenced above.
    if (groups.length < 2) {
      const group = groups[0];
      return { capability: CAPABILITY, protocolVersion: PROTOCOL_VERSION, route: group.type, quote: await quoteOne(request, group, parsed.paymentMethod) };
    }
    const quoted = [];
    for (const group of groups) quoted.push({ ...group, quote: await quoteOne(request, group, parsed.paymentMethod) }); // preflight every group before creating/submitting any
    const paymentDetails = validatePaymentDetails({ method: parsed.paymentMethod, payment: parsed.payment, totalAmountPesewas: quotedTotalPesewas(quoted), fail, allowLegacyOmission: true });
    const created = { schemaVersion: 2, protocolVersion: PROTOCOL_VERSION, capability: CAPABILITY, id: parsed.attemptId, uid, basketFingerprint: basketFingerprint(parsed), paymentMethod: parsed.paymentMethod, ...(paymentDetails ? { payment: paymentDetails, confirmedAt: new Date().toISOString() } : {}), status: "ready", version: 1, items: parsed.items, groups: quoted.map((group, index) => ({ type: group.type, items: group.items, quote: group.quote, quoteFingerprint: group.quote.quoteFingerprint, stableSaleKey: `basket-${parsed.attemptId}-v1-${index}-${group.type}`, intentFingerprint: hash(JSON.stringify({ type: group.type, paymentMethod: parsed.paymentMethod, items: group.items, quoteFingerprint: group.quote.quoteFingerprint })), status: "pending", saleId: null })), history: [{ version: 1, quotedAt: new Date().toISOString(), groupQuoteFingerprints: quoted.map((group) => group.quote.quoteFingerprint) }], createdAt: new Date().toISOString(), serverCreatedAt: FieldValue.serverTimestamp() };
    await db.runTransaction(async (transaction) => { const current = await transaction.get(ref); if (current.exists) return; transaction.set(ref, created); });
    const saved = await ref.get(); return publicAttempt(saved.data());
  }
  // This is a read-only routing preflight.  The browser must not infer a
  // route from listener state: approval/count changes can make that state
  // stale between adding an item and reviewing the basket.
  async function quoteBasketCheckout(request) {
    const uid = requireAuth(request);
    const parsed = clientInput(request.data, { minimumItems: 1 });
    const groups = await classify(uid, parsed.items, { allowSecureRoute: true });
    if (groups === null) return { capability: CAPABILITY, protocolVersion: PROTOCOL_VERSION, route: "secure" };
    if (groups.length > 1) return { capability: CAPABILITY, protocolVersion: PROTOCOL_VERSION, route: "coordinated", groups: groups.map((group) => ({ type: group.type, itemCount: group.items.length })) };
    const group = groups[0];
    // Quote the selected ordinary path here, from the same authoritative
    // classification.  Nothing is persisted or deducted during review.
    return { capability: CAPABILITY, protocolVersion: PROTOCOL_VERSION, route: group.type, quote: await quoteOne(request, group, parsed.paymentMethod) };
  }
  function actionInput(data, { needsPayment = false } = {}) {
    const permitted = new Set(["protocolVersion", "attemptId", "version", "paymentMethod", "payment", "items"]);
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !permitted.has(key))) fail("invalid-argument", "Invalid saved-checkout action.");
    if (data.protocolVersion !== PROTOCOL_VERSION) fail("failed-precondition", "This saved checkout uses a different POS version. Refresh, recover the saved checkout, and do not create a replacement sale.");
    const id = attemptId(data.attemptId);
    if (!Number.isSafeInteger(data.version) || data.version < 1) fail("invalid-argument", "A saved checkout version is required.");
    if (needsPayment) return { attemptId: id, version: data.version, paymentMethod: payment(data.paymentMethod), payment: data.payment };
    return { attemptId: id, version: data.version };
  }
  function ownedRecord(record, uid, parsed) {
    if (record.uid !== uid) fail("permission-denied", "This purchase attempt belongs to another cashier.");
    if (record.version !== parsed.version) fail("failed-precondition", "This purchase changed in another tab. Refresh the saved attempt before continuing.");
    if (!Array.isArray(record.groups) || !record.groups.length || !record.groups.every((group) => group?.stableSaleKey && group?.quoteFingerprint && Array.isArray(group.items))) {
      fail("failed-precondition", "This saved checkout is from an incompatible recovery format. Refresh the POS and ask a manager to preserve the attempt ID before creating any replacement sale.");
    }
  }
  async function confirmCoordinatedBasket(request) {
    const uid = requireAuth(request); const parsed = actionInput(request.data, { needsPayment: true }); const ref = db.collection("purchaseAttempts").doc(`${uid}_${parsed.attemptId}`);
    return db.runTransaction(async (transaction) => {
      const doc = await transaction.get(ref);
      if (!doc.exists) fail("not-found", "This saved purchase attempt was not found. Recover it before creating a replacement sale.");
      const record = doc.data() || {}; ownedRecord(record, uid, parsed);
      if (record.status === "cancelled") fail("failed-precondition", "This saved checkout was cancelled before any sale was submitted. Start a new sale only after confirming no customer payment remains outstanding.");
      if (record.status === "completed") return publicAttempt(record);
      if (record.paymentMethod !== parsed.paymentMethod) fail("failed-precondition", "The saved quote uses a different payment method. Review the saved checkout again before confirming payment.");
      if (record.submissionStartedAt || record.groups.some((group) => group.status === "completed")) {
        if (!sameJson(record.payment, validatePaymentDetails({ method: parsed.paymentMethod, payment: parsed.payment, totalAmountPesewas: quotedTotalPesewas(record.groups), fail }))) fail("failed-precondition", "Payment is locked by a submitted component. Resume the exact saved checkout.");
        return publicAttempt(record);
      }
      const normalized = validatePaymentDetails({ method: record.paymentMethod, payment: parsed.payment, totalAmountPesewas: quotedTotalPesewas(record.groups), fail });
      record.payment = normalized; record.confirmedAt = new Date().toISOString();
      transaction.update(ref, { payment: normalized, confirmedAt: record.confirmedAt, serverConfirmedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      return publicAttempt(record);
    });
  }
  async function resolveSavedComponents(uid, ref, record) {
    let changed = false;
    for (const group of record.groups) {
      if (group.status === "completed") continue;
      const sale = await db.collection("sales").doc(saleIdFor(uid, group.type, group.stableSaleKey)).get();
      if (sale.exists) { group.status = "completed"; group.saleId = sale.id; group.sale = snapshot(sale.data()); group.completedAt = new Date().toISOString(); changed = true; }
    }
    if (changed) { record.status = record.groups.every((group) => group.status === "completed") ? "completed" : "partial"; if (record.status === "completed") record.completedAt = new Date().toISOString(); await ref.set({ groups: record.groups, status: record.status, completedAt: record.completedAt || null, resolvedAt: FieldValue.serverTimestamp() }, { merge: true }); }
    return record;
  }
  async function submitCoordinatedBasket(request) {
    const uid = requireAuth(request); const parsed = actionInput(request.data); const ref = db.collection("purchaseAttempts").doc(`${uid}_${parsed.attemptId}`);
    // The first transaction is the shared submit/cancel guard. A cancellation
    // that commits first makes submission impossible; a submission that commits
    // first permanently fences cancellation, including after a lost response.
    let record = await db.runTransaction(async (transaction) => {
      const doc = await transaction.get(ref);
      if (!doc.exists) fail("not-found", "This saved purchase attempt was not found. Recover it before creating a replacement sale.");
      const saved = doc.data() || {}; ownedRecord(saved, uid, parsed);
      if (saved.status === "cancelled") fail("failed-precondition", "This saved checkout was cancelled before any sale was submitted. Start a new sale only after confirming no customer payment remains outstanding.");
      if (saved.status === "completed") return saved;
      if (!saved.payment) fail("failed-precondition", "Payment confirmation was not saved for this checkout. Reopen Review & complete sale, confirm the payment again, then resume this exact saved checkout.");
      saved.status = "submitting"; saved.submissionStartedAt = saved.submissionStartedAt || new Date().toISOString();
      transaction.update(ref, { status: saved.status, submissionStartedAt: saved.submissionStartedAt, lastSubmissionAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      return saved;
    });
    record = await resolveSavedComponents(uid, ref, record); if (record.status === "completed") return publicAttempt(record);
    // One user confirmation processes every preflighted component in order.
    // Each persisted checkpoint makes a crash/lost response resumable without
    // turning the coordinator into an atomic accounting transaction.
    while (true) {
      const group = record.groups.find((entry) => entry.status !== "completed");
      if (!group) {
        record.status = "completed"; record.completedAt = new Date().toISOString();
        await ref.set({ groups: record.groups, status: record.status, completedAt: record.completedAt, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        return publicAttempt(record);
      }
      // Mark before calling the component: quote replacement is fenced while a
      // duplicate tab can safely overlap using the exact stable sale identity.
      group.status = "submitting";
      await ref.set({ groups: record.groups, lastSubmissionAt: FieldValue.serverTimestamp() }, { merge: true });
      const data = { ...quoteRequest(group.type, group, record.paymentMethod), idempotencyKey: group.stableSaleKey, expectedQuoteFingerprint: group.quoteFingerprint,
        ...(group.type === "provisional" && group.quote?.mayAuthorizeEnteredPrices === true ? { authorizeEnteredPrices: true } : {}) };
      try {
        const nested = { auth: request.auth, data }; const response = group.type === "legacy" ? await legacyService.submitLegacySale(nested) : group.type === "opening" ? await openingStockService.submitSale(nested) : await openingStockService.submitProvisionalSale(nested);
        const saved = await db.collection("sales").doc(response.saleId).get();
        if (!saved.exists) fail("internal", "The component sale did not persist. Its outcome is uncertain; retry the exact saved attempt.");
        group.status = "completed"; group.saleId = saved.id; group.sale = snapshot(saved.data()); group.completedAt = new Date().toISOString(); record.status = "partial";
        await ref.set({ groups: record.groups, status: record.status, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      } catch (error) {
        const code = String(error?.code || "").replace(/^functions\//, "");
        const uncertain = ["unavailable", "deadline-exceeded", "network-request-failed", "resource-exhausted", "internal", "unknown"].includes(code);
        // A validation/precondition rejection is a known non-commit and may
        // receive a fresh unfinished quote/version. A missing response is not.
        group.status = uncertain ? "uncertain" : "pending";
        record.status = uncertain ? "uncertain" : (record.groups.some((entry) => entry.status === "completed") ? "partial" : "ready");
        group.lastError = String(error?.message || "Component submission failed").slice(0, 300);
        await ref.set({ groups: record.groups, status: record.status, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        throw error;
      }
    }
  }
  async function cancelCoordinatedBasket(request) {
    const uid = requireAuth(request); await activeSeller(uid); const parsed = actionInput(request.data); const ref = db.collection("purchaseAttempts").doc(`${uid}_${parsed.attemptId}`); const cancellationRef = db.collection("purchaseAttemptCancellations").doc(`${uid}_${parsed.attemptId}`);
    return db.runTransaction(async (transaction) => {
      const doc = await transaction.get(ref);
      if (!doc.exists) fail("not-found", "This saved purchase attempt was not found. Recover it before creating a replacement sale.");
      const record = doc.data() || {}; ownedRecord(record, uid, parsed);
      if (record.status === "cancelled") return publicAttempt(record);
      if (record.status !== "ready" || record.submissionStartedAt || record.groups.some((group) => group.status !== "pending")) {
        fail("failed-precondition", "This checkout has started or has an uncertain outcome and cannot be cancelled. Resume the exact saved checkout; do not create a replacement sale.");
      }
      const cancelledAt = new Date().toISOString();
      const cancellation = { schemaVersion: 1, attemptId: record.id, uid, version: record.version, status: "cancelled", paymentMethod: record.paymentMethod, ...(record.payment ? { payment: record.payment } : {}), items: record.items || record.groups.flatMap((group) => group.items || []), cancelledAt, cancellationReason: "cashier_cancelled_before_submission" };
      record.status = "cancelled"; record.cancelledAt = cancelledAt; record.cancellationId = cancellationRef.id;
      transaction.update(ref, { status: record.status, cancelledAt, cancellationId: cancellationRef.id, cancellationReason: cancellation.cancellationReason, history: [...(record.history || []), { cancelledAt, action: "cancelled" }], updatedAt: FieldValue.serverTimestamp() });
      transaction.set(cancellationRef, { ...cancellation, serverCancelledAt: FieldValue.serverTimestamp() });
      return publicAttempt(record);
    });
  }
  async function getCoordinatedBasketAttempts(request) {
    const uid = requireAuth(request); await activeSeller(uid); const result = await db.collection("purchaseAttempts").where("uid", "==", uid).where("status", "in", ["ready", "submitting", "partial", "uncertain"]).limit(20).get(); return { capability: CAPABILITY, protocolVersion: PROTOCOL_VERSION, attempts: result.docs.map((doc) => publicAttempt(doc.data())) };
  }
  return { quoteBasketCheckout, quoteCoordinatedBasket, confirmCoordinatedBasket, submitCoordinatedBasket, cancelCoordinatedBasket, getCoordinatedBasketAttempts };
}
module.exports = { PROTOCOL_VERSION, CAPABILITY, createBasketCoordinatorService };
