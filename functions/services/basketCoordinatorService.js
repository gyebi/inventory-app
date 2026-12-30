"use strict";

// A coordinator is a durable recovery record, never an accounting sale.  Each
// component keeps the sale ID/idempotency semantics of its established path.
const crypto = require("node:crypto");
const { validatePaymentDetails } = require("./paymentDetails");
const { COORDINATED_COMPONENT } = require("./coordinatedComponentFence");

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
      if (raw.expectedRevision !== undefined && (!Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 0)) fail("invalid-argument", "Invalid product revision.");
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
  const basketFingerprint = (parsed) => hash(JSON.stringify({ paymentMethod: parsed.paymentMethod, items: parsed.items.map(({ originalIndex, ...item }) => item) }));
  const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => [key, canonical(value[key])])) : value;
  const sameJson = (left, right) => JSON.stringify(canonical(left ?? null)) === JSON.stringify(canonical(right ?? null));
  const quotedTotalPesewas = (groups) => groups.reduce((total, group) => {
    const value = (group.status === "completed" ? group.sale : group.quote?.sale)?.totalAmountPesewas;
    if (!Number.isSafeInteger(value) || value < 0) fail("internal", "A component quote did not contain a valid payable total.");
    if (!Number.isSafeInteger(total + value) || total + value > 1000000000000) fail("failed-precondition", "The combined payable total exceeds supported precision.");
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
    return { capability: CAPABILITY, protocolVersion: PROTOCOL_VERSION, id: record.id, version: record.version, status: record.status, paymentMethod: record.paymentMethod, ...(record.payment ? { payment: record.payment } : {}), paymentStatus: record.payment ? "confirmed" : "quoted", totalAmountPesewas: quotedTotalPesewas(record.groups), ...(record.previousPayment ? { previousPayment: record.previousPayment } : {}), needsQuoteRefresh: record.groups.some((group) => group.status === "pending" && group.lastError), items, groups, completedAmount: sum("totalAmount"), remainingAmount: outstanding, componentSaleIds: completed.map((group) => group.saleId), completedAt: record.completedAt || null, canCancel: record.status === "ready" && !record.submissionStartedAt && groups.every((group) => group.status === "pending") };
  }
  function stableSaleKeyFor(id, version, index, type) {
    const key = `basket-${id}-v${version}-${index}-${type}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{15,127}$/.test(key)) fail("invalid-argument", "This checkout reference is too long for a stable component identity.");
    return key;
  }
  function componentRequestRef(uid, group) {
    const collection = { legacy: "legacySaleRequests", opening: "openingStockSaleRequests", provisional: "provisionalOpeningStockSaleRequests" }[group.type];
    return db.collection(collection).doc(hash(`${uid}\0${group.stableSaleKey}`));
  }
  function assertSavedPayment(record) {
    if (!record.payment || (record.paymentConfirmationVersion != null && record.paymentConfirmationVersion !== record.version)) {
      fail("failed-precondition", "Review & complete sale → confirm payment for the refreshed total, then resume this saved checkout. Do not create a replacement sale.");
    }
    const normalized = validatePaymentDetails({ method: record.paymentMethod, payment: {
      cashReceivedPesewas: record.payment.cashReceivedPesewas,
      momoAmountPesewas: record.payment.momoAppliedPesewas
    }, totalAmountPesewas: quotedTotalPesewas(record.groups), fail });
    if (!sameJson(normalized, record.payment)) fail("failed-precondition", "Saved payment does not match the checkout total. Review the saved checkout; do not create a replacement sale.");
  }
  async function quoteCoordinatedBasket(request) {
    const uid = requireAuth(request); await activeSeller(uid);
    const refresh = request.data?.refreshSaved === true;
    let parsed;
    if (refresh) {
      if (Object.keys(request.data).some((key) => !["protocolVersion", "attemptId", "version", "refreshSaved"].includes(key))) fail("invalid-argument", "A saved-checkout refresh accepts only its identity and version.");
      parsed = actionInput({ protocolVersion: request.data.protocolVersion, attemptId: request.data.attemptId, version: request.data.version });
    } else parsed = clientInput(request.data, { requireAttempt: true, requireVersion: true });
    const ref = db.collection("purchaseAttempts").doc(`${uid}_${parsed.attemptId}`);
    const existing = await ref.get();
    if (existing.exists) {
      let record = await resolveSavedComponents(uid, ref);
      ownedRecord(record, uid, parsed);
      if (["completed", "cancelled"].includes(record.status)) return publicAttempt(record);
      if (record.groups.some((group) => ["submitting", "uncertain"].includes(group.status))) return publicAttempt(record);
      const baseline = hash(JSON.stringify(canonical(record)));
      const storedItems = [...(record.items || record.groups.flatMap((group) => group.items))].sort((a, b) => a.originalIndex - b.originalIndex);
      if (refresh) parsed = { ...parsed, paymentMethod: record.paymentMethod, items: storedItems };
      // A recovery may refresh only server revision metadata on an unfinished
      // provisional line. Customer order, entered prices and completed lines
      // are immutable once an attempt exists.
      if (parsed.paymentMethod !== record.paymentMethod || parsed.items.length !== storedItems.length) fail("failed-precondition", "Resume the original saved basket and payment method. Its completed items cannot be changed.");
      const pendingProvisional = new Set(record.groups.filter((group) => group.type === "provisional" && group.status !== "completed").flatMap((group) => group.items.map((line) => line.productId)));
      const revisions = new Map();
      for (const productId of pendingProvisional) {
        const doc = await db.collection("provisionalOpeningStockProducts").doc(productId).get();
        const revision = doc.exists ? doc.data()?.revision : 0;
        if (!Number.isSafeInteger(revision) || revision < 0) fail("failed-precondition", "The unfinished product revision needs Admin review. Preserve this saved checkout.");
        revisions.set(productId, revision);
      }
      parsed.items = parsed.items.map((incoming, index) => {
        const saved = storedItems[index];
        const { expectedRevision: proposedRevision, ...proposedOrder } = incoming;
        const { expectedRevision: savedRevision, ...savedOrder } = saved;
        if (!sameJson(proposedOrder, savedOrder) || (!pendingProvisional.has(saved.productId) && proposedRevision !== savedRevision) ||
            (pendingProvisional.has(saved.productId) && proposedRevision !== savedRevision && proposedRevision !== revisions.get(saved.productId))) {
          fail("failed-precondition", "The saved basket cannot be changed during recovery. Resume its original quantities, units, entered prices and item order.");
        }
        return pendingProvisional.has(saved.productId) ? { ...saved, expectedRevision: revisions.get(saved.productId) } : saved;
      });
      const pendingLines = record.groups.filter((group) => group.status !== "completed").flatMap((group) => group.items);
      const refreshedLines = pendingLines.map((line) => parsed.items.find((item) => item.originalIndex === line.originalIndex));
      const classified = await classify(uid, refreshedLines);
      const nextGroups = [];
      for (const saved of record.groups) {
        if (saved.status === "completed") { nextGroups.push(saved); continue; }
        const group = classified.find((entry) => entry.type === saved.type);
        if (!group || !sameJson(group.items.map((line) => line.originalIndex).sort((a,b) => a-b), saved.items.map((line) => line.originalIndex).sort((a,b) => a-b))) fail("failed-precondition", "Eligibility changed this saved checkout's unfinished routes. Ask an Admin to review it; do not create a replacement sale.");
        nextGroups.push({ ...group, quote: await quoteOne(request, group, record.paymentMethod) });
      }
      const changed = nextGroups.some((group, index) => group.status !== "completed" &&
        (group.quote.quoteFingerprint !== record.groups[index].quoteFingerprint || !sameJson(group.items, record.groups[index].items)));
      const submitted = Boolean(record.submissionStartedAt || record.groups.some((group) => group.status === "completed"));
      if (submitted && parsed.payment !== undefined) fail("failed-precondition", "Refresh the saved quote first, then confirm its payment separately.");
      const time = new Date().toISOString();
      if (changed) {
        if (record.history?.length >= 100) fail("resource-exhausted", "This checkout has too many revisions. Ask an Admin to review the saved attempt.");
        const version = record.version + 1;
        if (!Number.isSafeInteger(version)) fail("resource-exhausted", "This checkout cannot accept another revision. Ask an Admin to review it.");
        const groups = nextGroups.map((group, index) => group.status === "completed" ? group : {
          type: group.type, items: group.items, quote: group.quote, quoteFingerprint: group.quote.quoteFingerprint,
          stableSaleKey: stableSaleKeyFor(record.id, version, index, group.type),
          intentFingerprint: hash(JSON.stringify({ type: group.type, paymentMethod: record.paymentMethod, items: group.items, quoteFingerprint: group.quote.quoteFingerprint })), status: "pending", saleId: null
        });
        // Preserve the old confirmation as evidence. A renewal never declares
        // a changed amount paid, even when the old tender could cover it.
        record = { ...record, version, items: parsed.items, groups, payment: null,
          previousPayment: record.payment || record.previousPayment || null, paymentConfirmationVersion: null, confirmedAt: null,
          status: groups.some((group) => group.status === "completed") ? "partial" : "ready",
          basketFingerprint: basketFingerprint(parsed), history: [...(record.history || []), {
            version, quotedAt: time, replacesVersion: version - 1, priorPayment: record.payment || null,
            groupQuoteFingerprints: groups.map((group) => group.quoteFingerprint)
          }] };
      }
      if (parsed.payment !== undefined) {
        const normalized = validatePaymentDetails({ method: record.paymentMethod, payment: parsed.payment, totalAmountPesewas: quotedTotalPesewas(record.groups), fail });
        if (submitted && !sameJson(normalized, record.payment)) fail("failed-precondition", "Payment is locked for this checkout version.");
        record = { ...record, payment: normalized, paymentConfirmationVersion: record.version, confirmedAt: time };
      }
      return db.runTransaction(async (transaction) => {
        const currentDoc = await transaction.get(ref);
        const current = currentDoc.exists ? currentDoc.data() : null;
        if (!current || hash(JSON.stringify(canonical(current))) !== baseline) fail("failed-precondition", "This checkout changed in another tab. Reopen Review & complete sale to recover its current version.");
        // These reads share the coordinator transaction with the version write.
        // The component transaction also reads this coordinator, fencing any
        // delayed call that could otherwise commit an obsolete stable key.
        const unfinished = current.groups.filter((group) => group.status !== "completed");
        const evidence = await Promise.all(unfinished.flatMap((group) => [
          transaction.get(db.collection("sales").doc(saleIdFor(uid, group.type, group.stableSaleKey))),
          transaction.get(componentRequestRef(uid, group))
        ]));
        if (evidence.some((doc) => doc.exists)) fail("failed-precondition", "A component was saved during refresh. Recover the saved checkout before continuing.");
        if (changed || parsed.payment !== undefined) transaction.update(ref, { ...record, updatedAt: FieldValue.serverTimestamp() });
        return publicAttempt(record);
      });
    }
    if (refresh) fail("not-found", "This saved checkout was not found. Preserve its reference and ask an Admin to review it.");
    const groups = await classify(uid, parsed.items);
    if (groups.length < 2) {
      const group = groups[0];
      return { capability: CAPABILITY, protocolVersion: PROTOCOL_VERSION, route: group.type, quote: await quoteOne(request, group, parsed.paymentMethod) };
    }
    const quoted = [];
    for (const group of groups) quoted.push({ ...group, quote: await quoteOne(request, group, parsed.paymentMethod) });
    const paymentDetails = validatePaymentDetails({ method: parsed.paymentMethod, payment: parsed.payment, totalAmountPesewas: quotedTotalPesewas(quoted), fail, allowLegacyOmission: true });
    const created = { schemaVersion: 3, protocolVersion: PROTOCOL_VERSION, capability: CAPABILITY, id: parsed.attemptId, uid,
      basketFingerprint: basketFingerprint(parsed), paymentMethod: parsed.paymentMethod, payment: paymentDetails,
      paymentConfirmationVersion: paymentDetails ? 1 : null, ...(paymentDetails ? { confirmedAt: new Date().toISOString() } : {}),
      status: "ready", version: 1, items: parsed.items, groups: quoted.map((group, index) => ({ type: group.type, items: group.items, quote: group.quote, quoteFingerprint: group.quote.quoteFingerprint,
        stableSaleKey: stableSaleKeyFor(parsed.attemptId, 1, index, group.type), intentFingerprint: hash(JSON.stringify({ type: group.type, paymentMethod: parsed.paymentMethod, items: group.items, quoteFingerprint: group.quote.quoteFingerprint })), status: "pending", saleId: null })),
      history: [{ version: 1, quotedAt: new Date().toISOString(), groupQuoteFingerprints: quoted.map((group) => group.quote.quoteFingerprint) }], createdAt: new Date().toISOString(), serverCreatedAt: FieldValue.serverTimestamp() };
    return db.runTransaction(async (transaction) => {
      const [current, cancellation, oldCancellation] = await Promise.all([transaction.get(ref),
        transaction.get(db.collection("purchaseAttemptCancellations").doc(`${uid}_${parsed.attemptId}`)),
        transaction.get(db.collection("purchaseAttemptCancellations").doc(`cancel_${uid}_${parsed.attemptId}`))]);
      if (cancellation.exists || oldCancellation.exists) fail("failed-precondition", "This checkout ID was cancelled and cannot be reused.");
      if (current.exists) { const saved = current.data(); ownedRecord(saved, uid, parsed); return publicAttempt(saved); }
      transaction.set(ref, created); return publicAttempt(created);
    });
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
    const uid = requireAuth(request); await activeSeller(uid);
    const parsed = actionInput(request.data, { needsPayment: true });
    const ref = db.collection("purchaseAttempts").doc(`${uid}_${parsed.attemptId}`);
    return db.runTransaction(async (transaction) => {
      const doc = await transaction.get(ref);
      if (!doc.exists) fail("not-found", "This saved checkout was not found. Recover it before creating a replacement sale.");
      const record = doc.data(); ownedRecord(record, uid, parsed);
      if (record.status === "cancelled") fail("failed-precondition", "This checkout was cancelled. Do not submit it again.");
      if (record.status === "completed") { assertSavedPayment(record); return publicAttempt(record); }
      if (record.paymentMethod !== parsed.paymentMethod) fail("failed-precondition", "Use the saved checkout's payment method.");
      const normalized = validatePaymentDetails({ method: record.paymentMethod, payment: parsed.payment, totalAmountPesewas: quotedTotalPesewas(record.groups), fail });
      const inFlight = record.groups.some((group) => ["submitting", "uncertain"].includes(group.status));
      if (record.payment && (record.submissionStartedAt || inFlight || record.groups.some((group) => group.status === "completed"))) {
        if (!sameJson(record.payment, normalized)) fail("failed-precondition", "Payment is locked for this checkout version. Resume the exact saved checkout.");
        assertSavedPayment(record); return publicAttempt(record);
      }
      if (inFlight) fail("failed-precondition", "A component outcome is still pending. Recover this checkout before changing payment.");
      record.payment = normalized; record.paymentConfirmationVersion = record.version; record.confirmedAt = new Date().toISOString();
      transaction.update(ref, { payment: normalized, paymentConfirmationVersion: record.version, confirmedAt: record.confirmedAt, serverConfirmedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      return publicAttempt(record);
    });
  }
  async function resolveSavedComponents(uid, ref) {
    return db.runTransaction(async (transaction) => {
      const doc = await transaction.get(ref);
      if (!doc.exists) fail("not-found", "This saved checkout was not found. Recover it before creating a replacement sale.");
      const record = doc.data();
      if (record.uid !== uid) fail("permission-denied", "This checkout belongs to another cashier.");
      if (record.status === "cancelled") return record;
      let changed = false;
      const pending = record.groups.filter((group) => group.status !== "completed");
      const sales = await Promise.all(pending.map((group) => transaction.get(db.collection("sales").doc(saleIdFor(uid, group.type, group.stableSaleKey)))));
      sales.forEach((sale, index) => {
        if (!sale.exists) return;
        const group = pending[index];
        const saved = sale.data();
        if (saved.createdBy?.uid !== uid || saved.quoteFingerprint !== group.quoteFingerprint) fail("failed-precondition", "A component's saved sale needs Admin review. Preserve this checkout.");
        group.status = "completed"; group.saleId = sale.id; group.sale = snapshot(saved);
        group.completedAt = saved.committedAt || saved.createdAt || new Date().toISOString(); changed = true;
      });
      if (record.groups.every((group) => group.status === "completed")) {
        assertSavedPayment(record);
        if (record.status !== "completed") { record.status = "completed"; record.completedAt = new Date().toISOString(); changed = true; }
      } else if (changed) record.status = record.groups.some((group) => group.status === "uncertain") ? "uncertain" : "partial";
      if (changed) transaction.update(ref, { groups: record.groups, status: record.status, completedAt: record.completedAt || null, resolvedAt: FieldValue.serverTimestamp() });
      return record;
    });
  }
  async function submitCoordinatedBasket(request) {
    const uid = requireAuth(request); await activeSeller(uid);
    const parsed = actionInput(request.data); const ref = db.collection("purchaseAttempts").doc(`${uid}_${parsed.attemptId}`);
    let record = await resolveSavedComponents(uid, ref);
    ownedRecord(record, uid, parsed);
    if (record.status === "completed") return publicAttempt(record);
    // Pick and checkpoint from a fresh transaction on every iteration. Never
    // merge a stale whole-groups array from another submit or renewal.
    for (let processed = 0; processed < GROUP_ORDER.length; processed++) {
      record = await db.runTransaction(async (transaction) => {
        const doc = await transaction.get(ref);
        if (!doc.exists) fail("not-found", "This saved checkout was not found.");
        const saved = doc.data(); ownedRecord(saved, uid, parsed);
        if (saved.status === "cancelled") fail("failed-precondition", "This checkout was cancelled before submission.");
        assertSavedPayment(saved);
        if (saved.status === "completed") return saved;
        const group = saved.groups.find((entry) => entry.status !== "completed");
        group.status = "submitting"; saved.status = "submitting";
        saved.submissionStartedAt = saved.submissionStartedAt || new Date().toISOString();
        transaction.update(ref, { groups: saved.groups, status: saved.status, submissionStartedAt: saved.submissionStartedAt, lastSubmissionAt: FieldValue.serverTimestamp() });
        return saved;
      });
      if (record.status === "completed") return publicAttempt(record);
      const group = record.groups.find((entry) => entry.status !== "completed");
      const data = { ...quoteRequest(group.type, group, record.paymentMethod), idempotencyKey: group.stableSaleKey, expectedQuoteFingerprint: group.quoteFingerprint,
        ...(group.type === "provisional" && group.quote?.mayAuthorizeEnteredPrices === true ? { authorizeEnteredPrices: true } : {}) };
      try {
        const nested = { auth: request.auth, data, [COORDINATED_COMPONENT]: { attemptId: record.id, version: record.version } };
        if (group.type === "legacy") await legacyService.submitLegacySale(nested);
        else if (group.type === "opening") await openingStockService.submitSale(nested);
        else await openingStockService.submitProvisionalSale(nested);
        record = await resolveSavedComponents(uid, ref);
        ownedRecord(record, uid, parsed);
        if (!record.groups.some((entry) => entry.stableSaleKey === group.stableSaleKey && entry.status === "completed")) fail("internal", "The component outcome is uncertain. Resume this exact saved checkout.");
      } catch (error) {
        const code = String(error?.code || "").replace(/^functions\//, "");
        const uncertain = !["invalid-argument", "failed-precondition", "aborted", "permission-denied", "unauthenticated", "not-found"].includes(code);
        const current = await db.runTransaction(async (transaction) => {
          const doc = await transaction.get(ref);
          if (!doc.exists) return null;
          const saved = doc.data();
          // A stale failure must never overwrite a newer version or success.
          if (saved.uid !== uid || saved.version !== record.version || saved.status === "cancelled") return saved;
          const target = saved.groups.find((entry) => entry.stableSaleKey === group.stableSaleKey);
          if (!target || target.status === "completed") return saved;
          const [sale, registry] = await Promise.all([
            transaction.get(db.collection("sales").doc(saleIdFor(uid, target.type, target.stableSaleKey))),
            transaction.get(componentRequestRef(uid, target))
          ]);
          if (sale.exists) return saved;
          target.status = uncertain || registry.exists ? "uncertain" : "pending";
          target.lastError = String(error?.message || "Component submission failed").slice(0, 300);
          saved.status = target.status === "uncertain" ? "uncertain" : saved.groups.some((entry) => entry.status === "completed") ? "partial" : "ready";
          transaction.update(ref, { groups: saved.groups, status: saved.status, updatedAt: FieldValue.serverTimestamp() });
          return saved;
        });
        if (current?.version === record.version && current.status !== "cancelled") {
          const recovered = await resolveSavedComponents(uid, ref);
          if (recovered.groups.some((entry) => entry.stableSaleKey === group.stableSaleKey && entry.status === "completed")) {
            record = recovered;
            if (record.status === "completed") return publicAttempt(record);
            continue;
          }
        }
        throw error;
      }
      if (record.status === "completed") return publicAttempt(record);
    }
    return publicAttempt(await resolveSavedComponents(uid, ref));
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
      const evidence = await Promise.all(record.groups.flatMap((group) => [
        transaction.get(db.collection("sales").doc(saleIdFor(uid, group.type, group.stableSaleKey))), transaction.get(componentRequestRef(uid, group))
      ]));
      if (evidence.some((doc) => doc.exists)) fail("failed-precondition", "A component record already exists. Recover this checkout; it cannot be cancelled.");
      const cancelledAt = new Date().toISOString();
      const cancellation = { schemaVersion: 1, attemptId: record.id, uid, version: record.version, status: "cancelled", paymentMethod: record.paymentMethod, ...(record.payment ? { payment: record.payment } : {}), items: record.items || record.groups.flatMap((group) => group.items || []), cancelledAt, cancellationReason: "cashier_cancelled_before_submission" };
      record.status = "cancelled"; record.cancelledAt = cancelledAt; record.cancellationId = cancellationRef.id;
      transaction.update(ref, { status: record.status, cancelledAt, cancellationId: cancellationRef.id, cancellationReason: cancellation.cancellationReason, history: [...(record.history || []), { cancelledAt, action: "cancelled" }], updatedAt: FieldValue.serverTimestamp() });
      transaction.set(cancellationRef, { ...cancellation, serverCancelledAt: FieldValue.serverTimestamp() });
      return publicAttempt(record);
    });
  }
  async function getCoordinatedBasketAttempts(request) {
    const uid = requireAuth(request); await activeSeller(uid);
    if (!request.data || request.data.protocolVersion !== PROTOCOL_VERSION || Object.keys(request.data).some((key) => !["protocolVersion", "attemptId"].includes(key))) fail("invalid-argument", "Invalid saved-checkout recovery request.");
    if (request.data.attemptId !== undefined) {
      const id = attemptId(request.data.attemptId);
      const ref = db.collection("purchaseAttempts").doc(`${uid}_${id}`);
      const record = await resolveSavedComponents(uid, ref);
      return { capability: CAPABILITY, protocolVersion: PROTOCOL_VERSION, attempts: [publicAttempt(record)] };
    }
    const result = await db.collection("purchaseAttempts").where("uid", "==", uid).where("status", "in", ["ready", "submitting", "partial", "uncertain"]).limit(20).get();
    return { capability: CAPABILITY, protocolVersion: PROTOCOL_VERSION, attempts: await Promise.all(result.docs.map(async (doc) => publicAttempt(await resolveSavedComponents(uid, doc.ref)))) };
  }
  return { quoteBasketCheckout, quoteCoordinatedBasket, confirmCoordinatedBasket, submitCoordinatedBasket, cancelCoordinatedBasket, getCoordinatedBasketAttempts };
}
module.exports = { PROTOCOL_VERSION, CAPABILITY, createBasketCoordinatorService };
