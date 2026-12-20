import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { deleteApp, initializeApp } from "firebase/app";
import { getAuth, signInWithEmailAndPassword, signOut } from "firebase/auth";
import { getFunctions, httpsCallable } from "firebase/functions";

const STAGING_PROJECT = "jyaano-staging";
if (process.env.GCLOUD_PROJECT !== STAGING_PROJECT || process.env.JYAANO_ALLOW_SYNTHETIC_STAGING !== "true") {
  throw new Error("Requires GCLOUD_PROJECT=jyaano-staging and JYAANO_ALLOW_SYNTHETIC_STAGING=true.");
}
if (Object.keys(process.env).some((key) => /EMULATOR/.test(key) && process.env[key])) throw new Error("This acceptance test must target deployed staging, not an emulator.");

const env = Object.fromEntries((await readFile(".env.staging", "utf8"))
  .split(/\r?\n/).map((line) => line.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean)
  .map(([, key, value]) => [key, value.replace(/^['"]|['"]$/g, "")]));
const firebaseConfig = {
  apiKey: env.VITE_FIREBASE_API_KEY,
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: env.VITE_FIREBASE_APP_ID
};
if (firebaseConfig.projectId !== STAGING_PROJECT || Object.values(firebaseConfig).some((value) => !value)) throw new Error("Staging Firebase client configuration is incomplete.");

const requireFunctions = createRequire(new URL("../functions/package.json", import.meta.url));
const { getApps, initializeApp: initializeAdminApp, deleteApp: deleteAdminApp } = requireFunctions("firebase-admin/app");
const { getAuth: getAdminAuth } = requireFunctions("firebase-admin/auth");
const { getFirestore } = requireFunctions("firebase-admin/firestore");
const suffix = crypto.randomUUID().replaceAll("-", "");
const userId = `synthetic-opening-handoff-admin-${suffix}`;
const productId = `synthetic-opening-handoff-jars-${suffix}`;
const email = `${userId}@synthetic.jyaano.test`;
const password = `Synthetic!${suffix.slice(0, 18)}`;
const adminApp = getApps()[0] || initializeAdminApp({ projectId: STAGING_PROJECT });
const db = getFirestore(adminApp);
const refs = [
  db.collection("products").doc(productId),
  db.collection("openingStockProducts").doc(productId),
  db.collection("openingStockCounts").doc(productId),
  db.collection("openingStockBalances").doc(productId),
  db.collection("users").doc(userId)
];
const failCode = (code) => (error) => String(error?.code || "").replace(/^functions\//, "") === code;
let clientApp;
let clientAuth;
let call;

async function signInFreshClient(label) {
  clientApp = initializeApp(firebaseConfig, `staging-opening-handoff-${label}-${suffix}`);
  clientAuth = getAuth(clientApp);
  await signInWithEmailAndPassword(clientAuth, email, password);
  const functions = getFunctions(clientApp, env.VITE_FIREBASE_FUNCTIONS_REGION || "us-central1");
  call = (name) => httpsCallable(functions, name);
}

try {
  const [secure, tax] = await Promise.all([db.collection("settings").doc("secureSales").get(), db.collection("settings").doc("tax").get()]);
  if (secure.data()?.enabled === true || !tax.exists) throw new Error("Staging is not in the required configured legacy checkout state.");
  await getAdminAuth(adminApp).createUser({ uid: userId, email, password, displayName: "Synthetic Opening Handoff Admin" });
  await db.collection("users").doc(userId).set({ uid: userId, email, fullName: "Synthetic Opening Handoff Admin", username: userId, role: "admin", active: true, isActive: true, syntheticFixture: true });
  await db.collection("products").doc(productId).set({
    id: productId, name: "Synthetic Opening Handoff 12L Jar", active: true, quantity: 0,
    baseUnit: "Each", bulkUnit: "Each", bulkEnabled: true, unitsPerBulk: 1,
    packagingNeedsReview: true, syntheticFixture: true
  });

  await signInFreshClient("initial");
  const setup = { productId, baseUnit: "Jar", bulkUnit: "Pallette", unitsPerBulk: 12, basePricePesewas: 8500, bulkPricePesewas: 100000, expectedRevision: 0, confirmUncounted: true };
  await call("configureOpeningStockProduct")(setup);
  await assert.rejects(() => call("checkLegacyPosPrice")({ productId, saleUnit: "base", quantity: 1 }), failCode("failed-precondition"));
  await assert.doesNotReject(() => call("quoteOpeningStockSale")({ items: [{ productId, quantity: 1, unit: "base" }], paymentMethod: "cash" }));

  const started = await call("startOpeningStockCount")({ productId, expectedRevision: 1 });
  await call("confirmOpeningStockCount")({ productId, expectedRevision: started.data.count.setupRevision, batches: [{ reference: "Synthetic shelf", baseQuantity: 12 }] });
  await signOut(clientAuth);
  await deleteApp(clientApp);
  clientApp = null;
  await signInFreshClient("full-refresh");

  const catalog = (await db.collection("products").doc(productId).get()).data();
  assert.deepEqual({ baseUnit: catalog?.baseUnit, bulkUnit: catalog?.bulkUnit, bulkEnabled: catalog?.bulkEnabled, unitsPerBulk: catalog?.unitsPerBulk, packagingNeedsReview: catalog?.packagingNeedsReview, quantity: catalog?.quantity }, { baseUnit: "Jar", bulkUnit: "Pallette", bulkEnabled: true, unitsPerBulk: 12, packagingNeedsReview: false, quantity: 12 });
  assert.deepEqual((await call("checkLegacyPosPrice")({ productId, saleUnit: "base", quantity: 1 })).data, { status: "verified_opening_stock", saleUnit: "base", unitPricePesewas: 8500 });
  assert.deepEqual((await call("checkLegacyPosPrice")({ productId, saleUnit: "bulk", quantity: 1 })).data, { status: "verified_opening_stock", saleUnit: "bulk", unitPricePesewas: 100000 });
  const single = await call("quoteBasketCheckout")({ protocolVersion: 1, paymentMethod: "cash", items: [{ productId, quantity: 1, unit: "base" }] });
  const bulk = await call("quoteBasketCheckout")({ protocolVersion: 1, paymentMethod: "cash", items: [{ productId, quantity: 1, unit: "bulk" }] });
  assert.equal(single.data.quote.sale.items[0].unitPricePesewas, 8500);
  assert.equal(bulk.data.quote.sale.items[0].unitPricePesewas, 100000);
  await assert.rejects(() => call("quoteBasketCheckout")({ protocolVersion: 1, paymentMethod: "cash", items: [{ productId, quantity: 1, unit: "bulk" }, { productId, quantity: 1, unit: "base" }] }), failCode("failed-precondition"));
  console.log(JSON.stringify({ pass: true, productId, checks: ["unverified opening workflow retained", "confirmed catalog setup cleared review flag", "fresh Single Jar quote GH₵85", "fresh Bulk Pallette quote GH₵1,000", "Pallette plus Jar demand rejected above 12"] }));
} finally {
  if (clientApp) {
    await signOut(clientAuth).catch(() => {});
    await deleteApp(clientApp).catch(() => {});
  }
  await Promise.all(refs.map((ref) => ref.delete().catch(() => {})));
  await getAdminAuth(adminApp).deleteUser(userId).catch(() => {});
  if (getApps().length === 1) await deleteAdminApp(adminApp).catch(() => {});
}
