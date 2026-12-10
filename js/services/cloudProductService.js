import { db } from "../firebase.js";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  increment,
  runTransaction,
  query,
  serverTimestamp,
  setDoc,
  writeBatch
} from "firebase/firestore";
import { createAppError, ERROR_FLAGS, normalizeFirebaseError } from "../utils/errorUtils.js";
import { getClientWritableQuantityProjection } from "./authoritativeInventory.js";

const productsCollection = collection(db, "products");
const salesCollection = collection(db, "sales");
const stockReceiptsCollection = collection(db, "stockReceipts");
const stockBatchesCollection = collection(db, "stockBatches");
const priceChangesCollection = collection(db, "priceChanges");
const stockAdjustmentsCollection = collection(db, "stockAdjustments");
const openingStockProductsCollection = collection(db, "openingStockProducts");
const openingStockBalancesCollection = collection(db, "openingStockBalances");
const secureSalesSettingsRef = doc(db, "settings", "secureSales");
const weeklyStocktakingSettingsRef = doc(db, "settings", "weeklyStocktaking");

export async function assertLegacyStockWriteAllowed() {
  const snapshot = await getDoc(secureSalesSettingsRef);

  if (snapshot.exists() && snapshot.data()?.enabled === true) {
    throw createAppError(
      "Secure inventory mode is enabled. This legacy stock-writing path is unavailable until the secure receiving and adjustment workflow is used.",
      {
        code: "secure-sales/legacy-stock-write-disabled",
        source: ERROR_FLAGS.SOURCE_VALIDATION
      }
    );
  }
}

const toOptionalPositiveNumber = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : undefined;
};

export const toCloudProduct = (product) => ({
  name: product.name,
  category: product.category || "",
  baseUnit: product.baseUnit || "Bottle",
  ...(product.bulkEnabled === false
    ? { bulkEnabled: false, bulkUnit: null, unitsPerBulk: null, bulkSellingPrice: null }
    : {
      ...(product.bulkEnabled === true ? { bulkEnabled: true } : {}),
      bulkUnit: product.bulkUnit || "Carton",
      unitsPerBulk: Number(product.unitsPerBulk || 1)
    }),
  lowStockThreshold: Number(product.lowStockThreshold || 10),
  // quantity and sellableQuantity are server-authoritative projections for v2.
  // Omit them from all browser product writes so a local reconstruction cannot
  // persist an aggregate back over the server value.
  ...(Number(product.inventorySchemaVersion) === 2 ? {
    inventorySchemaVersion: 2
  } : {}),
  ...getClientWritableQuantityProjection(product),
  ...(toOptionalPositiveNumber(product.costPrice) !== undefined ? { costPrice: toOptionalPositiveNumber(product.costPrice) } : {}),
  ...(toOptionalPositiveNumber(product.bulkCostPrice) !== undefined ? { bulkCostPrice: toOptionalPositiveNumber(product.bulkCostPrice) } : {}),
  ...(toOptionalPositiveNumber(product.sellingPrice) !== undefined ? { sellingPrice: toOptionalPositiveNumber(product.sellingPrice) } : {}),
  ...(product.bulkEnabled === false ? {} : toOptionalPositiveNumber(product.bulkSellingPrice) !== undefined ? { bulkSellingPrice: toOptionalPositiveNumber(product.bulkSellingPrice) } : {}),
  ...(product.sellingPriceEffectiveDate ? { sellingPriceEffectiveDate: product.sellingPriceEffectiveDate } : {}),
  ...(product.sellingPriceUpdatedAt ? { sellingPriceUpdatedAt: product.sellingPriceUpdatedAt } : {}),
  updatedAt: serverTimestamp()
});

const fromCloudProduct = (snapshot) => ({
  id: snapshot.id,
  ...snapshot.data()
});

export async function saveProductToCloud(product) {
  await assertLegacyStockWriteAllowed();
  const productRef = doc(db, "products", product.id);

  try {
    await setDoc(
      productRef,
      {
        ...toCloudProduct(product),
        createdAt: product.createdAt || serverTimestamp()
      },
      { merge: true }
    );
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to save the product to Firestore. Check your connection and try again.");
  }

  return productRef;
}

export async function fetchProductsFromCloud() {
  try {
    const snapshot = await getDocs(productsCollection);
    return snapshot.docs.map(fromCloudProduct);
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to load products from Firestore. Check your connection and try again.");
  }
}

export async function fetchStockReceiptsFromCloud() {
  try {
    const snapshot = await getDocs(stockReceiptsCollection);
    return snapshot.docs.map((entry) => ({
      id: entry.id,
      ...entry.data()
    }));
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to load stock receipts from Firestore. Check your connection and try again.");
  }
}

export async function fetchStockBatchesFromCloud() {
  try {
    const snapshot = await getDocs(stockBatchesCollection);
    return snapshot.docs.map((entry) => ({
      id: entry.id,
      ...entry.data()
    }));
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to load authoritative stock batches from Firestore. Check your connection and try again.");
  }
}

export async function fetchSalesFromCloud() {
  try {
    const snapshot = await getDocs(salesCollection);
    return snapshot.docs.map((entry) => ({
      id: entry.id,
      ...entry.data()
    }));
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to load sales from Firestore. Check your connection and try again.");
  }
}

export async function fetchStockAdjustmentsFromCloud() {
  try {
    const snapshot = await getDocs(stockAdjustmentsCollection);
    return snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to load stock adjustments from Firestore. Check your connection and try again.");
  }
}

export async function fetchOpeningStockProductsFromCloud() {
  try {
    const snapshot = await getDocs(query(openingStockProductsCollection, limit(500)));
    return snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to load opening-stock setup. Check your connection and try again.");
  }
}

