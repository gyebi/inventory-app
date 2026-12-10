import assert from "node:assert/strict";
import { deleteApp, initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword } from "firebase/auth";
import { connectFirestoreEmulator, doc, getDoc, getFirestore, runTransaction, setDoc, terminate } from "firebase/firestore";
import {
  DEMO_EMULATOR_PROJECT_ID,
  LOCAL_EMULATOR_ENDPOINTS,
  SYNTHETIC_EMULATOR_FIREBASE_CONFIG,
  assertLocalEmulatorTarget
} from "../js/utils/emulatorConfig.mjs";
import { resolveLegacyPriceInitialization } from "../js/services/legacyReceivingCore.js";

assertLocalEmulatorTarget(process.env.GCLOUD_PROJECT, LOCAL_EMULATOR_ENDPOINTS);

const suffix = `${Date.now()}`;
const apps = [];

async function managerClient(name) {
  const app = initializeApp(SYNTHETIC_EMULATOR_FIREBASE_CONFIG, `legacy-receiving-price-${name}-${suffix}`);
  apps.push(app);
  const auth = getAuth(app);
  const db = getFirestore(app);
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  await signInWithEmailAndPassword(auth, "manager@demo.jyaano.test", "DemoPass!123");
  return db;
}

async function receiveWithPriceInitialization(db, productId, candidates, { afterRead } = {}) {
  return runTransaction(db, async (transaction) => {
    const productRef = doc(db, "products", productId);
    const snapshot = await transaction.get(productRef);
    const product = snapshot.data();
    const pricing = resolveLegacyPriceInitialization(product, candidates);
    await afterRead?.();
    transaction.update(productRef, {
      quantity: Number(product.quantity || 0) + 1,
      ...(pricing.initializedBasePrice ? { sellingPrice: pricing.basePrice } : {}),
      ...(pricing.initializedBulkPrice ? { bulkSellingPrice: pricing.bulkPrice } : {})
    });
    return pricing;
  });
}

const primary = await managerClient("primary");
const concurrent = await managerClient("concurrent");

try {
  // This disposable emulator fixture defaults to secure mode. The legacy
  // receiving transaction is intentionally unavailable there, so enable its
  // existing legacy mode only for this isolated check.
  await setDoc(doc(primary, "settings", "secureSales"), { enabled: false }, { merge: true });

  const independentId = `legacy-independent-${suffix}`;
  await setDoc(doc(primary, "products", independentId), {
    name: "Synthetic independent price water", baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12, quantity: 0, active: true
  });
  const independent = await receiveWithPriceInitialization(primary, independentId, [{ baseSellingPrice: "3", bulkSellingPrice: "32" }]);
  assert.equal(independent.basePrice, 3);
  assert.equal(independent.bulkPrice, 32);
  const independentSaved = (await getDoc(doc(primary, "products", independentId))).data();
  assert.equal(independentSaved.sellingPrice, 3);
  assert.equal(independentSaved.bulkSellingPrice, 32);

  const concurrentId = `legacy-concurrent-${suffix}`;
  await setDoc(doc(primary, "products", concurrentId), {
    name: "Synthetic concurrent price water", baseUnit: "Bottle", bulkUnit: "Pack", unitsPerBulk: 12, quantity: 0, active: true
  });
  let firstRead;
  const firstReadReached = new Promise((resolve) => { firstRead = resolve; });
  let continueReceive;
  const allowReceiveToContinue = new Promise((resolve) => { continueReceive = resolve; });
  let attempts = 0;
  const receive = receiveWithPriceInitialization(
    primary,
    concurrentId,
    [{ baseSellingPrice: "3", bulkSellingPrice: "32" }],
    {
      afterRead: async () => {
        attempts += 1;
        if (attempts === 1) {
          firstRead();
          await allowReceiveToContinue;
        }
      }
    }
  );
  await firstReadReached;
  await runTransaction(concurrent, async (transaction) => {
    transaction.update(doc(concurrent, "products", concurrentId), { sellingPrice: 4, bulkSellingPrice: 40 });
  });
  continueReceive();
  const retried = await receive;
  const concurrentSaved = (await getDoc(doc(primary, "products", concurrentId))).data();
  assert.ok(attempts >= 2, "the receiving transaction must retry after the concurrent write");
  assert.deepEqual(retried, {
    basePrice: 4,
    bulkPrice: 40,
    bulkEnabled: true,
    initializedBasePrice: false,
    initializedBulkPrice: false
  });
  assert.equal(concurrentSaved.sellingPrice, 4);
  assert.equal(concurrentSaved.bulkSellingPrice, 40);
  assert.equal(concurrentSaved.quantity, 1);

  console.log(`PASS: legacy receiving price initialization and concurrent-price preservation verified in ${DEMO_EMULATOR_PROJECT_ID}.`);
} finally {
  await Promise.all(apps.map(async (app) => {
    await terminate(getFirestore(app));
    await deleteApp(app);
  }));
}
