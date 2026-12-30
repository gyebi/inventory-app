import { loadState, saveState } from "./storage/localStorageService.js";

function sanitizeUsers(users = []) {
  return users
    .filter((user) => user && typeof user === "object")
    .map((user) => ({
      id: user.id || user.uid || "",
      uid: user.uid || user.id || "",
      fullName: user.fullName || user.displayName || user.username || user.email || "",
      username: user.username || "",
      email: user.email || "",
      role: user.role || "sales",
      active: user.active !== false && user.isActive !== false,
      isActive: user.active !== false && user.isActive !== false,
      pendingAuthCreation: user.pendingAuthCreation === true,
      createdAt: user.createdAt || null,
      createdBy: user.createdBy || null,
      mustChangePassword: user.mustChangePassword === true,
      credentialSetupMode: user.credentialSetupMode || null
    }))
    .filter((user) => user.id || user.email || user.username || user.fullName);
}

const defaultState = {
  user: null,
  users: [],

  products: [],
  stock: [],
  authoritativeStockBatches: { status: "idle", batches: [], error: null },
  sales: [],
  suppliers: [],
  stockReceipts: [],
  stockAdjustments: [],
  openingStockReconciliations: [],
  legacyInventoryIssues: [],
  priceChanges: [],
  supplierPayments: [],

  settings: {
    lowStockThreshold: 10,
    salesSyncEndpoint: null,
    salesSyncIntervalMs: 30000,
    useCloudProducts: true,
    tax: {
      enabled: true,
      vatRate: 15,
      nhilRate: 2.5,
      getfundRate: 2.5,
      withholdingVatRate: 7,
      effectiveDate: null,
      taxMode: "standard",
      // A missing persisted field is still treated as exclusive by services.
      pricingBasis: "exclusive",
      pricingCalculationVersion: 2
    }
  }
};

let state = loadState() || defaultState;

state.users = sanitizeUsers(state.users);

export const getState = () => state;

export const setState = (newState) => {
  state = newState;
  saveState(state);
};

if (!state.suppliers) {
  state.suppliers = [];
}

if (!Array.isArray(state.stock)) {
  state.stock = [];
}

if (!state.authoritativeStockBatches || typeof state.authoritativeStockBatches !== "object") {
  state.authoritativeStockBatches = { status: "idle", batches: [], error: null };
}

if (!state.stockReceipts) {
  state.stockReceipts = [];
}

if (!Array.isArray(state.stockAdjustments)) {
  state.stockAdjustments = [];
}

if (!Array.isArray(state.openingStockReconciliations)) {
  state.openingStockReconciliations = [];
}

if (!Array.isArray(state.legacyInventoryIssues)) {
  state.legacyInventoryIssues = [];
}

if (!Array.isArray(state.priceChanges)) {
  state.priceChanges = [];
}

if (!Array.isArray(state.supplierPayments)) {
  state.supplierPayments = [];
}

if (!state.settings) {
  state.settings = defaultState.settings;
}

if (!state.settings.tax) {
  state.settings.tax = defaultState.settings.tax;
}
