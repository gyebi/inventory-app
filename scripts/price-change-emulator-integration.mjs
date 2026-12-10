import assert from "node:assert/strict";
import { initializeApp, deleteApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword } from "firebase/auth";
import { connectFirestoreEmulator, collection, getDocs, getFirestore, doc, getDoc } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, httpsCallable } from "firebase/functions";
import { LOCAL_EMULATOR_ENDPOINTS, SYNTHETIC_EMULATOR_FIREBASE_CONFIG, assertLocalEmulatorTarget } from "../js/utils/emulatorConfig.mjs";

assertLocalEmulatorTarget(process.env.GCLOUD_PROJECT, LOCAL_EMULATOR_ENDPOINTS);
const apps = [];
async function client(name, email) {
  const app = initializeApp(SYNTHETIC_EMULATOR_FIREBASE_CONFIG, `price-change-${name}-${Date.now()}-${Math.random()}`); apps.push(app);
  const auth = getAuth(app); const db = getFirestore(app); const functions = getFunctions(app, "us-central1");
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true }); connectFirestoreEmulator(db, "127.0.0.1", 8080); connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  await signInWithEmailAndPassword(auth, email, "DemoPass!123"); return { db, call: (name) => httpsCallable(functions, name) };
}
const code = (error) => String(error?.code || "").replace(/^functions\//, "");
const manager = await client("manager", "manager@demo.jyaano.test"); const managerTwo = await client("manager-two", "manager@demo.jyaano.test"); const sales = await client("sales", "sales@demo.jyaano.test");
const before = (await getDoc(doc(manager.db, "products", "demo-water"))).data();
const request = { productId: "demo-water", expectedPrices: { basePricePesewas: 600, bulkPricePesewas: 7200 }, changes: { basePricePesewas: 650, bulkPricePesewas: 7500 }, notes: "emulator price test" };
try {
  const originalQuote = await sales.call("quoteSecureSale")({ items: [{ productId: "demo-water", quantity: 1, unit: "base" }], paymentMethod: "cash" }); assert.equal(originalQuote.data.sale.items[0].unitPricePesewas, 600);
  const saved = await manager.call("updateProductPrices")(request); assert.equal(saved.data.committed, true);
  const product = (await getDoc(doc(manager.db, "products", "demo-water"))).data(); assert.equal(product.sellingPricePesewas, 650); assert.equal(product.bulkSellingPricePesewas, 7500); assert.equal(product.quantity, before.quantity); assert.equal(product.costPrice, before.costPrice);
  await assert.rejects(() => sales.call("submitSecureSale")({ idempotencyKey: `price-change-stale-${Date.now()}`, items: [{ productId: "demo-water", quantity: 1, unit: "base" }], paymentMethod: "cash", expectedQuoteFingerprint: originalQuote.data.quoteFingerprint }), (error) => code(error) === "failed-precondition");
  const quote = await sales.call("quoteSecureSale")({ items: [{ productId: "demo-water", quantity: 1, unit: "base" }], paymentMethod: "cash" }); assert.equal(quote.data.sale.items[0].unitPricePesewas, 650);
  await assert.rejects(() => manager.call("updateProductPrices")(request), (error) => code(error) === "aborted");
  const concurrent = await Promise.allSettled([
    manager.call("updateProductPrices")({ productId: "demo-water", expectedPrices: { basePricePesewas: 650 }, changes: { basePricePesewas: 660 }, notes: "concurrent one" }),
    managerTwo.call("updateProductPrices")({ productId: "demo-water", expectedPrices: { basePricePesewas: 650 }, changes: { basePricePesewas: 670 }, notes: "concurrent two" })
  ]);
  assert.equal(concurrent.filter((entry) => entry.status === "fulfilled").length, 1); assert.equal(concurrent.filter((entry) => entry.status === "rejected" && code(entry.reason) === "aborted").length, 1);
  await assert.rejects(() => sales.call("updateProductPrices")({ ...request, expectedPrices: { basePricePesewas: 650 }, changes: { basePricePesewas: 700 } }), (error) => code(error) === "permission-denied");
  const audits = await getDocs(collection(manager.db, "priceChanges")); assert.equal(audits.docs.filter((entry) => entry.data().notes === "emulator price test").length, 1); assert.equal(audits.docs.filter((entry) => /^concurrent /.test(entry.data().notes || "")).length, 1);
  console.log("PASS: atomic manager price change, stale/unauthorized rejection, and immediate secure POS quote verified.");
} finally { await Promise.all(apps.map((app) => deleteApp(app))); }
