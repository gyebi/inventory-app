import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { deleteApp, initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword } from "firebase/auth";
import { connectFirestoreEmulator, doc, getDoc, getFirestore, setDoc, terminate } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { DEMO_EMULATOR_PROJECT_ID, LOCAL_EMULATOR_ENDPOINTS, SYNTHETIC_EMULATOR_FIREBASE_CONFIG, assertLocalEmulatorTarget } from "../js/utils/emulatorConfig.mjs";
import { resolvePersistedProductSellingPrice } from "../js/services/productPriceResolver.mjs";

// The integration runner is an application script, while the Admin SDK is a
// Functions dependency. Resolve it from that package rather than adding a
// production dependency solely for emulator fixture setup.
const requireFunctions = createRequire(new URL("../functions/package.json", import.meta.url));
const { getApps, initializeApp: initializeAdminApp } = requireFunctions("firebase-admin/app");
const { getAuth: getAdminAuth } = requireFunctions("firebase-admin/auth");
const { getFirestore: getAdminFirestore } = requireFunctions("firebase-admin/firestore");

assertLocalEmulatorTarget(process.env.GCLOUD_PROJECT, LOCAL_EMULATOR_ENDPOINTS);
const suffix = `${Date.now()}`;
const apps = [];
const fixtureUsers = {
  admin: { uid: `provisional-admin-${suffix}`, email: `provisional-admin-${suffix}@demo.jyaano.test`, fullName: "Synthetic Provisional Admin", role: "admin" },
  manager: { uid: `provisional-manager-${suffix}`, email: `provisional-manager-${suffix}@demo.jyaano.test`, fullName: "Synthetic Provisional Manager", role: "manager" },
  sales: { uid: `provisional-sales-${suffix}`, email: `provisional-sales-${suffix}@demo.jyaano.test`, fullName: "Synthetic Provisional Sales", role: "sales" },
  keeper: { uid: `provisional-keeper-${suffix}`, email: `provisional-keeper-${suffix}@demo.jyaano.test`, fullName: "Synthetic Provisional Storekeeper", role: "storekeeper" }
};