export async function fetchOpeningStockBalancesFromCloud() {
  try {
    const snapshot = await getDocs(query(openingStockBalancesCollection, limit(500)));
    return snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to load opening-stock balances. Check your connection and try again.");
  }
}

export async function fetchWeeklyStocktakingSettingsFromCloud() {
  try {
    const snapshot = await getDoc(weeklyStocktakingSettingsRef);
    return snapshot.exists() ? snapshot.data() : null;
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to load weekly stocktaking settings from Firestore.");
  }
}

export async function fetchPriceChangesFromCloud() {
  try {
    const snapshot = await getDocs(priceChangesCollection);
    return snapshot.docs.map((entry) => ({
      id: entry.id,
      ...entry.data()
    }));
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to load price changes from Firestore. Check your connection and try again.");
  }
}

export async function savePriceChangeToCloud(priceChange) {
  const priceChangeRef = doc(db, "priceChanges", priceChange.id);

  try {
    await setDoc(
      priceChangeRef,
      {
        ...priceChange,
        createdAt: priceChange.createdAt || serverTimestamp()
      },
      { merge: true }
    );
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to save the price change to Firestore. Check your connection and try again.");
  }

  return priceChangeRef;
}

export async function savePriceChangeAndProductToCloud(priceChange, product) {
  const priceChangeRef = doc(db, "priceChanges", priceChange.id);
  const productRef = doc(db, "products", product.id);
  const batch = writeBatch(db);

  batch.set(
    priceChangeRef,
    {
      ...priceChange,
      createdAt: priceChange.createdAt || serverTimestamp()
    },
    { merge: true }
  );

  batch.set(
    productRef,
    {
      ...toCloudProduct(product),
      createdAt: product.createdAt || serverTimestamp()
    },
    { merge: true }
  );

  try {
    await batch.commit();
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to save the price change to Firestore. Check your connection and try again.");
  }

  return {
    priceChangeRef,
    productRef
  };
}

export async function receiveStockInCloudTransaction({
  productId,
  quantityReceived,
  receipt
}) {
  await assertLegacyStockWriteAllowed();
  const productRef = doc(db, "products", productId);
  const receiptRef = doc(stockReceiptsCollection);
  const receivedQuantity = Number(quantityReceived || 0);
  const batch = writeBatch(db);

  batch.update(productRef, {
    quantity: increment(receivedQuantity),
    updatedAt: serverTimestamp()
  });

  batch.set(receiptRef, {
    ...receipt,
    id: receiptRef.id,
    productId,
    quantityReceived: receivedQuantity,
    createdAt: serverTimestamp()
  });

  try {
    await batch.commit();
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to save the stock receipt to Firestore. Check your connection and try again.");
  }

  return {
    id: productId,
    quantityReceived: receivedQuantity,
    receiptId: receiptRef.id
  };
}

export async function receivePurchaseInCloudTransaction({ lines = [] }) {
  await assertLegacyStockWriteAllowed();
  const batch = writeBatch(db);
  const savedLines = [];

  lines.forEach((line) => {
    const productRef = doc(db, "products", line.productId);
    const receiptRef = doc(stockReceiptsCollection);
    const receivedQuantity = Number(line.quantityReceived || 0);

    batch.update(productRef, {
      quantity: increment(receivedQuantity),
      updatedAt: serverTimestamp()
    });

    batch.set(receiptRef, {
      ...line.receipt,
      id: receiptRef.id,
      productId: line.productId,
      quantityReceived: receivedQuantity,
      createdAt: serverTimestamp()
    });

    savedLines.push({
      productId: line.productId,
      quantityReceived: receivedQuantity,
      receiptId: receiptRef.id,
      batchId: line.receipt?.batchId
    });
  });

  try {
    await batch.commit();
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to save the purchase to Firestore. Check your connection and try again.");
  }

  return {
    lines: savedLines
  };
}

export async function submitSaleToCloudTransaction({
  sale,
  stockDeductions
}) {
  await assertLegacyStockWriteAllowed();
  const saleRef = doc(db, "sales", sale.id);
  const deductionsByProduct = stockDeductions.reduce((map, deduction) => {
    map.set(
      deduction.productId,
      (map.get(deduction.productId) || 0) + Number(deduction.quantity || 0)
    );
    return map;
  }, new Map());

  try {
    return await runTransaction(db, async (transaction) => {
      const productSnapshots = [];

      for (const [productId, quantity] of deductionsByProduct.entries()) {
        const productRef = doc(db, "products", productId);
        const productSnapshot = await transaction.get(productRef);

        if (!productSnapshot.exists()) {
          throw createAppError("This product could not be found in Firestore. Refresh inventory and try again.", {
            code: "firestore/product-not-found",
            source: ERROR_FLAGS.SOURCE_FIRESTORE
          });
        }

        const productData = productSnapshot.data();
        const currentQuantity = Number(productData.quantity || 0);

        if (currentQuantity < quantity) {
          throw createAppError(`Not enough stock for ${productData.name || "this product"}. Refresh inventory and try again.`, {
            code: "inventory/insufficient-cloud-stock",
            source: ERROR_FLAGS.SOURCE_FIRESTORE
          });
        }

        productSnapshots.push({
          productRef,
          productData,
          quantity
        });
      }

      for (const { productRef, productData, quantity } of productSnapshots) {
        transaction.update(productRef, {
          quantity: Number(productData.quantity || 0) - quantity,
          updatedAt: serverTimestamp()
        });
      }

      transaction.set(saleRef, {
        ...sale,
        cloudSyncedAt: serverTimestamp()
      });
    });
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to complete the sale in Firestore. Check stock availability and try again.");
  }
}
