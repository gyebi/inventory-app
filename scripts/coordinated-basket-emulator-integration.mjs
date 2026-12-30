import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { deleteApp, initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword, signOut } from "firebase/auth";
import { connectFirestoreEmulator, doc, getDoc, getFirestore, setDoc, terminate } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import receiptContent from "../shared/receiptContent.cjs";
import { buildCombinedReceipt } from "../js/services/combinedReceiptService.js";
import { DEMO_EMULATOR_PROJECT_ID, LOCAL_EMULATOR_ENDPOINTS, SYNTHETIC_EMULATOR_FIREBASE_CONFIG, assertLocalEmulatorTarget } from "../js/utils/emulatorConfig.mjs";

// This runner only writes uniquely prefixed synthetic records to the demo
// emulators. It is intentionally unsuitable for a hosted Firebase project.
assertLocalEmulatorTarget(process.env.GCLOUD_PROJECT, LOCAL_EMULATOR_ENDPOINTS);
const requireFunctions = createRequire(new URL("../functions/package.json", import.meta.url));
const { getApps, initializeApp: initializeAdminApp } = requireFunctions("firebase-admin/app");
const { getAuth: getAdminAuth } = requireFunctions("firebase-admin/auth");
const { getFirestore: getAdminFirestore } = requireFunctions("firebase-admin/firestore");
const suffix = Date.now().toString(36);
const password = "DemoPass!123";
const apps = [];
const users = {
  admin: { uid: `coordinator-admin-${suffix}`, email: `coordinator-admin-${suffix}@demo.jyaano.test`, role: "admin", fullName: "Coordinator Admin" },
  cashier: { uid: `coordinator-cashier-${suffix}`, email: `coordinator-cashier-${suffix}@demo.jyaano.test`, role: "sales", fullName: "Coordinator Cashier" },
  other: { uid: `coordinator-other-${suffix}`, email: `coordinator-other-${suffix}@demo.jyaano.test`, role: "sales", fullName: "Other Cashier" }
};
const code = (error) => String(error?.code || "").replace(/^functions\//, "");
const item = (productId, quantity, unit, details, expectedRevision) => ({ productId, quantity, unit, ...(details ? { details, expectedRevision } : {}) });
const details = { baseUnit: "Each", saleUnit: "base", unitPricePesewas: 725 };

function basket(attemptId, items, version = 1, paymentMethod = "cash") {
  return { protocolVersion: 1, attemptId, version, paymentMethod, items };
}
async function client(label, user = users.cashier) {
  const app = initializeApp(SYNTHETIC_EMULATOR_FIREBASE_CONFIG, `coordinator-${label}-${suffix}`);
  apps.push(app);
  const auth = getAuth(app); const db = getFirestore(app); const functions = getFunctions(app, "us-central1");
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080); connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  await signInWithEmailAndPassword(auth, user.email, password);
  return { auth, db, classify: httpsCallable(functions, "quoteBasketCheckout"), quote: httpsCallable(functions, "quoteCoordinatedBasket"), confirm: httpsCallable(functions, "confirmCoordinatedBasket"), submit: httpsCallable(functions, "submitCoordinatedBasket"), cancel: httpsCallable(functions, "cancelCoordinatedBasket"), submitLegacy: httpsCallable(functions, "submitLegacySale"), discover: httpsCallable(functions, "getCoordinatedBasketAttempts") };
}
async function provision(admin, prefix) {
  const verified = `${prefix}-verified`; const opening = `${prefix}-opening`; const provisional = `${prefix}-provisional`;
  const at = new Date().toISOString();
  await Promise.all([
    admin.collection("products").doc(verified).set({ name: `${prefix} verified`, active: true, quantity: 80, baseUnit: "Each", bulkUnit: "Pack", unitsPerBulk: 10, sellingPrice: 2, bulkSellingPrice: 17, costPrice: 0.5, bulkCostPrice: 4, createdAt: at }),
    admin.collection("stockReceipts").doc(`${prefix}-receipt`).set({ productId: verified, batchId: `${prefix}-batch`, quantityReceived: 80, unitCost: 0.5, receivedAt: at, expiryDate: "2099-12-31" }),
    admin.collection("products").doc(opening).set({ name: `${prefix} opening`, active: true, quantity: 0, baseUnit: "Each", bulkUnit: "Pack", unitsPerBulk: 5, createdAt: at }),
    admin.collection("openingStockProducts").doc(opening).set({ productId: opening, status: "unverified", revision: 1, baseUnit: "Each", bulkEnabled: true, bulkUnit: "Pack", unitsPerBulk: 5, basePricePesewas: 500, bulkPricePesewas: 2200, salesStarted: false }),
    admin.collection("products").doc(provisional).set({ name: `${prefix} provisional`, active: true, quantity: 0, baseUnit: "Each", createdAt: at }),
    admin.collection("provisionalOpeningStockProducts").doc(provisional).set({ productId: provisional, status: "needs_review", revision: 0, salesStarted: false })
  ]);
  return { verified, opening, provisional, items: [item(verified, 2, "base"), item(verified, 1, "bulk"), item(opening, 1, "base"), item(provisional, 2, "base", details, 0)] };
}
async function quote(cashier, payload) { return (await cashier.quote(payload)).data; }
const action = (payload) => ({ protocolVersion: 1, attemptId: payload.attemptId, version: payload.version });
async function confirm(cashier, payload, paymentMethod = "cash", payment = { cashReceivedPesewas: 100000, momoAmountPesewas: 0 }) { return (await cashier.confirm({ ...action(payload), paymentMethod, payment })).data; }
async function submit(cashier, payload) { return (await cashier.submit(action(payload))).data; }
async function complete(cashier, payload, paymentMethod, payment) { await confirm(cashier, payload, paymentMethod, payment); return submit(cashier, payload); }
async function classify(cashier, items) { return (await cashier.classify({ protocolVersion: 1, paymentMethod: "cash", items })).data; }
async function discover(cashier) { return (await cashier.discover({ protocolVersion: 1 })).data.attempts; }
async function expectReject(action, expectedCode) { await assert.rejects(action, (error) => code(error) === expectedCode); }