async function ensureSyntheticUsers() {
  const adminApp = getApps()[0] || initializeAdminApp({ projectId: DEMO_EMULATOR_PROJECT_ID });
  const auth = getAdminAuth(adminApp);
  const db = getAdminFirestore(adminApp);
  await Promise.all(Object.values(fixtureUsers).map(async (user) => {
    await auth.createUser({ uid: user.uid, email: user.email, password: "DemoPass!123", displayName: user.fullName, disabled: false });
    await db.collection("users").doc(user.uid).set({ uid: user.uid, email: user.email, fullName: user.fullName, displayName: user.fullName, username: user.uid, role: user.role, active: true, isActive: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), syntheticFixture: true });
  }));
}
async function client(name, email) {
  const app = initializeApp(SYNTHETIC_EMULATOR_FIREBASE_CONFIG, `opening-stock-${name}-${suffix}`);
  apps.push(app);
  const auth = getAuth(app); const db = getFirestore(app); const functions = getFunctions(app, "us-central1");
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080); connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  await signInWithEmailAndPassword(auth, email, "DemoPass!123");
  return { auth, db, call: (name) => httpsCallable(functions, name) };
}
const failCode = (code) => (error) => String(error?.code || "").replace(/^functions\//, "") === code;
await ensureSyntheticUsers();
const adminDb = getAdminFirestore(getApps()[0]);
const admin = await client("admin", fixtureUsers.admin.email);
const sales = await client("sales", fixtureUsers.sales.email);
const manager = await client("manager", fixtureUsers.manager.email);
const keeper = await client("keeper", fixtureUsers.keeper.email);
const productId = `opening-stock-water-${suffix}`;
const provisionalProductId = `provisional-opening-water-${suffix}`;
const provisionalBulkProductId = `provisional-opening-juice-${suffix}`;
const provisionalMixedProductId = `provisional-opening-mixed-${suffix}`;
const provisionalKnownPackagingProductId = `provisional-opening-known-packaging-${suffix}`;
const authorizedBaseProductId = `authorized-opening-base-${suffix}`;
const authorizedMixedProductId = `authorized-opening-mixed-${suffix}`;
const authorizedIndividualProductId = `authorized-opening-individual-${suffix}`;
const cashierAuthorizationProductId = `cashier-opening-authorization-${suffix}`;
const reconciliationProductId = `legacy-reconciliation-water-${suffix}`;

try {
  const secure = await getDoc(doc(admin.db, "settings", "secureSales"));
  if (secure.exists() && secure.data()?.enabled === true) throw new Error("This guarded opening-stock integration requires the existing emulator to already be in legacy mode; it never changes secureSales.");
  const tax = await getDoc(doc(admin.db, "settings", "tax"));
  if (!tax.exists()) throw new Error("This guarded opening-stock integration requires existing saved tax settings; it never seeds shared settings.");
  await Promise.all([
    setDoc(doc(admin.db, "products", provisionalProductId), { name: "Synthetic provisional water", category: "Synthetic provisional", quantity: 0, active: true, createdAt: new Date().toISOString() }),
    setDoc(doc(admin.db, "products", provisionalBulkProductId), { name: "Synthetic provisional juice", category: "Synthetic provisional", quantity: 0, active: true, createdAt: new Date().toISOString() }),
    setDoc(doc(admin.db, "products", provisionalMixedProductId), { name: "Synthetic provisional mixed units", category: "Synthetic provisional", quantity: 0, active: true, createdAt: new Date().toISOString() }),
    setDoc(doc(admin.db, "products", provisionalKnownPackagingProductId), { name: "Synthetic provisional known packaging", category: "Synthetic provisional", quantity: 0, active: true, createdAt: new Date().toISOString() }),
    setDoc(doc(admin.db, "products", authorizedBaseProductId), { name: "Synthetic admin-authorized base", category: "Synthetic provisional", quantity: 0, active: true, createdAt: new Date().toISOString() }),
    setDoc(doc(admin.db, "products", authorizedMixedProductId), { name: "Synthetic admin-authorized mixed", category: "Synthetic provisional", quantity: 0, active: true, createdAt: new Date().toISOString() }),
    setDoc(doc(admin.db, "products", authorizedIndividualProductId), { name: "Synthetic admin-authorized individual", category: "Synthetic provisional", quantity: 0, active: true, bulkEnabled: false, createdAt: new Date().toISOString() }),
    setDoc(doc(admin.db, "products", cashierAuthorizationProductId), { name: "Synthetic cashier authorization denied", category: "Synthetic provisional", quantity: 0, active: true, createdAt: new Date().toISOString() })
  ]);
  // An admin's confirmation can authorize only the explicitly entered sale
  // price. Quotes create no document; uncounted stock remains uncounted.
  const authorizedBaseItems = [{ productId: authorizedBaseProductId, quantity: 1, details: { baseUnit: "Can", saleUnit: "base", unitPricePesewas: 400 }, expectedRevision: 0 }];
  const authorizedBaseQuote = await admin.call("quoteProvisionalOpeningStockSale")({ items: authorizedBaseItems, paymentMethod: "cash" });
  assert.equal(authorizedBaseQuote.data.mayAuthorizeEnteredPrices, true);
  assert.equal((await getDoc(doc(admin.db, "provisionalOpeningStockProducts", authorizedBaseProductId))).exists(), false, "quote must not persist authorization or setup state");
  const authorizedBasePayload = { idempotencyKey: `authorized-base-${suffix}`, items: authorizedBaseItems, paymentMethod: "cash", expectedQuoteFingerprint: authorizedBaseQuote.data.quoteFingerprint, authorizeEnteredPrices: true };
  const authorizedBaseSale = await admin.call("submitProvisionalOpeningStockSale")(authorizedBasePayload);
  assert.deepEqual((await admin.call("submitProvisionalOpeningStockSale")(authorizedBasePayload)).data, authorizedBaseSale.data);
  const authorizedBaseRecord = (await getDoc(doc(admin.db, "sales", authorizedBaseSale.data.saleId))).data();
  assert.deepEqual(authorizedBaseRecord?.priceAuthorizations?.map((entry) => [entry.saleUnit, entry.unit, entry.unitPricePesewas]), [["base", "Can", 400]]);
  assert.equal((await getDoc(doc(admin.db, "openingStockProducts", authorizedBaseProductId))).exists(), false);
  assert.equal((await getDoc(doc(admin.db, "openingStockBalances", authorizedBaseProductId))).exists(), false);
  assert.equal((await getDoc(doc(admin.db, "products", authorizedBaseProductId))).data()?.quantity, 0);
  await assert.rejects(() => setDoc(doc(sales.db, "provisionalOpeningStockProducts", authorizedBaseProductId, "priceAuthorizations", "forged"), { unitPricePesewas: 1 }), (error) => error.code === "permission-denied");
  const reusableBaseItems = [{ productId: authorizedBaseProductId, quantity: 1, details: { baseUnit: "Can", saleUnit: "base", unitPricePesewas: 400 }, expectedRevision: 1 }];
  const reusableBaseQuote = await sales.call("quoteProvisionalOpeningStockSale")({ items: reusableBaseItems, paymentMethod: "cash" });
  assert.equal(reusableBaseQuote.data.mayAuthorizeEnteredPrices, false, "an already authorized Base price is reusable by a cashier");
  const reusableBaseSale = await sales.call("submitProvisionalOpeningStockSale")({ idempotencyKey: `authorized-base-reuse-${suffix}`, items: reusableBaseItems, paymentMethod: "cash", expectedQuoteFingerprint: reusableBaseQuote.data.quoteFingerprint });
  assert.equal((await getDoc(doc(sales.db, "sales", reusableBaseSale.data.saleId))).data()?.priceAuthorizations, undefined, "reuse must not create another authorization");
  await assert.rejects(() => sales.call("quoteProvisionalOpeningStockSale")({ items: [{ ...reusableBaseItems[0], details: { ...reusableBaseItems[0].details, unitPricePesewas: 401 } }], paymentMethod: "cash" }), failCode("failed-precondition"));
  const provisionalAuthorization = (await getDoc(doc(admin.db, "provisionalOpeningStockProducts", authorizedBaseProductId))).data();
  assert.equal(provisionalAuthorization?.authorizedDetailsByUnit?.base?.unitPricePesewas, 400);
  assert.equal(provisionalAuthorization?.authorizedDetailsByUnit?.bulk, undefined, "an unentered Bulk price must remain unapproved");
  const changedAuthorizedPrice = await manager.call("updateProductPrices")({ productId: authorizedBaseProductId, expectedPrices: { basePricePesewas: 400 }, changes: { basePricePesewas: 425 }, notes: "Synthetic authorized opening price change" });
  assert.equal(changedAuthorizedPrice.data.priceChange.pricingSource, "provisional_opening_authorization");
  const revisedBaseItems = [{ ...reusableBaseItems[0], details: { ...reusableBaseItems[0].details, unitPricePesewas: 425 }, expectedRevision: 2 }];
  const revisedBaseQuote = await sales.call("quoteProvisionalOpeningStockSale")({ items: revisedBaseItems, paymentMethod: "cash" });
  assert.equal(revisedBaseQuote.data.mayAuthorizeEnteredPrices, false, "Price Changes keeps the authorized Base unit reusable");
  await assert.rejects(() => sales.call("quoteProvisionalOpeningStockSale")({ items: [{ ...reusableBaseItems[0], expectedRevision: 2 }], paymentMethod: "cash" }), failCode("failed-precondition"));
  assert.equal((await getDoc(doc(admin.db, "products", authorizedBaseProductId))).data()?.quantity, 0);

  // Base and bulk amounts are independent explicit entries; no price is
  // derived from the other unit when authorizing the mixed sale.
  const authorizedMixedPackaging = { baseUnit: "Bottle", bulkUnit: "Crate", unitsPerBulk: 24 };
  const authorizedMixedItems = [
    { productId: authorizedMixedProductId, quantity: 2, details: { ...authorizedMixedPackaging, saleUnit: "base", unitPricePesewas: 375 }, expectedRevision: 0 },
    { productId: authorizedMixedProductId, quantity: 1, details: { ...authorizedMixedPackaging, saleUnit: "bulk", unitPricePesewas: 8100 }, expectedRevision: 0 }
  ];
  const authorizedMixedQuote = await admin.call("quoteProvisionalOpeningStockSale")({ items: authorizedMixedItems, paymentMethod: "card" });
  const authorizedMixedSale = await admin.call("submitProvisionalOpeningStockSale")({ idempotencyKey: `authorized-mixed-${suffix}`, items: authorizedMixedItems, paymentMethod: "card", expectedQuoteFingerprint: authorizedMixedQuote.data.quoteFingerprint, authorizeEnteredPrices: true });
  assert.deepEqual((await getDoc(doc(admin.db, "sales", authorizedMixedSale.data.saleId))).data()?.priceAuthorizations?.map((entry) => [entry.saleUnit, entry.unitPricePesewas]).sort(), [["base", 375], ["bulk", 8100]]);

  const authorizedIndividualItems = [{ productId: authorizedIndividualProductId, quantity: 2, details: { baseUnit: "Sachet", saleUnit: "base", unitPricePesewas: 125 }, expectedRevision: 0 }];
  const authorizedIndividualQuote = await admin.call("quoteProvisionalOpeningStockSale")({ items: authorizedIndividualItems, paymentMethod: "cash" });
  const authorizedIndividualSale = await admin.call("submitProvisionalOpeningStockSale")({ idempotencyKey: `authorized-individual-${suffix}`, items: authorizedIndividualItems, paymentMethod: "cash", expectedQuoteFingerprint: authorizedIndividualQuote.data.quoteFingerprint, authorizeEnteredPrices: true });
  assert.deepEqual((await getDoc(doc(admin.db, "sales", authorizedIndividualSale.data.saleId))).data()?.priceAuthorizations?.map((entry) => [entry.saleUnit, entry.unit, entry.unitPricePesewas]), [["base", "Sachet", 125]]);

  const cashierAuthorizationItems = [{ productId: cashierAuthorizationProductId, quantity: 1, details: { baseUnit: "Can", saleUnit: "base", unitPricePesewas: 400 }, expectedRevision: 0 }];
  const cashierAuthorizationQuote = await sales.call("quoteProvisionalOpeningStockSale")({ items: cashierAuthorizationItems, paymentMethod: "cash" });
  assert.equal(cashierAuthorizationQuote.data.mayAuthorizeEnteredPrices, false);
  await assert.rejects(() => sales.call("submitProvisionalOpeningStockSale")({ idempotencyKey: `cashier-authorize-denied-${suffix}`, items: cashierAuthorizationItems, paymentMethod: "cash", expectedQuoteFingerprint: cashierAuthorizationQuote.data.quoteFingerprint, authorizeEnteredPrices: true }), failCode("permission-denied"));
  assert.equal((await getDoc(doc(admin.db, "provisionalOpeningStockProducts", cashierAuthorizationProductId))).exists(), false, "a denied cashier authorization must not create provisional or audit state");
  const provisionalCheck = await sales.call("checkProvisionalOpeningStockEligibility")({ productId: provisionalProductId });
  assert.equal(provisionalCheck.data.eligible, true);
  await assert.rejects(() => setDoc(doc(sales.db, "provisionalOpeningStockProducts", provisionalProductId), { status: "needs_review" }), (error) => error.code === "permission-denied");
  await assert.rejects(() => setDoc(doc(sales.db, "provisionalOpeningStockProducts", provisionalProductId, "revisions", "1"), { revision: 1 }), (error) => error.code === "permission-denied");
  await assert.rejects(() => setDoc(doc(sales.db, "provisionalOpeningStockProducts", provisionalProductId, "reviews", "1"), { revision: 1 }), (error) => error.code === "permission-denied");
  await assert.rejects(() => setDoc(doc(sales.db, "provisionalOpeningStockSaleRequests", `request-${suffix}`), { uid: "demo-sales" }), (error) => error.code === "permission-denied");
  await assert.rejects(() => setDoc(doc(sales.db, "sales", `direct-provisional-${suffix}`), { productId: provisionalProductId, openingStock: true, provisionalOpeningStock: true, items: [] }), (error) => error.code === "permission-denied");
  const provisionalDetails = { baseUnit: "Bottle", saleUnit: "base", unitPricePesewas: 300 };
  const provisionalBulkDetails = { baseUnit: "Bottle", saleUnit: "bulk", bulkUnit: "Carton", unitsPerBulk: 12, unitPricePesewas: 3200 };
  const provisionalItems = [
    { productId: provisionalProductId, quantity: 2, details: provisionalDetails, expectedRevision: 0 },
    { productId: provisionalBulkProductId, quantity: 2, details: provisionalBulkDetails, expectedRevision: 0 }
  ];
  const provisionalQuote = await sales.call("quoteProvisionalOpeningStockSale")({ items: provisionalItems, paymentMethod: "card" });
  const provisionalPayload = { idempotencyKey: `provisional-opening-sale-${suffix}`, items: provisionalItems, paymentMethod: "card", expectedQuoteFingerprint: provisionalQuote.data.quoteFingerprint };
  const provisionalSale = await sales.call("submitProvisionalOpeningStockSale")(provisionalPayload);
  assert.deepEqual((await sales.call("submitProvisionalOpeningStockSale")(provisionalPayload)).data, provisionalSale.data);
  await assert.rejects(() => sales.call("submitProvisionalOpeningStockSale")({ ...provisionalPayload, items: [{ ...provisionalItems[0], quantity: 3 }] }), failCode("already-exists"));
  const provisionalRecord = await getDoc(doc(admin.db, "sales", provisionalSale.data.saleId));
  assert.equal(provisionalRecord.data()?.provisionalOpeningStock, true);
  assert.equal(provisionalRecord.data()?.profit, null);
  assert.equal(provisionalRecord.data()?.items?.length, 2);
  assert.equal(provisionalRecord.data()?.items?.[1]?.baseQuantity, 24);
  assert.equal((await getDoc(doc(admin.db, "provisionalOpeningStockProducts", provisionalProductId))).data()?.revision, 1);
  assert.equal((await getDoc(doc(admin.db, "provisionalOpeningStockProducts", provisionalBulkProductId))).data()?.revision, 1);
  // Base and bulk are distinct sale lines. They share the product packaging
  // while preserving the independently entered Bottle and Pack prices.
  const sharedPackaging = { baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 16 };
  const mixedItems = [
    { productId: provisionalMixedProductId, quantity: 3, details: { ...sharedPackaging, saleUnit: "bulk", unitPricePesewas: 3200 }, expectedRevision: 0 },
    { productId: provisionalMixedProductId, quantity: 3, details: { ...sharedPackaging, saleUnit: "base", unitPricePesewas: 300 }, expectedRevision: 0 }
  ];
  const mixedQuote = await sales.call("quoteProvisionalOpeningStockSale")({ items: mixedItems, paymentMethod: "cash" });
  assert.equal(mixedQuote.data.sale.subtotalPesewas, 10500);
  assert.deepEqual(mixedQuote.data.sale.items.map((item) => item.baseQuantity), [48, 3]);
  const mixedPayload = { idempotencyKey: `provisional-mixed-sale-${suffix}`, items: mixedItems, paymentMethod: "cash", expectedQuoteFingerprint: mixedQuote.data.quoteFingerprint };
  const mixedSale = await sales.call("submitProvisionalOpeningStockSale")(mixedPayload);
  assert.deepEqual((await sales.call("submitProvisionalOpeningStockSale")(mixedPayload)).data, mixedSale.data);
  assert.equal(mixedSale.data.sale.actualQtySold, 51);
  const mixedRecord = await getDoc(doc(admin.db, "provisionalOpeningStockProducts", provisionalMixedProductId));
  assert.equal(mixedRecord.data()?.revision, 1);
  assert.equal(mixedRecord.data()?.latestByUnit?.base?.unitPricePesewas, 300);
  assert.equal(mixedRecord.data()?.latestByUnit?.bulk?.unitPricePesewas, 3200);

  // A later Bottle-only purchase may retain this product's known Pack
  // conversion. It is still a base sale and must not multiply quantity.
  const knownBulk = { ...sharedPackaging, saleUnit: "bulk", unitPricePesewas: 3200 };
  const knownBulkItems = [{ productId: provisionalKnownPackagingProductId, quantity: 1, details: knownBulk, expectedRevision: 0 }];
  const knownBulkQuote = await sales.call("quoteProvisionalOpeningStockSale")({ items: knownBulkItems, paymentMethod: "cash" });
  await sales.call("submitProvisionalOpeningStockSale")({ idempotencyKey: `provisional-known-bulk-${suffix}`, items: knownBulkItems, paymentMethod: "cash", expectedQuoteFingerprint: knownBulkQuote.data.quoteFingerprint });
  const knownEligibility = await sales.call("checkProvisionalOpeningStockEligibility")({ productId: provisionalKnownPackagingProductId });
  assert.equal(knownEligibility.data.contractVersion, 2);
  assert.equal(knownEligibility.data.detailsByUnit.bulk.unitsPerBulk, 16);
  const knownBaseItems = [{ productId: provisionalKnownPackagingProductId, quantity: 3, details: { ...sharedPackaging, saleUnit: "base", unitPricePesewas: 300 }, expectedRevision: 1 }];
  const knownBaseQuote = await sales.call("quoteProvisionalOpeningStockSale")({ items: knownBaseItems, paymentMethod: "cash" });
  assert.equal(knownBaseQuote.data.sale.items[0].baseQuantity, 3);
  assert.equal(knownBaseQuote.data.sale.items[0].unitPricePesewas, 300);
  const knownBasePayload = { idempotencyKey: `provisional-known-base-${suffix}`, items: knownBaseItems, paymentMethod: "cash", expectedQuoteFingerprint: knownBaseQuote.data.quoteFingerprint };
  const knownBaseSale = await sales.call("submitProvisionalOpeningStockSale")(knownBasePayload);
  assert.deepEqual((await sales.call("submitProvisionalOpeningStockSale")(knownBasePayload)).data, knownBaseSale.data);
  assert.equal(knownBaseSale.data.sale.actualQtySold, 3);
  assert.equal((await getDoc(doc(admin.db, "provisionalOpeningStockProducts", provisionalKnownPackagingProductId))).data()?.revision, 2);

  const individualApproval = { baseUnit: "Bottle", bulkEnabled: false, bulkUnit: null, unitsPerBulk: null, basePricePesewas: 300, bulkPricePesewas: null };
  const savedDraft = await manager.call("reviewProvisionalOpeningStockProduct")({ productId: provisionalProductId, expectedRevision: 1, decision: "draft", approval: individualApproval });
  assert.equal(savedDraft.data.status, "needs_review");
  await manager.call("reviewProvisionalOpeningStockProduct")({ productId: provisionalProductId, expectedRevision: 1, decision: "approve", approval: individualApproval });
  const approvedProvisionalSetup = await getDoc(doc(admin.db, "openingStockProducts", provisionalProductId));
  assert.equal(approvedProvisionalSetup.data()?.status, "unverified");
  assert.equal(approvedProvisionalSetup.data()?.bulkEnabled, false);
  const individualQuote = await sales.call("quoteOpeningStockSale")({ items: [{ productId: provisionalProductId, quantity: 2, unit: "base" }], paymentMethod: "cash" });
  assert.equal(individualQuote.data.sale.items[0].unitPricePesewas, 300);
  await assert.rejects(() => sales.call("quoteOpeningStockSale")({ items: [{ productId: provisionalProductId, quantity: 1, unit: "bulk" }], paymentMethod: "cash" }), failCode("failed-precondition"));
  // Synthetic legacy conflict: receipt history and a recorded catalog balance
  // predate the guarded workflow. Reconciliation must use the physical count,
  // preserve history, and remain callable-only.
  await adminDb.collection("products").doc(reconciliationProductId).set({ name: "Synthetic legacy reconciliation water", quantity: 60, active: true, createdAt: new Date().toISOString() });
  await adminDb.collection("openingStockProducts").doc(reconciliationProductId).set({ productId: reconciliationProductId, status: "unverified", revision: 1, baseUnit: "Bottle", bulkEnabled: true, bulkUnit: "Carton", unitsPerBulk: 12, basePricePesewas: 300, bulkPricePesewas: 3200 });
  await adminDb.collection("stockReceipts").doc(`legacy-reconciliation-receipt-${suffix}`).set({ productId: reconciliationProductId, quantityReceived: 60, baseUnitsReceived: 60, invoiceNumber: `LEGACY-${suffix}`, receivedAt: "2026-12-01T10:00" });
  await adminDb.collection("sales").doc(`legacy-reconciliation-sale-${suffix}`).set({ productId: reconciliationProductId, openingStock: true, actualQtySold: 9, createdAt: "2026-12-02T10:00" });
  const reconcileInput = { productId: reconciliationProductId, expectedSetupRevision: 1, expectedProductQuantity: 60, packaging: { baseUnit: "Bottle", bulkEnabled: true, bulkUnit: "Carton", unitsPerBulk: 12 }, physicalBaseQuantity: 41, receiptDecisions: [{ receiptId: `legacy-reconciliation-receipt-${suffix}`, includedInAudit: true }], explanation: "Synthetic physical shelf count resolves a legacy receipt conflict." };
  await assert.rejects(() => sales.call("previewOpeningStockReconciliation")(reconcileInput), failCode("permission-denied"));
  await assert.rejects(() => admin.call("startOpeningStockCount")({ productId: reconciliationProductId, expectedRevision: 1 }), failCode("failed-precondition"));
  await assert.rejects(() => setDoc(doc(sales.db, "openingStockReconciliations", reconciliationProductId), { forged: true }), (error) => error.code === "permission-denied");
  const reconciliationPreview = await admin.call("previewOpeningStockReconciliation")(reconcileInput);
  assert.equal(reconciliationPreview.data.before.recordedProductQuantity, 60);
  assert.equal(reconciliationPreview.data.after.verifiedCurrentBalance, 41);
  assert.equal(reconciliationPreview.data.anomalySummary.salesAreNotProofOfPhysicalMovement, true);
  const reconciliationConfirmation = { ...reconcileInput, idempotencyKey: `legacy-reconciliation-${suffix}`, expectedPreviewFingerprint: reconciliationPreview.data.previewFingerprint };
  const reconciliationResult = await admin.call("confirmOpeningStockReconciliation")(reconciliationConfirmation);
  assert.deepEqual((await admin.call("confirmOpeningStockReconciliation")(reconciliationConfirmation)).data, reconciliationResult.data, "retry must recover the same reconciliation");
  assert.equal((await getDoc(doc(admin.db, "products", reconciliationProductId))).data()?.quantity, 41);
  assert.equal((await getDoc(doc(admin.db, "openingStockBalances", reconciliationProductId))).data()?.totalBaseQuantity, 41);
  assert.equal((await getDoc(doc(admin.db, "stockReceipts", `legacy-reconciliation-receipt-${suffix}`))).data()?.quantityReceived, 60, "legacy receipt stays intact");
  const reconciliationAudit = (await getDoc(doc(admin.db, "openingStockReconciliations", reconciliationProductId))).data();
  assert.equal(reconciliationAudit?.receiptQuantitiesAddedToBalance, false);
  assert.equal(reconciliationAudit?.physicalCountInferredFromCatalog, false);
  const freshReconciliationClient = await client("reconciliation-fresh", fixtureUsers.sales.email);
  const reconciledCheckout = await freshReconciliationClient.call("quoteBasketCheckout")({ protocolVersion: 1, paymentMethod: "cash", items: [{ productId: reconciliationProductId, quantity: 1, unit: "base" }] });
  assert.equal(reconciledCheckout.data.route, "legacy", "a fresh client can use the verified physical balance");
  await setDoc(doc(admin.db, "products", productId), { name: "Synthetic opening water", category: "Synthetic opening", baseUnit: "Each", bulkUnit: "Each", bulkEnabled: true, unitsPerBulk: 1, packagingNeedsReview: true, quantity: 0, active: true, createdAt: new Date().toISOString() });
  const setup = { productId, baseUnit: "Bottle", bulkUnit: "Carton", unitsPerBulk: 12, basePricePesewas: 1500, bulkPricePesewas: 18000, expectedRevision: 0, confirmUncounted: true };
  await assert.rejects(() => sales.call("configureOpeningStockProduct")(setup), failCode("permission-denied"));
  const configured = await admin.call("configureOpeningStockProduct")(setup);
  assert.equal(configured.data.setup.status, "unverified");
  await assert.rejects(() => setDoc(doc(sales.db, "openingStockProducts", productId), { status: "verified" }), (error) => error.code === "permission-denied");
  await assert.rejects(() => setDoc(doc(keeper.db, "stockReceipts", `unverified-opening-receipt-${suffix}`), { productId, quantityReceived: 1 }), (error) => error.code === "permission-denied", "regular receiving is blocked before the count");
  const quote = await sales.call("quoteOpeningStockSale")({ items: [{ productId, quantity: 2, unit: "bulk" }], paymentMethod: "cash" });
  assert.equal(quote.data.sale.items[0].actualQtySold, 24);
  const salePayload = { idempotencyKey: `opening-stock-sale-${suffix}`, items: [{ productId, quantity: 2, unit: "bulk" }], paymentMethod: "cash", expectedQuoteFingerprint: quote.data.quoteFingerprint };
  const staleBasketPayload = { ...salePayload, idempotencyKey: `opening-stock-stale-basket-${suffix}` };
  const first = await sales.call("submitOpeningStockSale")(salePayload);
  const retry = await sales.call("submitOpeningStockSale")(salePayload);
  assert.deepEqual(retry.data, first.data);
  await assert.rejects(() => sales.call("submitOpeningStockSale")({ ...salePayload, items: [{ productId, quantity: 3, unit: "bulk" }] }), failCode("already-exists"));
  const savedSale = await getDoc(doc(admin.db, "sales", first.data.saleId));
  assert.equal(savedSale.data()?.openingStock, true);
  assert.equal(savedSale.data()?.profit, null);
  assert.equal((await getDoc(doc(admin.db, "products", productId))).data()?.quantity, 0);
  const started = await admin.call("startOpeningStockCount")({ productId, expectedRevision: 1 });
  await assert.rejects(() => sales.call("quoteOpeningStockSale")({ items: [{ productId, quantity: 1, unit: "base" }], paymentMethod: "cash" }), failCode("failed-precondition"));
  await assert.rejects(() => setDoc(doc(sales.db, "products", productId), { quantity: 1 }, { merge: true }), (error) => error.code === "permission-denied");
  await assert.rejects(() => setDoc(doc(keeper.db, "stockReceipts", `opening-receipt-${suffix}`), { productId, quantityReceived: 1 }), (error) => error.code === "permission-denied");
  await assert.rejects(() => keeper.call("recordLegacyStockAdjustment")({ idempotencyKey: `opening-adjustment-${suffix}`, productId, batchId: "", adjustmentType: "Damaged", quantity: 1, unit: "Bottle", reason: "Synthetic", location: "Test", occurredAt: "2026-10-18T10:00" }), failCode("failed-precondition"));
  await admin.call("cancelOpeningStockCount")({ productId, expectedRevision: started.data.count.setupRevision });
  const restarted = await admin.call("startOpeningStockCount")({ productId, expectedRevision: 3 });
  const confirmed = await admin.call("confirmOpeningStockCount")({ productId, expectedRevision: restarted.data.count.setupRevision, batches: [{ reference: "Shelf A", baseQuantity: 100 }, { reference: "Shelf B", baseQuantity: 3 }] });
  assert.equal(confirmed.data.balance.totalBaseQuantity, 103);
  await assert.rejects(() => sales.call("submitOpeningStockSale")(staleBasketPayload), failCode("failed-precondition"), "a basket quoted before count approval must be revalidated");
  const balance = await getDoc(doc(admin.db, "openingStockBalances", productId));
  assert.equal(balance.data()?.costStatus, "unknown");
  assert.equal(balance.data()?.batches[0]?.expiryDate, null);
  const reloaded = await client("reloaded-sales", fixtureUsers.sales.email);
  const activatedProduct = (await getDoc(doc(reloaded.db, "products", productId))).data();
  assert.equal(activatedProduct?.quantity, 103);
  assert.equal(activatedProduct?.baseUnit, "Bottle");
  assert.equal(activatedProduct?.bulkUnit, "Carton");
  assert.equal(activatedProduct?.bulkEnabled, true);
  assert.equal(activatedProduct?.unitsPerBulk, 12);
  assert.equal(activatedProduct?.packagingNeedsReview, false);
  assert.equal(resolvePersistedProductSellingPrice(activatedProduct, "base"), 15);
  assert.equal(resolvePersistedProductSellingPrice(activatedProduct, "bulk"), 180);
  const verifiedPriceHandoff = await reloaded.call("checkLegacyPosPrice")({ productId, saleUnit: "base", quantity: 1 });
  assert.deepEqual(verifiedPriceHandoff.data, { status: "verified_opening_stock", saleUnit: "base", unitPricePesewas: 1500 });
  await assert.rejects(() => setDoc(doc(keeper.db, "stockReceipts", `verified-opening-receipt-${suffix}`), { productId, quantityReceived: 1 }), (error) => error.code === "permission-denied", "verified-opening receiving must use pending approval");
  const deliveryPayload = { idempotencyKey: `verified-opening-delivery-${suffix}`, productId, bulkQuantity: 2, looseBaseQuantity: 0, supplier: "Synthetic Supplier", invoiceNumber: `INV-${suffix}`, purchaseDate: "2026-12-18T12:00", paymentStatus: "Paid in Full", dueDate: "", notes: "", receivedBy: "Synthetic Keeper", totalPurchaseCostPesewas: 36000, additionalExpensesPesewas: 0, expiryDate: "" };
  const pendingDelivery = await keeper.call("submitVerifiedOpeningStockReceipt")(deliveryPayload);
  assert.equal((await keeper.call("submitVerifiedOpeningStockReceipt")(deliveryPayload)).data.receipt.id, pendingDelivery.data.receipt.id, "delivery retry is idempotent");
  assert.equal((await getDoc(doc(admin.db, "products", productId))).data()?.quantity, 103, "pending delivery cannot increase sellable stock");
  await assert.rejects(() => sales.call("approveVerifiedOpeningStockReceipt")({ receiptId: pendingDelivery.data.receipt.requestId, expectedRevision: 1 }), failCode("permission-denied"));
  await assert.rejects(() => manager.call("approveVerifiedOpeningStockReceipt")({ receiptId: pendingDelivery.data.receipt.requestId, expectedRevision: 2 }), failCode("aborted"));
  await manager.call("approveVerifiedOpeningStockReceipt")({ receiptId: pendingDelivery.data.receipt.requestId, expectedRevision: 1 });
  await manager.call("approveVerifiedOpeningStockReceipt")({ receiptId: pendingDelivery.data.receipt.requestId, expectedRevision: 1 });
  assert.equal((await getDoc(doc(admin.db, "products", productId))).data()?.quantity, 127, "approved delivery posts exactly once");
  const mixedLines = [{ productId, quantity: 3, unit: "bulk" }, { productId, quantity: 10, unit: "base" }];
  const checkout = await reloaded.call("quoteBasketCheckout")({ protocolVersion: 1, paymentMethod: "cash", items: mixedLines });
  assert.equal(checkout.data.route, "legacy");
  assert.equal(checkout.data.quote.sale.totalAmountPesewas, checkout.data.quote.sale.subtotalPesewas + Math.round(checkout.data.quote.sale.taxBreakdown.taxAmount * 100));
  assert.equal(checkout.data.quote.sale.items.reduce((sum, item) => sum + item.baseQuantity, 0), 46);
  const normalPayload = { idempotencyKey: `normal-opening-sale-${suffix}`, items: mixedLines, paymentMethod: "cash", expectedQuoteFingerprint: checkout.data.quote.quoteFingerprint };
  const normal = await reloaded.call("submitLegacySale")(normalPayload);
  await reloaded.call("submitLegacySale")(normalPayload);
  assert.equal(normal.data.sale.totalAmountPesewas, checkout.data.quote.sale.totalAmountPesewas);
  assert.equal((await getDoc(doc(admin.db, "products", productId))).data()?.quantity, 81);
  await assert.rejects(() => reloaded.call("quoteBasketCheckout")({ protocolVersion: 1, paymentMethod: "cash", items: [{ productId, quantity: 6, unit: "bulk" }, { productId, quantity: 10, unit: "base" }] }), failCode("failed-precondition"));
  const afterSaleReload = await client("after-sale-reload", fixtureUsers.sales.email);
  const afterSaleProduct = (await getDoc(doc(afterSaleReload.db, "products", productId))).data();
  assert.equal(afterSaleProduct?.quantity, 81);
  assert.equal(resolvePersistedProductSellingPrice(afterSaleProduct, "base"), 15);
  assert.equal(resolvePersistedProductSellingPrice(afterSaleProduct, "bulk"), 180);
  await assert.rejects(() => setDoc(doc(sales.db, "openingStockBalances", productId), { productId, totalBaseQuantity: 999 }), (error) => error.code === "permission-denied");
  console.log(`PASS: legacy receipt-conflict reconciliation, fresh-client checkout, provisional sales/retries/revisions, review/direct-write denial, and approved opening-stock activation verified in ${DEMO_EMULATOR_PROJECT_ID}.`);
} finally {
  await Promise.all(apps.map(async (app) => { await terminate(getFirestore(app)); await deleteApp(app); }));
}
