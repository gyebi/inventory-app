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
import { resolveLegacyPriceInitialization } from "./legacyReceivingCore.js";

const productsCollection = collection(db, "products");
const salesCollection = collection(db, "sales");
const stockReceiptsCollection = collection(db, "stockReceipts");
const stockBatchesCollection = collection(db, "stockBatches");
const priceChangesCollection = collection(db, "priceChanges");
const stockAdjustmentsCollection = collection(db, "stockAdjustments");
const openingStockProductsCollection = collection(db, "openingStockProducts");
const openingStockBalancesCollection = collection(db, "openingStockBalances");
const openingStockReconciliationsCollection = collection(db, "openingStockReconciliations");
const openingStockReceiptRequestsCollection = collection(db, "openingStockReceiptRequests");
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

export async function fetchOpeningStockReconciliationsFromCloud() {
  try {
    const snapshot = await getDocs(query(openingStockReconciliationsCollection, limit(500)));
    return snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to load opening-stock reconciliation audits. Check your connection and try again.");
  }
}

export async function fetchOpeningStockReceiptRequestsFromCloud() {
  try {
    const snapshot = await getDocs(query(openingStockReceiptRequestsCollection, limit(500)));
    return snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to load pending opening-stock deliveries. Check your connection and try again.");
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
  try {
    return await runTransaction(db, async (transaction) => {
      const preparedLines = lines.map((line) => ({
        ...line,
        productId: String(line?.productId || "").trim(),
        quantityReceived: Number(line?.quantityReceived || 0),
        receiptRef: doc(stockReceiptsCollection)
      }));
      const linesByProduct = new Map();

      for (const line of preparedLines) {
        if (!line.productId || !Number.isFinite(line.quantityReceived) || line.quantityReceived < 1) {
          throw createAppError("Each received line needs a product and a positive quantity.", {
            code: "receive-stock/invalid-line",
            source: ERROR_FLAGS.SOURCE_VALIDATION
          });
        }
        const grouped = linesByProduct.get(line.productId) || [];
        grouped.push(line);
        linesByProduct.set(line.productId, grouped);
      }

      const productEntries = [...linesByProduct.keys()].map((productId) => ({ productId, ref: doc(db, "products", productId) }));
      const snapshots = await Promise.all(productEntries.map(async ({ productId, ref }) => ({ productId, ref, snapshot: await transaction.get(ref) })));
      const pricingByProduct = new Map();

      for (const { productId, ref, snapshot } of snapshots) {
        if (!snapshot.exists()) {
          throw createAppError("This product could not be found in Firestore. Refresh inventory and try again.", {
            code: "firestore/product-not-found",
            source: ERROR_FLAGS.SOURCE_FIRESTORE
          });
        }

        const product = snapshot.data() || {};
        let pricing;
        try {
          pricing = resolveLegacyPriceInitialization(
            product,
            linesByProduct.get(productId).map((line) => line.priceInitialization || {})
          );
        } catch (error) {
          throw createAppError(error.message, {
            code: "receive-stock/invalid-price-initialization",
            source: ERROR_FLAGS.SOURCE_VALIDATION
          });
        }

        const quantityReceived = linesByProduct.get(productId)
          .reduce((total, line) => total + line.quantityReceived, 0);
        const update = { quantity: increment(quantityReceived), updatedAt: serverTimestamp() };
        if (pricing.initializedBasePrice) update.sellingPrice = pricing.basePrice;
        if (pricing.initializedBulkPrice) update.bulkSellingPrice = pricing.bulkPrice;
        if (pricing.initializedBasePrice || pricing.initializedBulkPrice) {
          update.sellingPriceEffectiveDate = new Date().toISOString();
          update.sellingPriceUpdatedAt = update.sellingPriceEffectiveDate;
        }
        transaction.update(ref, update);
        pricingByProduct.set(productId, pricing);
      }

      const savedLines = preparedLines.map((line) => {
        const pricing = pricingByProduct.get(line.productId);
        transaction.set(line.receiptRef, {
          ...line.receipt,
          unitSellingPrice: pricing.basePrice,
          id: line.receiptRef.id,
          productId: line.productId,
          quantityReceived: line.quantityReceived,
          createdAt: serverTimestamp()
        });
        return {
          productId: line.productId,
          quantityReceived: line.quantityReceived,
          receiptId: line.receiptRef.id,
          batchId: line.receipt?.batchId,
          sellingPrice: pricing.basePrice,
          bulkSellingPrice: pricing.bulkPrice,
          bulkPricingEnabled: pricing.bulkEnabled
        };
      });

      return { lines: savedLines };
    });
  } catch (error) {
    throw normalizeFirebaseError(error, "Unable to save the purchase to Firestore. Check your connection and try again.");
  }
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