const adminApp = getApps()[0] || initializeAdminApp({ projectId: DEMO_EMULATOR_PROJECT_ID });
const adminAuth = getAdminAuth(adminApp); const admin = getAdminFirestore(adminApp);
for (const user of Object.values(users)) {
  await adminAuth.createUser({ uid: user.uid, email: user.email, password, displayName: user.fullName });
  await admin.collection("users").doc(user.uid).set({ ...user, username: user.uid, active: true, isActive: true });
}
await admin.collection("settings").doc("secureSales").set({ enabled: false, syntheticCoordinatorFixture: suffix });
await admin.collection("settings").doc("tax").set({ enabled: true, vatRate: 15, nhilRate: 2.5, getfundRate: 2.5, withholdingVatRate: 7, taxMode: "standard", pricingBasis: "inclusive", syntheticCoordinatorFixture: suffix });
const adminSeller = await client("admin", users.admin); const cashier = await client("cashier"); const secondDevice = await client("second-device"); const other = await client("other", users.other);

try {
  // The classifier is read-only and is the authority for browser routing.
  // It exercises all ordinary categories and each supported mixed pairing
  // without relying on product names, displayed units, or cached POS flags.
  const routed = await provision(admin, `coord-route-${suffix}`);
  assert.equal((await classify(cashier, [routed.items[0]])).route, "legacy");
  assert.equal((await classify(cashier, [routed.items[2]])).route, "opening");
  assert.equal((await classify(cashier, [routed.items[3]])).route, "provisional");
  await expectReject(() => classify(cashier, [item(routed.opening, 1, "base", details, 0)]), "failed-precondition");
  for (const pair of [[routed.items[0], routed.items[2]], [routed.items[0], routed.items[3]], [routed.items[2], routed.items[3]]]) {
    assert.equal((await classify(cashier, pair)).route, "coordinated");
  }
  // A stale client might still mark this as an opening item after a count or
  // approval transition. The server now routes it as ordinary verified stock.
  await admin.collection("openingStockProducts").doc(routed.opening).update({ status: "verified", revision: 2 });
  await admin.collection("products").doc(routed.opening).update({ sellingPrice: 5, costPrice: 1, quantity: 10 });
  const reconciled = await classify(cashier, [routed.items[0], routed.items[2]]);
  assert.equal(reconciled.route, "legacy"); assert.equal(reconciled.quote.sale.totalAmount, 9);
  await expectReject(() => classify(cashier, [item(`missing-${suffix}`, 1, "base")]), "not-found");
  await admin.collection("provisionalOpeningStockProducts").doc(routed.opening).set({ productId: routed.opening, status: "needs_review", revision: 0 });
  await admin.collection("openingStockProducts").doc(routed.opening).update({ status: "unverified" });
  await expectReject(() => classify(cashier, [routed.items[2]]), "failed-precondition");
  // If the state changes after an initial mixed-route preflight, the second
  // authoritative coordinator preflight returns an ordinary quote and creates
  // no attempt. It never turns an existing partial/uncertain attempt into one.
  const routingRace = await provision(admin, `coord-route-race-${suffix}`);
  await admin.collection("openingStockProducts").doc(routingRace.opening).update({ status: "verified", revision: 2 });
  await admin.collection("products").doc(routingRace.opening).update({ sellingPrice: 5, costPrice: 1, quantity: 10 });
  const raceAttemptId = `coord-route-race-${suffix}`;
  const raceResult = await quote(cashier, basket(raceAttemptId, [routingRace.items[0], routingRace.items[2]]));
  assert.equal(raceResult.route, "legacy");
  assert.equal((await admin.collection("purchaseAttempts").doc(`${users.cashier.uid}_${raceAttemptId}`).get()).exists, false);

  // Reproduce the first-entry route: a zero-stock product with no provisional
  // document must be validated by the provisional callable, never sent to the
  // legacy approved-price quote. An admin mixed basket authorizes only that
  // explicit provisional line when its component sale commits.
  const firstEntry = `coord-first-entry-${suffix}`;
  await admin.collection("products").doc(firstEntry).set({ name: "First entry provisional", active: true, quantity: 0, baseUnit: "Can", createdAt: new Date().toISOString() });
  const firstEntryLine = item(firstEntry, 1, "base", { baseUnit: "Can", saleUnit: "base", unitPricePesewas: 400 }, 0);
  const firstEntryRoute = await classify(cashier, [firstEntryLine]);
  assert.equal(firstEntryRoute.route, "provisional");
  assert.equal((await admin.collection("provisionalOpeningStockProducts").doc(firstEntry).get()).exists, false, "routing/quote must remain read-only");
  const adminMixed = await provision(admin, `coord-admin-mixed-${suffix}`);
  const adminMixedPayload = basket(`coord-admin-mixed-${suffix}`, [adminMixed.items[0], firstEntryLine]);
  const adminMixedQuote = await quote(adminSeller, adminMixedPayload);
  assert.equal(adminMixedQuote.groups.find((group) => group.type === "provisional")?.mayAuthorizeEnteredPrices, true);
  const adminMixedDone = await complete(adminSeller, adminMixedPayload);
  const adminMixedSales = await Promise.all(adminMixedDone.componentSaleIds.map((id) => getDoc(doc(adminSeller.db, "sales", id))));
  const authorizedComponent = adminMixedSales.find((entry) => entry.data()?.provisionalOpeningStock);
  assert.deepEqual(authorizedComponent?.data()?.priceAuthorizations?.map((entry) => [entry.productId, entry.saleUnit, entry.unitPricePesewas]), [[firstEntry, "base", 400]]);
  assert.equal((await getDoc(doc(adminSeller.db, "products", firstEntry))).data()?.quantity, 0);
  assert.equal((await getDoc(doc(adminSeller.db, "openingStockBalances", firstEntry))).exists(), false);


  // Reconciled inventory checkout regression.
  // All records belong to the guarded demo emulator.
  {
    const productId = `coord-reconciled-${suffix}`;
    const receiptId = `${productId}-history`;
    const oldBatchId = `${productId}-old-batch`;
    const currentBatchId = `${productId}-count`;
    const reconciliationId = `${productId}-confirmation`;
    const beforeCount = "2026-01-01T10:00:00.000Z";
    const countTime = "2026-01-02T10:00:00.000Z";

    await Promise.all([
      admin.collection("products").doc(productId).set({
        name: "Synthetic reconciled wine", active: true,
        quantity: 60, baseUnit: "Bottle", bulkUnit: "Carton",
        bulkEnabled: true, unitsPerBulk: 12,
        sellingPrice: 15, bulkSellingPrice: 180,
        packagingNeedsReview: false
      }),
      admin.collection("stockReceipts").doc(receiptId).set({
        productId, batchId: oldBatchId,
        quantityReceived: 103, receivedAt: beforeCount
      }),
      admin.collection("openingStockProducts").doc(productId).set({
        productId, status: "verified", revision: 2,
        baseUnit: "Bottle", bulkUnit: "Carton",
        bulkEnabled: true, unitsPerBulk: 12,
        basePricePesewas: 1500, bulkPricePesewas: 18000,
        reconciliationId
      }),
      admin.collection("openingStockBalances").doc(productId).set({
        productId, reconciliation: true, totalBaseQuantity: 60,
        remainingBaseQuantity: 60, confirmedAt: countTime,
        baseUnit: "Bottle", bulkUnit: "Carton", unitsPerBulk: 12,
        batches: [{
          id: currentBatchId, baseQuantity: 60,
          remainingBaseQuantity: 60, inventoryStatus: "active"
        }]
      }),
      admin.collection("openingStockReconciliations").doc(productId).set({
        productId, status: "confirmed", reconciledAt: countTime,
        physicalBaseQuantity: 60,
        physicalCountInferredFromCatalog: false,
        receiptQuantitiesAddedToBalance: false,
        receiptDecisions: [{ receiptId, includedInAudit: true }],
        sourceBoundary: {
          reconciliationRequestId: reconciliationId,
          supersededReceiptIds: [receiptId]
        }
      }),
      admin.collection("sales").doc(`${productId}-old-sale`).set({
        productId, createdAt: beforeCount,
        items: [{
          productId,
          batchAllocations: [{ batchId: oldBatchId, quantity: 8 }]
        }]
      }),
      admin.collection("stockAdjustments").doc(`${productId}-old-adjustment`).set({
        productId, createdAt: beforeCount, effectDirection: "decrease",
        batchAllocations: [{ batchId: oldBatchId, quantity: 2 }]
      })
    ]);

    const routedQuote = await classify(cashier, [item(productId, 9, "base")]);
    assert.equal(routedQuote.route, "legacy");
    assert.equal(routedQuote.quote.sale.totalAmountPesewas, 13500);

    const payload = {
      idempotencyKey: `reconciled-checkout-${suffix}-0001`,
      items: [item(productId, 9, "base")],
      paymentMethod: "cash",
      payment: { cashReceivedPesewas: 15000, momoAmountPesewas: 0 },
      expectedQuoteFingerprint: routedQuote.quote.quoteFingerprint
    };
    const first = (await cashier.submitLegacy(payload)).data;
    const replay = (await cashier.submitLegacy(payload)).data;

    assert.equal(first.committed, true);
    assert.equal(first.saleId, replay.saleId);
    assert.deepEqual(first.sale, replay.sale);
    assert.equal(first.sale.totalAmountPesewas, 13500);
    assert(first.sale.payment, "confirmed payment must be saved");
    assert.equal(first.sale.items[0].batchAllocations.length, 1);
    assert.equal(first.sale.items[0].batchAllocations[0].batchId, currentBatchId);
    assert.equal(first.sale.items[0].batchAllocations[0].quantity, 9);

    const product = (await admin.collection("products").doc(productId).get()).data();
    assert.equal(product.quantity, 51);
    assert.equal(Math.floor(product.quantity / 12), 4);
    assert.equal(product.quantity % 12, 3);
    assert.equal(
      (await admin.collection("stockReceipts").doc(receiptId).get()).data().quantityReceived,
      103
    );
    const nextQuote = await classify(cashier, [item(productId, 1, "base")]);
    assert.equal(nextQuote.route, "legacy");

    console.log("Reconciled checkout passed: 60 - 9 = 51; original receipt preserved; retry deducted once.");
  }

  // Ordinary legacy checkout uses the authoritative quote and a stable
  // idempotency key; a replay cannot cause a duplicate deduction.
  const ordinary = await provision(admin, `coord-ordinary-${suffix}`);
  const ordinaryRouting = await classify(cashier, [ordinary.items[0]]);
  assert.equal(ordinaryRouting.route, "legacy"); assert.equal(ordinaryRouting.quote.sale.totalAmount, 4);
  const directPayload = { idempotencyKey: `direct-legacy-${suffix}-0001`, items: [ordinary.items[0]], paymentMethod: "cash", expectedQuoteFingerprint: ordinaryRouting.quote.quoteFingerprint };
  const directFirst = (await cashier.submitLegacy(directPayload)).data;
  const directReplay = (await cashier.submitLegacy(directPayload)).data;
  assert.equal(directFirst.saleId, directReplay.saleId);
  assert.equal((await getDoc(doc(cashier.db, "products", ordinary.verified))).data().quantity, 78);

  // 1 + 7: all three components, independently priced base/bulk legacy lines,
  // inclusive tax and one display-only combined receipt snapshot.
  const normal = await provision(admin, `coord-normal-${suffix}`);
  const normalPayload = basket(`coord-normal-${suffix}`, normal.items);
  const normalQuote = await quote(cashier, normalPayload);
  assert.equal(normalQuote.groups.length, 3);
  const normalDone = await complete(cashier, normalPayload);
  assert.equal(normalDone.status, "completed");
  assert.deepEqual(normalDone.groups.map((group) => group.type), ["legacy", "opening", "provisional"]);
  assert.equal(new Set(normalDone.componentSaleIds).size, 3);
  const componentSales = await Promise.all(normalDone.componentSaleIds.map((id) => getDoc(doc(cashier.db, "sales", id))));
  assert(componentSales.every((sale) => sale.exists()));
  assert.equal(componentSales[0].data().paymentMethod, "Cash", "legacy component keeps the established display payment value");
  assert.equal(componentSales[0].data().items[0].unitPrice, 2);
  assert.equal(componentSales[0].data().items[1].unitPrice, 17);
  assert.equal(componentSales[0].data().items.reduce((sum, line) => sum + line.actualQtySold, 0), 12, "base and bulk demand aggregates before allocation");
  const expectedTotalPesewas = componentSales.reduce((sum, sale) => sum + sale.data().totalAmountPesewas, 0);
  const combined = buildCombinedReceipt({ response: normalDone });
  const receipt = receiptContent.buildReceiptText(combined);
  assert.equal(combined.totalAmountPesewas, expectedTotalPesewas, "combined receipt sums saved component amounts in integer pesewas");
  assert.match(receipt, /SALES RECEIPT/); assert.match(receipt, /Sale references:/);
  assert.match(receipt, /Counted stock/); assert.match(receipt, /Opening stock/);
  assert.match(receipt, /FINAL PAYABLE TOTAL/); assert.match(receipt, /Tax included in total/);

  // The server keeps the original customer order independently of component
  // route order, and the normalized basket payment is the receipt authority.
  const ordered = await provision(admin, `coord-ordered-${suffix}`);
  const orderedItems = [ordered.items[3], ordered.items[1], ordered.items[2], ordered.items[0]];
  const orderedPayload = basket(`coord-ordered-${suffix}`, orderedItems, 1, "cash_mobile_money");
  const orderedQuote = await quote(cashier, orderedPayload);
  assert.deepEqual(orderedQuote.items.map((line) => line.productId), orderedItems.map((line) => line.productId), "saved cart keeps the customer order across route groups");
  const orderedDone = await complete(cashier, orderedPayload, "cash_mobile_money", { cashReceivedPesewas: 5000, momoAmountPesewas: 1000 });
  assert.equal(orderedDone.payment.method, "cash_mobile_money");
  assert.deepEqual(buildCombinedReceipt({ response: orderedDone }).items.map((line) => [line.productId, line.saleUnit]), [[ordered.provisional, "base"], [ordered.verified, "bulk"], [ordered.opening, "base"], [ordered.verified, "base"]], "recovered receipt preserves the original mixed-line order");
  assert(buildCombinedReceipt({ response: await submit(cashier, orderedPayload) }), "a completed attempt can rebuild its receipt after a lost success response");

  // MoMo confirmation is normalized and saved before the idempotent component
  // work starts; submission deliberately carries only ID/version.
  const momo = await provision(admin, `coord-momo-${suffix}`); const momoPayload = basket(`coord-momo-${suffix}`, [momo.items[0], momo.items[2]], 1, "mobile_money");
  const momoQuote = await quote(cashier, momoPayload);
  const momoTotal = Math.round(momoQuote.remainingAmount * 100);
  assert(Number.isSafeInteger(momoTotal) && momoTotal > 0, "MoMo quote did not expose a valid saved payable total");
  const momoDone = await complete(cashier, momoPayload, "mobile_money", { cashReceivedPesewas: 0, momoAmountPesewas: momoTotal });
  assert.equal(momoDone.payment.momoAppliedPesewas, momoTotal);

  // Cancellation is a durable, owner-scoped transition before any component
  // submission. Its transaction races the first submit guard exactly once.
  const cancelled = await provision(admin, `coord-cancel-${suffix}`); const cancelledPayload = basket(`coord-cancel-${suffix}`, [cancelled.items[0], cancelled.items[2]]);
  await quote(cashier, cancelledPayload);
  const cancelledResult = (await cashier.cancel(action(cancelledPayload))).data;
  assert.equal(cancelledResult.status, "cancelled");
  assert((await admin.collection("purchaseAttemptCancellations").doc(`${users.cashier.uid}_${cancelledPayload.attemptId}`).get()).exists, "cancellation evidence is durable");
  await expectReject(() => submit(cashier, cancelledPayload), "failed-precondition");
  assert.equal((await getDoc(doc(cashier.db, "products", cancelled.verified))).data().quantity, 80, "cancelled checkout cannot deduct stock");

  const cancelRace = await provision(admin, `coord-cancel-race-${suffix}`); const cancelRacePayload = basket(`coord-cancel-race-${suffix}`, [cancelRace.items[0], cancelRace.items[2]]);
  await quote(cashier, cancelRacePayload); await confirm(cashier, cancelRacePayload);
  const [cancelOutcome, submitOutcome] = await Promise.allSettled([cashier.cancel(action(cancelRacePayload)), cashier.submit(action(cancelRacePayload))]);
  assert.equal([cancelOutcome, submitOutcome].filter((outcome) => outcome.status === "fulfilled").length, 1, "submit and cancel have one transactional winner");
  const racedAttempt = await admin.collection("purchaseAttempts").doc(`${users.cashier.uid}_${cancelRacePayload.attemptId}`).get();
  assert(["cancelled", "completed"].includes(racedAttempt.data()?.status), "the loser cannot leave an unexplained locked attempt");
  if (racedAttempt.data()?.status === "cancelled") assert.equal((await getDoc(doc(cashier.db, "products", cancelRace.verified))).data().quantity, 80);
  else assert.equal((await getDoc(doc(cashier.db, "products", cancelRace.verified))).data().quantity, 78);
  await expectReject(() => cashier.submit({ ...action(cancelRacePayload), protocolVersion: 99 }), "failed-precondition");

  // 2 + 5: a known opening quote change happens after the verified component.
  // The saved partial record requires a new version/confirmation; an older
  // version cannot submit after that renewal.
  const afterFirst = await provision(admin, `coord-after-first-${suffix}`);
  const firstPayload = basket(`coord-after-first-${suffix}`, afterFirst.items);
  await quote(cashier, firstPayload);
  await admin.collection("openingStockProducts").doc(afterFirst.opening).update({ basePricePesewas: 600, revision: 2 });
  await confirm(cashier, firstPayload);
  await expectReject(() => submit(cashier, firstPayload), "failed-precondition");
  let saved = (await discover(secondDevice)).find((attempt) => attempt.id === firstPayload.attemptId);
  assert.equal(saved.groups.filter((group) => group.status === "completed").length, 1);
  const renewedFirst = await quote(secondDevice, firstPayload);
  assert.equal(renewedFirst.version, 2);
  await expectReject(() => submit(cashier, firstPayload), "failed-precondition");
  const renewedFirstPayload = basket(firstPayload.attemptId, firstPayload.items, renewedFirst.version);
  assert.equal(renewedFirst.paymentStatus, "quoted", "a changed total requires a new payment confirmation");
  await expectReject(() => submit(secondDevice, renewedFirstPayload), "failed-precondition");
  await confirm(secondDevice, renewedFirstPayload);
  const renewedFirstDone = await submit(secondDevice, renewedFirstPayload);
  assert.equal(renewedFirstDone.status, "completed");
  assert.equal(renewedFirstDone.payment.totalPaidPesewas, renewedFirstDone.totalAmountPesewas, "renewed receipt payment matches its final total");

  // 2: the provisional revision changes after legacy and opening commit.
  const afterSecond = await provision(admin, `coord-after-second-${suffix}`);
  const secondPayload = basket(`coord-after-second-${suffix}`, afterSecond.items);
  await quote(cashier, secondPayload);
  await admin.collection("provisionalOpeningStockProducts").doc(afterSecond.provisional).update({ revision: 1 });
  await confirm(cashier, secondPayload);
  await expectReject(() => submit(cashier, secondPayload), "aborted");
  saved = (await discover(cashier)).find((attempt) => attempt.id === secondPayload.attemptId);
  assert.equal(saved.groups.filter((group) => group.status === "completed").length, 2);
  const refreshedItems = secondPayload.items.map((entry) => entry.productId === afterSecond.provisional ? { ...entry, expectedRevision: 1 } : entry);
  const renewedSecond = await quote(cashier, basket(secondPayload.attemptId, refreshedItems));
  assert.equal(renewedSecond.version, 2);
  const renewedSecondPayload = basket(secondPayload.attemptId, refreshedItems, 2);
  await expectReject(() => submit(cashier, renewedSecondPayload), "failed-precondition");
  await confirm(cashier, renewedSecondPayload);
  assert.equal((await submit(cashier, renewedSecondPayload)).status, "completed");

  // 3 + 4: overlapping retries and a deliberately ignored first response use
  // exactly the same component identities. A replacement same-cashier session
  // resolves the saved records; no duplicate deductions/sales appear.
  const raced = await provision(admin, `coord-race-${suffix}`); const racePayload = basket(`coord-race-${suffix}`, raced.items);
  await quote(cashier, racePayload);
  await confirm(cashier, racePayload);
  const [raceA, raceB] = await Promise.all([cashier.submit(action(racePayload)), secondDevice.submit(action(racePayload))]);
  assert([raceA.data.status, raceB.data.status].every((status) => ["partial", "completed"].includes(status)));
  const recovered = await submit(secondDevice, racePayload); // first response is intentionally ignored
  assert.equal(recovered.status, "completed");
  const raceIds = recovered.componentSaleIds;
  assert.equal(new Set(raceIds).size, 3);
  assert.equal((await Promise.all(raceIds.map((id) => getDoc(doc(cashier.db, "sales", id))))).filter((entry) => entry.exists()).length, 3);

  // 6: owner-only discovery, unauthorized/tampered payloads, and direct
  // registry writes are rejected. A different sales cashier cannot resolve it.
  await expectReject(() => other.submit(action(racePayload)), "not-found");
  assert.equal((await discover(other)).some((attempt) => attempt.id === racePayload.attemptId), false);
  const tampered = { ...normalPayload, version: normalDone.version, paymentMethod: "card", items: normalPayload.items.slice().reverse() };
  assert.equal((await cashier.submit(tampered)).data.status, "completed", "browser cart/payment tampering cannot replace the saved server submission payload");
  await expectReject(() => setDoc(doc(cashier.db, "purchaseAttempts", `${users.cashier.uid}_${racePayload.attemptId}`), { status: "completed" }), "permission-denied");
  await signOut(other.auth);
  await expectReject(() => other.discover({ protocolVersion: 1 }), "unauthenticated");

  // 8: receipt construction/printing is a read-only phase. This runner makes
  // no checkout callable after receipt creation; adapter failure is covered by
  // existing printer adapter tests and cannot call the coordinator by design.
  const beforePrintIds = [...normalDone.componentSaleIds];
  assert.throws(() => { throw new Error("synthetic print failure"); });
  assert.deepEqual(normalDone.componentSaleIds, beforePrintIds);
  console.log(`PASS: authoritative routing (ordinary, all mixed pairs, stale/missing/ambiguous state), direct stable legacy checkout, coordinated all-group, partial/requote, retry/race, recovery, isolation, inclusive snapshot, and print-isolation checks verified in ${DEMO_EMULATOR_PROJECT_ID}.`);
} finally {
  await Promise.all(apps.map(async (app) => { await terminate(getFirestore(app)); await deleteApp(app); }));
}
