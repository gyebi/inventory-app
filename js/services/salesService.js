import { getState, setState } from "../state.js";
import { submitSaleToCloudTransaction } from "./cloudProductService.js";
import { getDisplayUnit, toBaseUnit } from "../utils/unitConverter.js";
import { createAppError, ERROR_FLAGS } from "../utils/errorUtils.js";
import { getCurrentUser } from "./authService.js";
import { buildSaleSyncMetadata, getSaleSyncStatus } from "./syncService.js";
import { isSecureSalesEnabled, quoteSecureCheckout, submitSecureCheckout } from "./secureCheckoutService.js";
import { quoteOpeningStockCheckout, submitOpeningStockCheckout } from "./openingStockCheckoutService.js";
import { quoteProvisionalOpeningStockCheckout, submitProvisionalOpeningStockCheckout } from "./provisionalOpeningStockCheckoutService.js";
import { normalizeLegacySalePaymentMethod } from "./legacySalePayment.js";

const browserTestCheckout = () => import.meta.env.MODE === "emulator"
  ? globalThis.__jyaanoBrowserTestCheckout || null
  : null;

const createSaleId = () => {
  return `CDV-${Date.now()}-${String(Math.floor(Math.random() * 1000)).padStart(3, "0")}`;
};

const parseExpiryDate = (value) => {
  if (!value) {
    return null;
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(`${value}T23:59:59.999`);
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const isBatchExpired = (expiryDate) => {
  const parsedExpiry = parseExpiryDate(expiryDate);
  return parsedExpiry ? parsedExpiry < new Date() : false;
};

const getSellableBatches = (stockBatches, productId) => {
  return stockBatches
    .filter((batch) => batch.productId === productId && (batch.quantity || 0) > 0 && !isBatchExpired(batch.expiryDate))
    .sort((left, right) => {
      const leftExpiry = parseExpiryDate(left.expiryDate);
      const rightExpiry = parseExpiryDate(right.expiryDate);
      const leftTime = leftExpiry ? leftExpiry.getTime() : Number.MAX_SAFE_INTEGER;
      const rightTime = rightExpiry ? rightExpiry.getTime() : Number.MAX_SAFE_INTEGER;

      if (leftTime !== rightTime) {
        return leftTime - rightTime;
      }

      return new Date(left.receivedAt || 0).getTime() - new Date(right.receivedAt || 0).getTime();
    });
};

const allocateBatchStock = (sellableBatches, quantityToSell) => {
  let remaining = quantityToSell;
  const batchAllocations = [];

  for (const batch of sellableBatches) {
    if (remaining <= 0) {
      break;
    }

    const quantityTaken = Math.min(batch.quantity, remaining);

    if (quantityTaken <= 0) {
      continue;
    }

    batch.quantity -= quantityTaken;
    remaining -= quantityTaken;
    batchAllocations.push({
      batchId: batch.id,
      quantity: quantityTaken,
      expiryDate: batch.expiryDate || ""
    });
  }

  if (remaining > 0) {
    throw createAppError("Not enough sellable stock is available in unexpired batches. Receive fresh stock or reduce the sale quantity.", {
      code: "inventory/insufficient-unexpired-stock",
      source: ERROR_FLAGS.SOURCE_VALIDATION
    });
  }
  return batchAllocations;
};

const previewBatchAllocations = (sellableBatches, quantityToSell) => {
  let remaining = quantityToSell;
  const batchAllocations = [];

  for (const batch of sellableBatches) {
    if (remaining <= 0) {
      break;
    }

    const quantityTaken = Math.min(batch.quantity, remaining);

    if (quantityTaken <= 0) {
      continue;
    }

    remaining -= quantityTaken;
    batchAllocations.push({
      batchId: batch.id,
      quantity: quantityTaken,
      expiryDate: batch.expiryDate || ""
    });
  }

  if (remaining > 0) {
    throw createAppError("Not enough sellable stock is available in unexpired batches. Receive fresh stock or reduce the sale quantity.", {
      code: "inventory/insufficient-unexpired-stock",
      source: ERROR_FLAGS.SOURCE_VALIDATION
    });
  }

  return batchAllocations;
};

const getUnitPrices = (product, saleUnitType) => {
  const resolveCurrentSellingPrice = window.app?.resolveCurrentSellingPrice;

  if (saleUnitType === "bulk") {
    return {
      unitCostPrice: Number(product.bulkCostPrice ?? (Number(product.costPrice || 0) * Number(product.unitsPerBulk || 1))),
      unitSellingPrice: typeof resolveCurrentSellingPrice === "function"
        ? resolveCurrentSellingPrice(product, "bulk")
        : Number(product.bulkSellingPrice ?? ((product.sellingPrice || 0) * (product.unitsPerBulk || 1)))
    };
  }

  return {
    unitCostPrice: Number(product.costPrice || 0),
    unitSellingPrice: typeof resolveCurrentSellingPrice === "function"
      ? resolveCurrentSellingPrice(product, "base")
      : Number(product.sellingPrice || 0)
  };
};

const getApprovedUnitPrices = (product, saleUnitType) => {
  const prices = getUnitPrices(product, saleUnitType);

  if (!Number.isFinite(prices.unitSellingPrice) || prices.unitSellingPrice <= 0) {
    throw createAppError(`A valid approved ${saleUnitType === "bulk" ? "bulk" : "base"} selling price is required before checkout.`, {
      code: "sale/invalid-selling-price",
      source: ERROR_FLAGS.SOURCE_VALIDATION
    });
  }

  return prices;
};

const getTaxDefaults = () => ({
  enabled: true,
  vatRate: 15,
  nhilRate: 2.5,
  getfundRate: 2.5,
  withholdingVatRate: 7,
  effectiveDate: null,
  taxMode: "standard",
  pricingBasis: "exclusive",
  pricingCalculationVersion: 2
});

const normalizeTaxSettings = (taxSettings = {}) => {
  const defaults = getTaxDefaults();

  return {
    ...defaults,
    ...taxSettings,
    enabled: taxSettings.enabled !== false,
    vatRate: Number(taxSettings.vatRate ?? defaults.vatRate),
    nhilRate: Number(taxSettings.nhilRate ?? defaults.nhilRate),
    getfundRate: Number(taxSettings.getfundRate ?? defaults.getfundRate),
    withholdingVatRate: Number(taxSettings.withholdingVatRate ?? defaults.withholdingVatRate),
    taxMode: String(taxSettings.taxMode || defaults.taxMode),
    effectiveDate: taxSettings.effectiveDate || null,
    pricingBasis: taxSettings.pricingBasis === "inclusive" ? "inclusive" : "exclusive",
    pricingCalculationVersion: 2
  };
};

const calculateTaxBreakdown = (subtotal, taxSettings = {}) => {
  const settings = normalizeTaxSettings(taxSettings);
  // Keep legacy-browser drafts compatible with callable sales: use integer
  // pesewas and the same largest-remainder allocation rule.
  const enteredPesewas = Math.round(Number(subtotal || 0) * 100);
  const rate = (value) => Math.round(Number(value || 0) * 100);
  const output = (net, vat, nhil, getfund) => {
    const taxPesewas = vat + nhil + getfund;
    const totalPesewas = settings.pricingBasis === "inclusive" ? enteredPesewas : net + taxPesewas;
    return { subtotal: net / 100, netAmount: net / 100, grossAmount: totalPesewas / 100,
      vatRate: settings.vatRate, nhilRate: settings.nhilRate, getfundRate: settings.getfundRate,
      withholdingVatRate: settings.withholdingVatRate,
      vatAmount: vat / 100, nhilAmount: nhil / 100, getfundAmount: getfund / 100,
      withholdingVatAmount: Math.round(net * rate(settings.withholdingVatRate) / 10000) / 100,
      taxAmount: taxPesewas / 100, totalAmount: totalPesewas / 100,
      subtotalPesewas: net, netAmountPesewas: net, grossAmountPesewas: totalPesewas,
      taxAmountPesewas: taxPesewas, totalAmountPesewas: totalPesewas,
      pricingBasis: settings.pricingBasis, pricingCalculationVersion: 2,
      taxMode: settings.taxMode, enabled: settings.enabled && settings.taxMode !== "exempt", effectiveDate: settings.effectiveDate };
  };

  if (!settings.enabled || settings.taxMode === "exempt") {
    return { ...output(enteredPesewas, 0, 0, 0), enabled: false };
  }

  const rates = settings.taxMode === "zeroRated" ? [0, 0, 0] : [rate(settings.vatRate), rate(settings.nhilRate), rate(settings.getfundRate)];
  if (settings.pricingBasis !== "inclusive") return output(enteredPesewas,
    Math.round(enteredPesewas * rates[0] / 10000), Math.round(enteredPesewas * rates[1] / 10000), Math.round(enteredPesewas * rates[2] / 10000));
  const net = Math.floor(enteredPesewas * 10000 / (10000 + rates.reduce((sum, value) => sum + value, 0)));
  const parts = rates.map((value, index) => ({ index, whole: Math.floor(net * value / 10000), remainder: (net * value) % 10000 }));
  let remaining = enteredPesewas - net - parts.reduce((sum, part) => sum + part.whole, 0);
  parts.sort((left, right) => right.remainder - left.remainder || left.index - right.index);
  while (remaining-- > 0) parts[(enteredPesewas - net - 1 - remaining) % parts.length].whole += 1;
  const components = [0, 0, 0]; parts.forEach((part) => { components[part.index] = part.whole; });
  return output(net, ...components);
};

const resolveSaleUnitType = (product, unit) => {
  if (unit === "bulk" || unit === product.bulkUnit) {
    return "bulk";
  }

  if (unit === "base" || unit === product.baseUnit) {
    return "base";
  }

  throw createAppError("The selected sale unit is not valid for this product. Choose base or bulk unit and try again.", {
    code: "sale/invalid-unit",
    source: ERROR_FLAGS.SOURCE_VALIDATION
  });
};

const createLegacySale = (cartItems = [], paymentMethod = "Cash") => {
  const state = getState();
  const currentUser = getCurrentUser();
  let normalizedPaymentMethod;

  try {
    normalizedPaymentMethod = normalizeLegacySalePaymentMethod(paymentMethod);
  } catch (error) {
    throw createAppError(error.message, {
      code: "sale/invalid-payment-method",
      source: ERROR_FLAGS.SOURCE_VALIDATION
    });
  }
  const stockBatches = Array.isArray(state.stock) ? state.stock : [];
  const taxSettings = normalizeTaxSettings(state.settings?.tax);
  const saleDrafts = [];
  let totalAmount = 0;
  let profit = 0;
  let totalCost = 0;
  let hasUnknownAllocatedCost = false;

  if (!Array.isArray(cartItems) || cartItems.length === 0) {
    throw createAppError("Add at least one item before recording a sale.", {
      code: "sale/empty-cart",
      source: ERROR_FLAGS.SOURCE_VALIDATION
    });
  }

  for (const cartItem of cartItems) {
    const { productId, quantity, unit = "base" } = cartItem;
    const product = state.products.find((item) => item.id === productId);

    if (!product) {
      throw createAppError("One of the selected products could not be found. Refresh inventory and try again.", {
        code: "sale/product-not-found",
        source: ERROR_FLAGS.SOURCE_VALIDATION
      });
    }

    if (Number(product.inventorySchemaVersion) === 2) {
      throw createAppError("Authoritative v2 stock can only be sold through secure checkout.", {
        code: "inventory/authoritative-v2-legacy-sale-blocked",
        source: ERROR_FLAGS.SOURCE_VALIDATION
      });
    }

    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw createAppError("Quantity must be a whole number greater than zero.", {
        code: "sale/invalid-quantity",
        source: ERROR_FLAGS.SOURCE_VALIDATION
      });
    }

    const normalizedSaleUnit = resolveSaleUnitType(product, unit);
    const actualQtySold = toBaseUnit(product, quantity, normalizedSaleUnit);
    const displayUnit = getDisplayUnit(product, unit);
    const { unitCostPrice, unitSellingPrice } = getApprovedUnitPrices(product, normalizedSaleUnit);
    const sellableBatches = getSellableBatches(stockBatches, product.id);
    const sellableQuantity = sellableBatches.reduce((sum, batch) => sum + (batch.quantity || 0), 0);

    if (actualQtySold > sellableQuantity) {
      throw createAppError(`Not enough sellable stock available for ${product.name}. Current sellable stock is ${sellableQuantity} ${product.baseUnit}(s).`, {
        code: "inventory/insufficient-stock",
        source: ERROR_FLAGS.SOURCE_VALIDATION
      });
    }

    const itemTotal = unitSellingPrice * quantity;
    const itemProfit = (unitSellingPrice - unitCostPrice) * quantity;
    const batchAllocations = previewBatchAllocations(sellableBatches, actualQtySold);
    const unknownCostBatchIds = new Set(
      sellableBatches
        .filter((batch) => batch.costStatus === "unknown"
          || batch.openingStockBalance === true
          || batch.unitCost === null)
        .map((batch) => batch.id)
    );
    if (batchAllocations.some((allocation) => unknownCostBatchIds.has(allocation.batchId))) {
      hasUnknownAllocatedCost = true;
    }
    saleDrafts.push({
      product,
      sellableBatches,
      productId: product.id,
      name: product.name,
      quantity,
      saleUnit: normalizedSaleUnit,
      unit: displayUnit,
      unitPrice: unitSellingPrice,
      total: itemTotal,
      actualQtySold,
      batchAllocations
    });

    totalAmount += itemTotal;
    profit += itemProfit;
    totalCost += unitCostPrice * quantity;
  }

  const taxBreakdown = calculateTaxBreakdown(totalAmount, taxSettings);
  // In inclusive mode the entered total contains a tax liability. Profit is
  // always net revenue less known cost, never gross proceeds less cost.
  profit = taxBreakdown.netAmount - totalCost;

  const sale = /** @type {any} */ ({
    id: createSaleId(),
    items: saleDrafts.map((item) => ({
      productId: item.productId,
      name: item.name,
      quantity: item.quantity,
      saleUnit: item.saleUnit,
      unit: item.unit,
      unitPrice: item.unitPrice,
      total: item.total,
      actualQtySold: item.actualQtySold,
      batchAllocations: item.batchAllocations
    })),
    subtotalAmount: taxBreakdown.subtotal,
    netAmount: taxBreakdown.netAmount,
    grossAmount: taxBreakdown.grossAmount,
    netAmountPesewas: taxBreakdown.netAmountPesewas,
    grossAmountPesewas: taxBreakdown.grossAmountPesewas,
    pricingBasis: taxBreakdown.pricingBasis,
    pricingCalculationVersion: taxBreakdown.pricingCalculationVersion,
    taxBreakdown,
    totalAmount: taxBreakdown.totalAmount,
    paymentMethod: normalizedPaymentMethod,
    profit: hasUnknownAllocatedCost ? null : profit,
    createdAt: new Date().toISOString(),
    createdBy: currentUser
      ? {
          id: currentUser.id || currentUser.username,
          fullName: currentUser.fullName || currentUser.username,
          username: currentUser.username,
          role: currentUser.role
        }
      : null,
    user: currentUser?.fullName || currentUser?.username || "unknown",
    taxSettingsSnapshot: taxSettings,
    ...buildSaleSyncMetadata()
  });

  const stockDeductions = saleDrafts.map((item) => ({
    productId: item.productId,
    quantity: item.actualQtySold
  }));

  const primaryItem = saleDrafts[0];
  sale.productId = saleDrafts.length === 1 ? primaryItem.productId : null;
  sale.product = saleDrafts.length === 1 ? primaryItem.name : "Multiple Items";
  sale.qty = saleDrafts.length === 1 ? primaryItem.quantity : saleDrafts.length;
  sale.saleUnit = saleDrafts.length === 1 ? primaryItem.unit : "items";
  sale.saleUnitType = saleDrafts.length === 1 ? primaryItem.saleUnit : "mixed";
  sale.actualQtySold = saleDrafts.reduce((sum, item) => sum + item.actualQtySold, 0);
  sale.syncStatus = getSaleSyncStatus.synced;
  sale.syncedAt = new Date().toISOString();
  sale.lastSyncError = null;
  sale.lastSyncAttemptAt = sale.syncedAt;

  return submitSaleToCloudTransaction({
    sale,
    stockDeductions
  }).then(() => {
    sale.items = saleDrafts.map((item) => {
      allocateBatchStock(item.sellableBatches, item.actualQtySold);

      item.product.quantity = Math.max((item.product.quantity || 0) - item.actualQtySold, 0);

      return {
        productId: item.productId,
        name: item.name,
        quantity: item.quantity,
        saleUnit: item.saleUnit,
        unit: item.unit,
        unitPrice: item.unitPrice,
        total: item.total,
        actualQtySold: item.actualQtySold,
        batchAllocations: item.batchAllocations
      };
    });

    state.sales.push(sale);
    setState(state);

    return sale;
  });
};

// Secure mode never falls back to legacy writes or its asynchronous sync queue.
export const getCheckoutConfirmation = async (cartItems = [], paymentMethod = "Cash") => {
  // The rendered POS harness can exercise the normal confirmation branch
  // without a hosted callable. This branch is compiled only for emulator-mode
  // browser tests; staging and production always use the real services below.
  const fixture = browserTestCheckout();
  if (fixture?.getCheckoutConfirmation) return fixture.getCheckoutConfirmation({ cartItems, paymentMethod });
  if (await isSecureSalesEnabled()) return { secure: true, ...(await quoteSecureCheckout({ cartItems, paymentMethod })) };
  const state = getState();
  const opening = new Map((state.openingStockProducts || [])
    .filter((setup) => setup?.status === "unverified")
    .map((setup) => [setup.productId, setup]));
  const openingItems = cartItems.filter((item) => opening.has(item.productId));
  const provisionalItems = cartItems.filter((item) => item.provisionalOpeningStock === true);
  if (provisionalItems.length > 0) {
    if (provisionalItems.length !== cartItems.length || provisionalItems.length > 20) {
      throw createAppError("Provisional opening-stock items cannot be mixed with verified or approved-opening-stock items, and are limited to 20 distinct products per sale.", {
        code: "provisional-opening/mixed-cart", source: ERROR_FLAGS.SOURCE_VALIDATION
      });
    }
    const quote = /** @type {any} */ (await quoteProvisionalOpeningStockCheckout({
      cartItems: provisionalItems, paymentMethod
    }));
    return { secure: false, openingStock: false, provisionalOpeningStock: true, ...quote };
  }
  if (openingItems.length > 0 && openingItems.length !== cartItems.length) {
    throw createAppError("Opening-stock items cannot be combined with verified stock. Complete them as a separate sale so stock is never partially deducted.", {
      code: "opening-stock/mixed-cart", source: ERROR_FLAGS.SOURCE_VALIDATION
    });
  }
  if (openingItems.length === cartItems.length && openingItems.length > 0) {
    const quote = /** @type {any} */ (await quoteOpeningStockCheckout({ cartItems, paymentMethod }));
    return { secure: false, openingStock: true, ...quote };
  }
  for (const cartItem of cartItems) {
    const product = state.products.find((item) => item.id === cartItem.productId);
    if (!product) {
      throw createAppError("One of the selected products could not be found. Refresh inventory and try again.", {
        code: "sale/product-not-found",
        source: ERROR_FLAGS.SOURCE_VALIDATION
      });
    }
    getApprovedUnitPrices(product, resolveSaleUnitType(product, cartItem.unit || "base"));
  }
  return { secure: false };
};

export const createSale = async (cartItems = [], paymentMethod = "Cash", payment = undefined, expectedQuoteFingerprint = "", openingStock = false, provisionalOpeningStock = false, authorizeEnteredPrices = false) => {
  if (provisionalOpeningStock) {
    return submitProvisionalOpeningStockCheckout({ cartItems, paymentMethod, payment, expectedQuoteFingerprint, authorizeEnteredPrices });
  }
  if (openingStock) return submitOpeningStockCheckout({ cartItems, paymentMethod, payment, expectedQuoteFingerprint });
  if (expectedQuoteFingerprint || await isSecureSalesEnabled()) return submitSecureCheckout({ cartItems, paymentMethod, payment, expectedQuoteFingerprint });
  return createLegacySale(cartItems, paymentMethod);
};

export const recordSale = ({ productId, quantity, saleUnit }) => {
  const product = getState().products.find((item) => item.id === productId);

  return createSale([
    {
      productId,
      quantity,
      unit: saleUnit === "bulk"
        ? (product?.bulkUnit || "bulk")
        : (product?.baseUnit || "base")
    }
  ]);
};
