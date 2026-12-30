"use strict";

const { assertCoordinatorCaller, readCoordinatorFence } = require("./coordinatedComponentFence");

const crypto = require("node:crypto");
const { createSaleTaxHelpers } = require("./saleTaxHelpers");
const { validatePaymentDetails } = require("./paymentDetails");

function createOpeningStockService({ db, FieldValue, HttpsError }) {
  const PROVISIONAL_SHARED_PACKAGING_CONTRACT_VERSION = 2;

  function fail(code, message, details) {
    throw new HttpsError(code, message, details);
  }

  function workflowFailure(code, message, workflow) {
    fail(code, message, { workflow: { committed: false, uncertain: false, ...workflow } });
  }

  function validateSetup(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      fail("invalid-argument", "Product setup is required.");
    }

    const allowed = new Set([
      "productId", "baseUnit", "bulkUnit", "unitsPerBulk",
      "basePricePesewas", "bulkPricePesewas", "expectedRevision",
      "confirmUncounted", "bulkEnabled"
    ]);

    if (Object.keys(data).some((key) => !allowed.has(key))) {
      fail("invalid-argument", "Unsupported product setup field.");
    }

    const productId = data.productId;
    if (typeof productId !== "string" ||
        !productId || productId.length > 128 ||
        productId.includes("/") || productId !== productId.trim()) {
      fail("invalid-argument", "A valid product ID is required.");
    }

    function unit(value, field) {
      if (typeof value !== "string" ||
          !value.trim() || value.trim().length > 40 ||
          /[\x00-\x1f\x7f]/.test(value)) {
        fail("invalid-argument", field + " must be a short unit label.");
      }
      return value.trim();
    }

    function integer(value, field, min, max) {
      if (!Number.isSafeInteger(value) || value < min || value > max) {
        fail("invalid-argument", field + " is outside the supported range.");
      }
      return value;
    }

    const baseUnit = unit(data.baseUnit, "Individual unit");
    // Documents created before bulkEnabled existed always represented a bulk
    // setup.  Defaulting omitted flags to true preserves those products;
    // individual-only setup must be an explicit reviewer decision.
    const bulkEnabled = data.bulkEnabled === undefined ? true : data.bulkEnabled;
    if (typeof bulkEnabled !== "boolean") {
      fail("invalid-argument", "Bulk selling choice must be true or false.");
    }
    let bulkUnit = null;
    let unitsPerBulk = null;
    let bulkPricePesewas = null;
    if (bulkEnabled) {
      bulkUnit = unit(data.bulkUnit, "Bulk unit");
      unitsPerBulk = integer(data.unitsPerBulk, "Individual units per bulk", 1, 1000000);
      if (baseUnit.toLowerCase() === bulkUnit.toLowerCase() && unitsPerBulk !== 1) {
        fail("invalid-argument", "Identical individual and bulk labels require a conversion of one.");
      }
      bulkPricePesewas = integer(data.bulkPricePesewas, "Bulk price", 1, 1000000000);
    } else if (data.bulkUnit != null || data.unitsPerBulk != null || data.bulkPricePesewas != null) {
      fail("invalid-argument", "Remove bulk values when this product is sold by individual unit only.");
    }

    if (data.confirmUncounted !== true) {
      fail("failed-precondition",
        "Confirm that this product has not had its opening stock verified.");
    }

    return {
      productId,
      baseUnit,
      bulkEnabled,
      bulkUnit,
      unitsPerBulk,
      basePricePesewas: integer(
        data.basePricePesewas, "Base price", 1, 1000000000
      ),
      bulkPricePesewas,
      expectedRevision: integer(
        data.expectedRevision, "Revision", 0, 1000000000
      )
    };
  }

  async function configureProduct(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before setting up a product.");

    const input = validateSetup(request.data);

    return db.runTransaction(async (transaction) => {
      const profileRef = db.collection("users").doc(uid);
      const productRef = db.collection("products").doc(input.productId);
      const setupRef = db.collection("openingStockProducts").doc(input.productId);
      const modeRef = db.collection("settings").doc("secureSales");
      const taxRef = db.collection("settings").doc("tax");

      const [profileDoc, productDoc, setupDoc, modeDoc, taxDoc, provisionalDoc] =
        await Promise.all([
          transaction.get(profileRef),
          transaction.get(productRef),
          transaction.get(setupRef),
          transaction.get(modeRef),
          transaction.get(taxRef),
          transaction.get(db.collection("provisionalOpeningStockProducts").doc(input.productId))
        ]);

      const profile = profileDoc.exists ? profileDoc.data() : null;
      if (!profile || profile.role !== "admin" ||
          profile.active === false || profile.isActive === false) {
        fail("permission-denied",
          "Only an active Admin can enable opening-stock sales.");
      }

      if (modeDoc.exists && modeDoc.data().enabled === true) {
        fail("failed-precondition",
          "Opening-stock setup is unavailable in secure inventory mode.");
      }

      if (!taxDoc.exists) {
        fail("failed-precondition",
          "Save the business tax settings before enabling opening-stock sales.");
      }

      if (!productDoc.exists) fail("not-found", "Product not found.");
      const product = productDoc.data();

      if (provisionalDoc.exists && provisionalDoc.data()?.status === "needs_review") {
        fail("failed-precondition", "Resolve the provisional details through the Opening Stock review list before approved setup.");
      }

      if (Number(product.inventorySchemaVersion) === 2) {
        fail("failed-precondition",
          "Authoritative v2 products cannot use legacy opening-stock setup.");
      }
      if (product.active === false || product.isActive === false) {
        fail("failed-precondition", "This product is inactive.");
      }
      if (!Number.isSafeInteger(product.quantity) || product.quantity !== 0) {
        fail("failed-precondition",
          "This setup cannot replace an existing recorded stock balance.");
      }
      if (product.sellableQuantity !== undefined &&
          product.sellableQuantity !== 0) {
        fail("failed-precondition",
          "This product already has a recorded sellable balance.");
      }

      const current = setupDoc.exists ? setupDoc.data() : null;
      if (current && current.status !== "unverified") {
        fail("failed-precondition",
          "A counting or verified product cannot be reconfigured here.");
      }

      const revision = current ? current.revision : 0;
      if (!Number.isSafeInteger(revision) ||
          revision !== input.expectedRevision) {
        fail("aborted", "Product setup changed. Reload before saving.");
      }

      // Packaging and prices must remain stable once the first sale is recorded.
      if (current && current.salesStarted === true) {
        fail("failed-precondition",
          "Selling details are locked after the first opening-stock sale.");
      }

      const setup = {
        productId: input.productId,
        baseUnit: input.baseUnit,
        bulkEnabled: input.bulkEnabled,
        bulkUnit: input.bulkUnit,
        unitsPerBulk: input.unitsPerBulk,
        basePricePesewas: input.basePricePesewas,
        bulkPricePesewas: input.bulkPricePesewas,
        status: "unverified",
        revision: revision + 1,
        salesStarted: false,
        approvedBy: uid
      };

      transaction.set(setupRef, {
        ...setup,
        createdBy: current?.createdBy || uid,
        createdAt: current?.createdAt || FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });

      // Return only concrete values, never unresolved timestamp sentinels.
      return { setup };
    });
  }


  function safeMultiply(a, b, field) {
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) ||
        a < 0 || b < 0 ||
        (a !== 0 && b > Math.floor(Number.MAX_SAFE_INTEGER / a))) {
      fail("failed-precondition", field + " exceeds supported precision.");
    }
    return a * b;
  }

  function safeAdd(a, b, field) {
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) ||
        a < 0 || b < 0 || b > Number.MAX_SAFE_INTEGER - a) {
      fail("failed-precondition", field + " exceeds supported precision.");
    }
    return a + b;
  }

  const { normalizedTax, calculateTax, legacyTax } =
    createSaleTaxHelpers({ fail, add: safeAdd, multiply: safeMultiply });

  // Provisional details are deliberately kept out of products and out of the
  // approved openingStockProducts document.  A product only becomes an
  // approved opening-stock product through an explicit reviewer decision.
  function productId(value) {
    if (typeof value !== "string" || !value || value.length > 128 ||
        value.includes("/") || value !== value.trim()) {
      fail("invalid-argument", "A valid product ID is required.");
    }
    return value;
  }

  function shortLabel(value, field, { required = true } = {}) {
    if (value === undefined && !required) return undefined;
    if (typeof value !== "string" || !value.trim() || value.trim().length > 40 ||
        /[\x00-\x1f\x7f]/.test(value)) {
      fail("invalid-argument", field + " must be a short unit label.");
    }
    return value.trim();
  }

  function boundedInteger(value, field, min, max) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      fail("invalid-argument", field + " is outside the supported range.");
    }
    return value;
  }

  function setupBulkEnabled(setup) {
    // Legacy approved setups did not carry the flag, but all had a complete
    // conversion and price. Treat those as bulk-capable rather than silently
    // changing how they can be sold.
    if (setup?.bulkEnabled === false) return false;
    return typeof setup?.bulkUnit === "string" && setup.bulkUnit.trim() !== "" &&
      Number.isSafeInteger(setup?.unitsPerBulk) && setup.unitsPerBulk >= 1 &&
      Number.isSafeInteger(setup?.bulkPricePesewas) && setup.bulkPricePesewas > 0;
  }

  function persistedSetupInput(productId, setup) {
    const bulkEnabled = setupBulkEnabled(setup);
    return {
      productId,
      baseUnit: setup.baseUnit,
      bulkEnabled,
      ...(bulkEnabled ? {
        bulkUnit: setup.bulkUnit,
        unitsPerBulk: setup.unitsPerBulk,
        bulkPricePesewas: setup.bulkPricePesewas
      } : {}),
      basePricePesewas: setup.basePricePesewas,
      expectedRevision: setup.revision,
      confirmUncounted: true
    };
  }

  function provisionalPackaging(value, baseUnit) {
    const hasBulkUnit = value.bulkUnit != null;
    const hasUnitsPerBulk = value.unitsPerBulk != null;
    if (hasBulkUnit !== hasUnitsPerBulk) {
      fail("invalid-argument", "Bulk unit and conversion must be supplied together.");
    }
    if (!hasBulkUnit) return { bulkUnit: null, unitsPerBulk: null };
    const bulkUnit = shortLabel(value.bulkUnit, "Bulk unit");
    const unitsPerBulk = boundedInteger(value.unitsPerBulk, "Units per bulk", 1, 1000000);
    if (baseUnit.toLowerCase() === bulkUnit.toLowerCase() && unitsPerBulk !== 1) {
      fail("invalid-argument", "Identical base and bulk labels require a conversion of one.");
    }
    return { bulkUnit, unitsPerBulk };
  }

  function provisionalDetails(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).some((key) => ![
          "baseUnit", "saleUnit", "bulkUnit", "unitsPerBulk", "unitPricePesewas"
        ].includes(key))) {
      fail("invalid-argument", "Invalid provisional selling details.");
    }
    const baseUnit = shortLabel(value.baseUnit, "Base unit");
    const saleUnit = value.saleUnit;
    if (!["base", "bulk"].includes(saleUnit)) {
      fail("invalid-argument", "Choose a supported sale unit.");
    }
    const unitPricePesewas = boundedInteger(
      value.unitPricePesewas, "Selling price", 1, 1000000000
    );
    // Packaging is product metadata, not an instruction to sell bulk. Base
    // lines may preserve known packaging so a base and bulk line can share an
    // immutable conversion, while a product with no packaging remains valid.
    const packaging = provisionalPackaging(value, baseUnit);
    if (saleUnit === "bulk" && !packaging.bulkUnit) {
      fail("invalid-argument", "Bulk sales require a bulk unit and conversion.");
    }
    return { baseUnit, saleUnit, ...packaging, unitPricePesewas };
  }

  function sameProvisionalDetails(left, right) {
    return left && right && left.baseUnit === right.baseUnit &&
      left.saleUnit === right.saleUnit && left.bulkUnit === right.bulkUnit &&
      left.unitsPerBulk === right.unitsPerBulk &&
      left.unitPricePesewas === right.unitPricePesewas;
  }

  function latestDetailsByUnit(provisional) {
    if (provisional?.latestByUnit && typeof provisional.latestByUnit === "object" &&
        !Array.isArray(provisional.latestByUnit)) {
      return { ...provisional.latestByUnit };
    }
    return provisional?.latest?.saleUnit ? { [provisional.latest.saleUnit]: provisional.latest } : {};
  }

  // An Admin's first-sale authorization is intentionally narrower than a
  // full opening-stock setup: it makes one entered unit price reusable while
  // the product remains uncounted and under the existing review process.
  // The sibling unit is absent until it is separately entered and authorized.
  function authorizedDetailsByUnit(provisional) {
    if (provisional?.authorizedDetailsByUnit && typeof provisional.authorizedDetailsByUnit === "object" &&
        !Array.isArray(provisional.authorizedDetailsByUnit)) {
      return { ...provisional.authorizedDetailsByUnit };
    }
    return {};
  }

  function assertConsistentProvisionalPackaging(details) {
    const configured = details.filter((entry) => entry.bulkUnit != null || entry.unitsPerBulk != null);
    if (configured.some((entry) => !entry.bulkUnit || !Number.isSafeInteger(entry.unitsPerBulk))) {
      fail("invalid-argument", "Provisional packaging must include a bulk label and a whole conversion.");
    }
    if (configured.length < 2) return;
    const first = configured[0];
    if (configured.some((entry) => entry.baseUnit !== first.baseUnit || entry.bulkUnit !== first.bulkUnit || entry.unitsPerBulk !== first.unitsPerBulk)) {
      fail("failed-precondition", "Conflicting provisional packaging needs an explicit correction before checkout.");
    }
  }

  function provisionalRevisionPlan(eligible) {
    const groups = new Map();
    eligible.forEach((entry) => {
      const group = groups.get(entry.line.productId) || [];
      group.push(entry);
      groups.set(entry.line.productId, group);
    });
    const plans = new Map();
    groups.forEach((entries, id) => {
      const provisional = entries[0].provisional;
      const expectedRevision = entries[0].line.expectedRevision;
      if (entries.some((entry) => entry.line.expectedRevision !== expectedRevision)) {
        fail("invalid-argument", "All provisional lines for one product must use the same revision.");
      }
      const current = latestDetailsByUnit(provisional);
      const authorized = authorizedDetailsByUnit(provisional);
      const requested = entries.map((entry) => entry.line.details);
      if (requested.some((entry) => authorized[entry.saleUnit] && !sameProvisionalDetails(authorized[entry.saleUnit], entry))) {
        fail("failed-precondition", "This unit has an approved opening-stock price. Use Price Changes to change it, then refresh the basket.");
      }
      const hasBothUnits = new Set(requested.map((entry) => entry.saleUnit)).size === 2;
      if (hasBothUnits && requested.some((entry) => !entry.bulkUnit || !Number.isSafeInteger(entry.unitsPerBulk))) {
        fail("invalid-argument", "Base and bulk lines for one provisional product must both include the same packaging details.");
      }
      // Replacing a line at the current revision is an explicit correction.
      // Keep the other unit, if any, as the packaging constraint; never let a
      // base edit silently change the existing bulk line (or vice versa).
      const retained = Object.entries(current)
        .filter(([unit]) => !requested.some((entry) => entry.saleUnit === unit))
        .map(([, entry]) => entry);
      assertConsistentProvisionalPackaging([...retained, ...requested]);
      const changed = requested.some((entry) => !sameProvisionalDetails(current[entry.saleUnit], entry));
      const latestByUnit = changed ? { ...current, ...Object.fromEntries(requested.map((entry) => [entry.saleUnit, entry])) } : current;
      assertConsistentProvisionalPackaging(Object.values(latestByUnit));
      const revision = changed ? expectedRevision + 1 : provisional.revision;
      plans.set(id, { revision, changed, latestByUnit, latest: latestByUnit.bulk || latestByUnit.base || null });
    });
    return plans;
  }

  function activeSeller(profile) {
    return profile && ["admin", "sales"].includes(profile.role) &&
      profile.active !== false && profile.isActive !== false;
  }

  function activeAdmin(profile) {
    return profile && profile.role === "admin" &&
      profile.active !== false && profile.isActive !== false;
  }

  function activeReviewer(profile) {
    return profile && ["admin", "manager"].includes(profile.role) &&
      profile.active !== false && profile.isActive !== false;
  }

  async function historyExists(transaction, productId) {
    // These collections contain authoritative inventory history. A zero
    // projection is never enough to infer that a legacy item was uncounted.
    const queries = ["stockReceipts", "stockBatches", "stockMovements", "stockAdjustments", "sales"]
      .map((name) => transaction.get(db.collection(name).where("productId", "==", productId).limit(1)));
    const snapshots = await Promise.all(queries);
    return snapshots.some((snapshot) => !snapshot.empty);
  }

  async function assertProvisionalEligibility(transaction, { uid, productId: id, requireSeller = true }) {
    const [profileDoc, modeDoc, productDoc, setupDoc, countDoc, balanceDoc, provisionalDoc] = await Promise.all([
      transaction.get(db.collection("users").doc(uid)),
      transaction.get(db.collection("settings").doc("secureSales")),
      transaction.get(db.collection("products").doc(id)),
      transaction.get(db.collection("openingStockProducts").doc(id)),
      transaction.get(db.collection("openingStockCounts").doc(id)),
      transaction.get(db.collection("openingStockBalances").doc(id)),
      transaction.get(db.collection("provisionalOpeningStockProducts").doc(id))
    ]);
    const profile = profileDoc.exists ? profileDoc.data() : null;
    if (requireSeller ? !activeSeller(profile) : !activeReviewer(profile)) {
      fail("permission-denied", requireSeller ? "This staff account cannot create sales." : "Only an active Manager or Admin can review provisional details.");
    }
    if (modeDoc.exists && modeDoc.data().enabled === true) {
      fail("failed-precondition", "Provisional opening-stock sales are unavailable in secure inventory mode.");
    }
    const product = productDoc.exists ? productDoc.data() : null;
    const approved = setupDoc.exists ? setupDoc.data() : null;
    const count = countDoc.exists ? countDoc.data() : null;
    const balance = balanceDoc.exists ? balanceDoc.data() : null;
    const provisional = provisionalDoc.exists ? provisionalDoc.data() : null;
    if (!product || product.active === false || product.isActive === false ||
        Number(product.inventorySchemaVersion) === 2) {
      fail("failed-precondition", "This product is not eligible for provisional opening-stock sales.");
    }
    if (approved || balance || count?.status === "counting" || approved?.status === "counting") {
      fail("failed-precondition", "This product has approved setup or an active physical count.");
    }
    if (!Number.isSafeInteger(product.quantity) || product.quantity !== 0 ||
        (product.sellableQuantity !== undefined && product.sellableQuantity !== 0)) {
      fail("failed-precondition", "This product has a recorded stock balance.");
    }
    // An approved product-level setup must never be replaced by an emergency
    // cashier price. Legacy informal fields are not treated as approvals.
    if (product.pricingStatus === "approved" || product.packagingStatus === "approved") {
      fail("failed-precondition", "Approved product details cannot be overridden provisionally.");
    }
    if (!provisional) {
      if (await historyExists(transaction, id)) {
        fail("failed-precondition", "This product has inventory history and cannot use provisional setup.");
      }
    } else if (provisional.status !== "needs_review") {
      fail("failed-precondition", "This product is no longer available for provisional sales.");
    }
    return { profile, product, provisional, provisionalRef: provisionalDoc.ref };
  }

  async function eligibleProvisionalLines(transaction, uid, lines) {
    // Multiple sale units can share a product. Read its shared provisional
    // revision once, then attach that exact snapshot to each of its lines.
    const productIds = [...new Set(lines.map((line) => line.productId))];
    const eligibility = new Map(await Promise.all(productIds.map(async (id) => [
      id, await assertProvisionalEligibility(transaction, { uid, productId: id })
    ])));
    return lines.map((line) => {
      const current = eligibility.get(line.productId);
      if ((current.provisional?.revision || 0) !== line.expectedRevision) {
        fail("aborted", "Provisional details changed. Reload before confirming the sale.");
      }
      return { ...current, line };
    });
  }

  function provisionalQuoteInput(data) {
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        Object.keys(data).some((key) => !["items", "paymentMethod"].includes(key))) {
      fail("invalid-argument", "Invalid provisional opening-stock quote request.");
    }
    if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > 20) {
      fail("invalid-argument", "A provisional sale must contain 1 to 20 lines.");
    }
    const paymentMethod = data.paymentMethod;
    if (!["cash", "mobile_money", "cash_mobile_money", "card"].includes(paymentMethod)) fail("invalid-argument", "Choose a supported payment method.");
    const seen = new Set();
    const items = data.items.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item) ||
          Object.keys(item).some((key) => !["productId", "quantity", "details", "expectedRevision"].includes(key))) {
        fail("invalid-argument", "Invalid provisional sale line.");
      }
      const id = productId(item.productId);
      const details = provisionalDetails(item.details);
      const key = `${id}\u0000${details.saleUnit}`;
      if (seen.has(key)) fail("invalid-argument", "Combine duplicate provisional product and unit lines.");
      seen.add(key);
      return { productId: id, quantity: boundedInteger(item.quantity, "Quantity", 1, 1000000),
        details,
        expectedRevision: boundedInteger(item.expectedRevision, "Revision", 0, 1000000000) };
    });
    return {
      items,
      paymentMethod
    };
  }

  async function quoteProvisionalSale(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before reviewing a sale.");
    const input = provisionalQuoteInput(request.data);
    return db.runTransaction(async (transaction) => {
      const eligible = await eligibleProvisionalLines(transaction, uid, input.items);
      const taxDoc = await transaction.get(db.collection("settings").doc("tax"));
      if (!taxDoc.exists) fail("failed-precondition", "Business tax settings must be saved first.");
      const tax = normalizedTax(taxDoc.data());
      let subtotalPesewas = 0;
      const plans = provisionalRevisionPlan(eligible);
      const revisions = [];
      const items = eligible.map(({ product, provisional, line }) => {
        const revision = plans.get(line.productId).revision;
        const baseQuantity = line.details.saleUnit === "bulk" ? safeMultiply(line.quantity, line.details.unitsPerBulk, "Base quantity") : line.quantity;
        const lineTotalPesewas = safeMultiply(line.details.unitPricePesewas, line.quantity, "Line total");
        subtotalPesewas = safeAdd(subtotalPesewas, lineTotalPesewas, "Subtotal");
        revisions.push(revision);
        return { productId: line.productId, name: String(product.name || line.productId), quantity: line.quantity,
          saleUnit: line.details.saleUnit, unit: line.details.saleUnit === "bulk" ? line.details.bulkUnit : line.details.baseUnit,
          unitLabel: line.details.saleUnit === "bulk" ? line.details.bulkUnit : line.details.baseUnit,
          baseUnit: line.details.baseUnit, bulkUnit: line.details.bulkUnit, unitsPerBulk: line.details.unitsPerBulk,
          baseQuantity, actualQtySold: baseQuantity, unitPricePesewas: line.details.unitPricePesewas,
          lineTotalPesewas, unitPrice: line.details.unitPricePesewas / 100, total: lineTotalPesewas / 100,
          provisionalRevision: revision, batchAllocations: [], costStatus: "unknown", stockEffect: "unverified" };
      });
      const calculatedTax = calculateTax(subtotalPesewas, tax);
      const fingerprint = hash(JSON.stringify({ input, revisions, items, calculatedTax }));
      const requiresAuthorization = eligible.some(({ provisional, line }) => !authorizedDetailsByUnit(provisional)[line.details.saleUnit]);
      return { provisionalOpeningStock: true, mayAuthorizeEnteredPrices: requiresAuthorization && activeAdmin(eligible[0].profile), quoteFingerprint: fingerprint, sale: {
        currency: "GHS", paymentMethod: input.paymentMethod, items,
        subtotalPesewas, subtotalAmount: subtotalPesewas / 100,
        taxBreakdown: legacyTax(calculatedTax), taxSettingsSnapshot: tax,
        netAmountPesewas: calculatedTax.netAmountPesewas, grossAmountPesewas: calculatedTax.grossAmountPesewas,
        pricingBasis: calculatedTax.pricingBasis, pricingCalculationVersion: calculatedTax.pricingCalculationVersion,
        totalAmountPesewas: calculatedTax.totalAmountPesewas,
        totalAmount: calculatedTax.totalAmountPesewas / 100,
        costStatus: "unknown", profit: null, stockEffect: "unverified"
      }};
    });
  }

  async function provisionalEligibility(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before checking a product.");
    const id = productId(request.data?.productId);
    if (!request.data || Object.keys(request.data).length !== 1) fail("invalid-argument", "Invalid provisional eligibility request.");
    return db.runTransaction(async (transaction) => {
      const { provisional } = await assertProvisionalEligibility(transaction, { uid, productId: id });
      return { eligible: true, contractVersion: PROVISIONAL_SHARED_PACKAGING_CONTRACT_VERSION,
        expectedRevision: provisional?.revision || 0, details: provisional?.latest || null,
        detailsByUnit: latestDetailsByUnit(provisional) };
    });
  }

  async function quoteSale(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before reviewing a sale.");

    const data = request.data;
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        Object.keys(data).some((key) =>
          !["items", "paymentMethod"].includes(key))) {
      fail("invalid-argument", "Invalid opening-stock quote request.");
    }
    if (!Array.isArray(data.items) ||
        data.items.length < 1 || data.items.length > 20) {
      fail("invalid-argument", "A sale must contain 1 to 20 lines.");
    }

    const paymentMethod = data.paymentMethod;
    if (!["cash", "mobile_money", "cash_mobile_money", "card"].includes(paymentMethod)) {
      fail("invalid-argument", "Choose a supported payment method.");
    }

    const seen = new Set();
    const inputs = data.items.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item) ||
          Object.keys(item).some((key) =>
            !["productId", "quantity", "unit"].includes(key))) {
        fail("invalid-argument", "Invalid sale line.");
      }
      if (typeof item.productId !== "string" ||
          !item.productId || item.productId.length > 128 ||
          item.productId.includes("/") ||
          item.productId !== item.productId.trim()) {
        fail("invalid-argument", "Invalid product ID.");
      }
      if (!Number.isSafeInteger(item.quantity) ||
          item.quantity < 1 || item.quantity > 1000000 ||
          !["base", "bulk"].includes(item.unit)) {
        fail("invalid-argument", "Invalid sale quantity or unit.");
      }
      const key = JSON.stringify([item.productId, item.unit]);
      if (seen.has(key)) fail("invalid-argument", "Combine duplicate sale lines.");
      seen.add(key);
      return {
        productId: item.productId,
        quantity: item.quantity,
        unit: item.unit
      };
    });

    return db.runTransaction(async (transaction) => {
      const [profileDoc, modeDoc, taxDoc] = await Promise.all([
        transaction.get(db.collection("users").doc(uid)),
        transaction.get(db.collection("settings").doc("secureSales")),
        transaction.get(db.collection("settings").doc("tax"))
      ]);

      const profile = profileDoc.exists ? profileDoc.data() : null;
      if (!profile || !["admin", "sales"].includes(profile.role) ||
          profile.active === false || profile.isActive === false) {
        fail("permission-denied", "This staff account cannot create sales.");
      }
      if (modeDoc.exists && modeDoc.data().enabled === true) {
        fail("failed-precondition",
          "Opening-stock checkout is unavailable in secure inventory mode.");
      }
      if (!taxDoc.exists) {
        fail("failed-precondition", "Business tax settings must be saved first.");
      }

      const setups = new Map();
      for (const productId of new Set(inputs.map((item) => item.productId))) {
        const [productDoc, setupDoc] = await Promise.all([
          transaction.get(db.collection("products").doc(productId)),
          transaction.get(db.collection("openingStockProducts").doc(productId))
        ]);
        if (!productDoc.exists || !setupDoc.exists) {
          fail("failed-precondition",
            "An Admin must confirm this product's opening-stock setup first.");
        }

        const product = productDoc.data();
        const setup = setupDoc.data();

        if (product.active === false || product.isActive === false ||
            Number(product.inventorySchemaVersion) === 2 ||
            setup.status !== "unverified") {
          fail("failed-precondition",
            "This product is not available for opening-stock sales.");
        }
        if (setup.productId !== productId) {
          fail("failed-precondition", "Product setup reference is invalid.");
        }
        if (!Number.isSafeInteger(product.quantity) || product.quantity !== 0 ||
            (product.sellableQuantity !== undefined &&
             product.sellableQuantity !== 0)) {
          fail("failed-precondition",
            "Recorded stock changed. Opening-stock setup needs review.");
        }

        // Revalidate persisted packaging and prices, not browser-supplied values.
        const approved = validateSetup(persistedSetupInput(productId, setup));
        setups.set(productId, { product, approved });
      }

      let subtotalPesewas = 0;
      const items = inputs.map((input) => {
        const { product, approved } = setups.get(input.productId);
        if (input.unit === "bulk" && !approved.bulkEnabled) {
          fail("failed-precondition", "This product is approved for individual-unit sales only.");
        }
        const unitPricePesewas = input.unit === "base"
          ? approved.basePricePesewas : approved.bulkPricePesewas;
        const lineTotalPesewas = safeMultiply(
          unitPricePesewas, input.quantity, "Line total"
        );
        subtotalPesewas = safeAdd(
          subtotalPesewas, lineTotalPesewas, "Subtotal"
        );
        const baseQuantity = safeMultiply(
          input.quantity,
          input.unit === "bulk" ? approved.unitsPerBulk : 1,
          "Base quantity"
        );
        const label = input.unit === "base"
          ? approved.baseUnit : approved.bulkUnit;

        return {
          productId: input.productId,
          name: String(product.name || input.productId),
          quantity: input.quantity,
          saleUnit: input.unit,
          unit: label,
          unitLabel: label,
          unitsPerBulk: approved.unitsPerBulk,
          setupRevision: approved.expectedRevision,
          baseQuantity,
          actualQtySold: baseQuantity,
          unitPricePesewas,
          lineTotalPesewas,
          unitPrice: unitPricePesewas / 100,
          total: lineTotalPesewas / 100,
          batchAllocations: [],
          costStatus: "unknown",
          stockEffect: "unverified"
        };
      });

      const tax = normalizedTax(taxDoc.data());
      const calculatedTax = calculateTax(subtotalPesewas, tax);
      const quoteFingerprint = crypto.createHash("sha256")
        .update(JSON.stringify({ paymentMethod, items, calculatedTax }))
        .digest("hex");

      return {
        openingStock: true,
        quoteFingerprint,
        sale: {
          currency: "GHS",
          paymentMethod,
          items,
          subtotalPesewas,
          subtotalAmount: calculatedTax.subtotalPesewas / 100,
          taxBreakdown: legacyTax(calculatedTax),
          taxSettingsSnapshot: tax,
          netAmountPesewas: calculatedTax.netAmountPesewas,
          grossAmountPesewas: calculatedTax.grossAmountPesewas,
          pricingBasis: calculatedTax.pricingBasis,
          pricingCalculationVersion: calculatedTax.pricingCalculationVersion,
          totalAmountPesewas: calculatedTax.totalAmountPesewas,
          totalAmount: calculatedTax.totalAmountPesewas / 100,
          costStatus: "unknown",
          profit: null,
          stockEffect: "unverified"
        }
      };
    });
  }

  function requestKey(value) {
    if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{15,127}$/.test(value)) {
      fail("invalid-argument", "idempotencyKey must be 16-128 URL-safe characters and be retained until the sale outcome is known.");
    }
    return value;
  }

  function submitInput(data) {
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        Object.keys(data).some((key) => !["idempotencyKey", "items", "paymentMethod", "payment", "expectedQuoteFingerprint"].includes(key))) {
      fail("invalid-argument", "Invalid opening-stock sale request.");
    }
    const idempotencyKey = requestKey(data.idempotencyKey);
    if (typeof data.expectedQuoteFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(data.expectedQuoteFingerprint)) {
      fail("failed-precondition", "Review the current opening-stock quote before completing this sale.");
    }
    const quoteData = { items: data.items, paymentMethod: data.paymentMethod };
    // Quote validation is deliberately shared with submissions: the browser
    // never supplies prices, tax, labels, or conversions.
    return { idempotencyKey, expectedQuoteFingerprint: data.expectedQuoteFingerprint, payment: data.payment, quoteData };
  }

  function actor(profile, uid) {
    return {
      uid,
      fullName: profile.fullName || profile.displayName || profile.username || uid,
      username: profile.username || "",
      role: profile.role
    };
  }

  function hash(value) {
    return crypto.createHash("sha256").update(value).digest("hex");
  }

  function quoteFingerprint(paymentMethod, items, calculatedTax) {
    return hash(JSON.stringify({ paymentMethod, items, calculatedTax }));
  }

  async function assertOpeningSaleStillCurrent(transaction, uid, quote) {
    const [profileDoc, modeDoc, taxDoc] = await Promise.all([
      transaction.get(db.collection("users").doc(uid)),
      transaction.get(db.collection("settings").doc("secureSales")),
      transaction.get(db.collection("settings").doc("tax"))
    ]);
    const profile = profileDoc.exists ? profileDoc.data() : null;
    if (!profile || !["admin", "sales"].includes(profile.role) || profile.active === false || profile.isActive === false) {
      fail("permission-denied", "This staff account cannot create sales.");
    }
    if (modeDoc.exists && modeDoc.data().enabled === true) {
      fail("failed-precondition", "Opening-stock checkout is unavailable in secure inventory mode.");
    }
    if (!taxDoc.exists) fail("failed-precondition", "Business tax settings must be saved first.");

    const productIds = [...new Set(quote.sale.items.map((item) => item.productId))];
    for (const productId of productIds) {
      const [productDoc, setupDoc] = await Promise.all([
        transaction.get(db.collection("products").doc(productId)),
        transaction.get(db.collection("openingStockProducts").doc(productId))
      ]);
      const product = productDoc.exists ? productDoc.data() : null;
      const setup = setupDoc.exists ? setupDoc.data() : null;
      const quoted = quote.sale.items.filter((item) => item.productId === productId);
      if (!product || !setup || product.active === false || product.isActive === false ||
          Number(product.inventorySchemaVersion) === 2 || setup.status !== "unverified" ||
          !Number.isSafeInteger(product.quantity) || product.quantity !== 0 ||
          (product.sellableQuantity !== undefined && product.sellableQuantity !== 0) ||
          quoted.some((item) => item.setupRevision !== setup.revision ||
            item.unitsPerBulk !== setup.unitsPerBulk ||
            (item.saleUnit === "bulk" && !setupBulkEnabled(setup)) ||
            item.unitLabel !== (item.saleUnit === "base" ? setup.baseUnit : setup.bulkUnit) ||
            item.unitPricePesewas !== (item.saleUnit === "base" ? setup.basePricePesewas : setup.bulkPricePesewas))) {
        fail("failed-precondition", "Prices, packaging, stock status, or tax settings changed before this sale was submitted. Review the updated quote.");
      }
    }

    const tax = normalizedTax(taxDoc.data());
    const calculatedTax = calculateTax(quote.sale.subtotalPesewas, tax);
    if (quoteFingerprint(quote.sale.paymentMethod, quote.sale.items, calculatedTax) !== quote.quoteFingerprint) {
      fail("failed-precondition", "Prices, packaging, stock status, or tax settings changed before this sale was submitted. Review the updated quote.");
    }
    return { profile, calculatedTax };
  }

  async function submitSale(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before completing a sale.");
    const input = submitInput(request.data);
    assertCoordinatorCaller(request, input.idempotencyKey, fail);

    const fingerprint = hash(JSON.stringify({ ...input.quoteData, payment: input.payment, expectedQuoteFingerprint: input.expectedQuoteFingerprint }));
    const requestRef = db.collection("openingStockSaleRequests").doc(hash(`${uid}\u0000${input.idempotencyKey}`));
    const saleId = `OSL-${hash(`${uid}\u0000${input.idempotencyKey}`).slice(0, 24)}`;

    // Resolve an unknown outcome before generating a fresh quote. This keeps a
    // conflicting retry from being misreported as a price change.
    const recovered = await db.runTransaction(async (transaction) => {
      const [profileDoc, existing] = await Promise.all([
        transaction.get(db.collection("users").doc(uid)), transaction.get(requestRef)
      ]);
      const profile = profileDoc.exists ? profileDoc.data() : null;
      if (!profile || !["admin", "sales"].includes(profile.role) || profile.active === false || profile.isActive === false) {
        fail("permission-denied", "This staff account cannot create sales.");
      }
      if (!existing.exists) return null;
      const saved = existing.data() || {};
      if (saved.uid !== uid || saved.fingerprint !== fingerprint || !saved.response) {
        fail("already-exists", "This idempotency key was already used with a different sale.");
      }
      return saved.response;
    });
    if (recovered) return recovered;

    // The initial quote is read-only. The second transaction below repeats the
    // mutable checks and is the cutover point that serializes sale/count races.
    const quote = await quoteSale({ auth: request.auth, data: input.quoteData });
    if (quote.quoteFingerprint !== input.expectedQuoteFingerprint) {
      fail("failed-precondition", "Prices, packaging, stock status, or tax settings changed before this sale was submitted. Review the updated quote.");
    }

    return db.runTransaction(async (transaction) => {
      await readCoordinatorFence({ transaction, db, request, uid, type: "opening", key: input.idempotencyKey, quoteFingerprint: input.expectedQuoteFingerprint, fail });
      const existing = await transaction.get(requestRef);
      if (existing.exists) {
        const saved = existing.data() || {};
        if (saved.uid !== uid || saved.fingerprint !== fingerprint || !saved.response) {
          fail("already-exists", "This idempotency key was already used with a different sale.");
        }
        return saved.response;
      }

      const { profile, calculatedTax } = await assertOpeningSaleStillCurrent(transaction, uid, quote);
      const payment = validatePaymentDetails({ method: quote.sale.paymentMethod, payment: input.payment, totalAmountPesewas: calculatedTax.totalAmountPesewas, fail, allowLegacyOmission: true });
      const createdBy = actor(profile, uid);
      const committedAt = new Date().toISOString();
      const items = quote.sale.items.map((item) => ({ ...item }));
      const sale = {
        id: saleId,
        schemaVersion: 1,
        inventorySchemaVersion: 1,
        openingStock: true,
        stockEffect: "unverified",
        costStatus: "unknown",
        profit: null,
        currency: "GHS",
        paymentMethod: quote.sale.paymentMethod,
        ...(payment ? { payment } : {}),
        createdBy,
        user: createdBy.fullName,
        items,
        productId: items.length === 1 ? items[0].productId : null,
        product: items.length === 1 ? items[0].name : "Multiple Items",
        qty: items.length === 1 ? items[0].quantity : items.length,
        saleUnit: items.length === 1 ? items[0].unitLabel : "items",
        saleUnitType: items.length === 1 ? items[0].saleUnit : "mixed",
        actualQtySold: items.reduce((total, item) => safeAdd(total, item.baseQuantity, "sale quantity"), 0),
        subtotalPesewas: quote.sale.subtotalPesewas,
        subtotalAmount: calculatedTax.subtotalPesewas / 100,
        netAmountPesewas: calculatedTax.netAmountPesewas,
        grossAmountPesewas: calculatedTax.grossAmountPesewas,
        netAmount: calculatedTax.netAmountPesewas / 100,
        grossAmount: calculatedTax.grossAmountPesewas / 100,
        pricingBasis: calculatedTax.pricingBasis,
        pricingCalculationVersion: calculatedTax.pricingCalculationVersion,
        taxBreakdown: legacyTax(calculatedTax),
        taxSettingsSnapshot: calculatedTax,
        totalAmountPesewas: calculatedTax.totalAmountPesewas,
        totalAmount: calculatedTax.totalAmountPesewas / 100,
        quoteFingerprint: quote.quoteFingerprint,
        createdAt: committedAt,
        committedAt,
        syncStatus: "synced",
        cloudSyncedAt: committedAt
      };
      const response = { committed: true, saleId, sale };
      transaction.set(db.collection("sales").doc(saleId), { ...sale, serverCreatedAt: FieldValue.serverTimestamp() });
      for (const productId of new Set(items.map((item) => item.productId))) {
        transaction.update(db.collection("openingStockProducts").doc(productId), {
          salesStarted: true,
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: createdBy
        });
      }
      transaction.set(requestRef, {
        uid,
        fingerprint,
        response,
        saleId,
        createdAt: committedAt,
        serverCreatedAt: FieldValue.serverTimestamp()
      });
      return response;
    });
  }

  function countInput(data, { allowZero = false } = {}) {
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        Object.keys(data).some((key) => !["productId", "expectedRevision", "batches"].includes(key))) {
      fail("invalid-argument", "Invalid opening-stock count request.");
    }
    const productId = String(data.productId || "").trim();
    if (!productId || productId.length > 128 || productId.includes("/")) fail("invalid-argument", "A valid product ID is required.");
    if (!Number.isSafeInteger(data.expectedRevision) || data.expectedRevision < 1) fail("invalid-argument", "Reload the opening-stock setup before counting.");
    if (!allowZero && data.batches !== undefined) fail("invalid-argument", "Batches are recorded when confirming the count.");
    const batches = data.batches === undefined ? null : data.batches;
    if (batches !== null && (!Array.isArray(batches) || batches.length > 50)) fail("invalid-argument", "Use up to 50 counted batches.");
    const seen = new Set();
    const normalizedBatches = batches === null ? null : batches.map((batch, index) => {
      if (!batch || typeof batch !== "object" || Array.isArray(batch) || Object.keys(batch).some((key) => !["reference", "baseQuantity"].includes(key))) fail("invalid-argument", "Each counted batch needs only a reference and whole base quantity.");
      const reference = String(batch.reference || "").trim();
      if (!reference || reference.length > 120 || /[\x00-\x1f\x7f]/.test(reference) || seen.has(reference)) fail("invalid-argument", "Each counted batch needs a unique short reference.");
      seen.add(reference);
      if (!Number.isSafeInteger(batch.baseQuantity) || batch.baseQuantity < 1 || batch.baseQuantity > 1000000000) fail("invalid-argument", "Each counted batch quantity must be a positive whole base quantity.");
      return { reference, baseQuantity: batch.baseQuantity, order: index + 1 };
    });
    return { productId, expectedRevision: data.expectedRevision, batches: normalizedBatches };
  }

  // Reconciliation is deliberately separate from the ordinary opening count.
  // It is for a legacy product that was put into the unverified workflow before
  // a pre-existing balance was discovered.  Its physical count is authoritative:
  // historical receipt quantities and sale-shaped anomalies are retained as
  // evidence, but are never used to calculate a new balance.
  function reconciliationInput(data, { confirmation = false } = {}) {
    const allowed = new Set([
      "productId", "expectedSetupRevision", "expectedProductQuantity", "packaging",
      "physicalBaseQuantity", "receiptDecisions", "explanation",
      ...(confirmation ? ["idempotencyKey", "expectedPreviewFingerprint"] : [])
    ]);
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        Object.keys(data).some((key) => !allowed.has(key))) {
      fail("invalid-argument", "Invalid opening-stock reconciliation request.");
    }
    const id = productId(data.productId);
    const expectedSetupRevision = boundedInteger(data.expectedSetupRevision, "Opening-stock revision", 1, 1000000000);
    const expectedProductQuantity = boundedInteger(data.expectedProductQuantity, "Recorded stock", 0, 1000000000);
    const physicalBaseQuantity = boundedInteger(data.physicalBaseQuantity, "Current physical count", 0, 1000000000);
    const explanation = typeof data.explanation === "string" ? data.explanation.trim() : "";
    if (explanation.length < 8 || explanation.length > 4000 || /[\x00-\x1f\x7f]/.test(explanation)) {
      fail("invalid-argument", "A clear reconciliation explanation of 8 to 4,000 printable characters is required.");
    }
    const packaging = data.packaging;
    if (!packaging || typeof packaging !== "object" || Array.isArray(packaging) ||
        Object.keys(packaging).some((key) => !["baseUnit", "bulkEnabled", "bulkUnit", "unitsPerBulk"].includes(key))) {
      fail("invalid-argument", "Verified packaging is required for reconciliation.");
    }
    const baseUnit = shortLabel(packaging.baseUnit, "Base unit");
    if (typeof packaging.bulkEnabled !== "boolean") fail("invalid-argument", "Verified bulk packaging choice is required.");
    const bulkEnabled = packaging.bulkEnabled;
    const bulkUnit = bulkEnabled ? shortLabel(packaging.bulkUnit, "Bulk unit") : null;
    const unitsPerBulk = bulkEnabled ? boundedInteger(packaging.unitsPerBulk, "Units per bulk", 1, 1000000) : null;
    if (!bulkEnabled && (packaging.bulkUnit != null || packaging.unitsPerBulk != null)) {
      fail("invalid-argument", "Bulk packaging values must be omitted when bulk selling is disabled.");
    }
    if (bulkEnabled && baseUnit.toLowerCase() === bulkUnit.toLowerCase() && unitsPerBulk !== 1) {
      fail("invalid-argument", "Identical base and bulk labels require a conversion of one.");
    }
    if (!Array.isArray(data.receiptDecisions) || data.receiptDecisions.length > 200) {
      fail("invalid-argument", "A receipt inclusion decision is required for every recorded receipt.");
    }
    const receiptIds = new Set();
    const receiptDecisions = data.receiptDecisions.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
          Object.keys(entry).some((key) => !["receiptId", "includedInAudit"].includes(key))) {
        fail("invalid-argument", "Each receipt decision must name one receipt and whether it is included in the audit.");
      }
      const receiptId = String(entry.receiptId || "").trim();
      if (!receiptId || receiptId.length > 128 || receiptId.includes("/") || receiptIds.has(receiptId) || typeof entry.includedInAudit !== "boolean") {
        fail("invalid-argument", "Receipt decisions must be unique and explicit.");
      }
      receiptIds.add(receiptId);
      return { receiptId, includedInAudit: entry.includedInAudit };
    }).sort((left, right) => left.receiptId.localeCompare(right.receiptId));
    const result = { productId: id, expectedSetupRevision, expectedProductQuantity, physicalBaseQuantity,
      packaging: { baseUnit, bulkEnabled, bulkUnit, unitsPerBulk }, receiptDecisions, explanation };
    if (!confirmation) return result;
    result.idempotencyKey = requestKey(data.idempotencyKey);
    if (typeof data.expectedPreviewFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(data.expectedPreviewFingerprint)) {
      fail("failed-precondition", "Preview the current reconciliation before confirming it.");
    }
    result.expectedPreviewFingerprint = data.expectedPreviewFingerprint;
    return result;
  }

  function packagingMatchesReconciliation(setup, packaging) {
    const bulkEnabled = setupBulkEnabled(setup);
    return setup.baseUnit === packaging.baseUnit && bulkEnabled === packaging.bulkEnabled &&
      (!bulkEnabled || (setup.bulkUnit === packaging.bulkUnit && setup.unitsPerBulk === packaging.unitsPerBulk));
  }

  function receiptAudit(receipts, decisions) {
    const byId = new Map(decisions.map((entry) => [entry.receiptId, entry]));
    const ids = receipts.map((entry) => entry.id).sort();
    if (ids.length !== decisions.length || ids.some((id) => !byId.has(id))) {
      fail("aborted", "Recorded receipts changed. Reload the reconciliation before confirming.");
    }
    return receipts.map((entry) => ({
      receiptId: entry.id,
      includedInAudit: byId.get(entry.id).includedInAudit,
      // This snapshot is explanatory evidence, not an input to the balance.
      recordedBaseQuantity: Number.isSafeInteger(entry.baseUnitsReceived) ? entry.baseUnitsReceived :
        (Number.isSafeInteger(entry.quantityReceived) ? entry.quantityReceived : null),
      reference: String(entry.invoiceNumber || entry.purchaseId || entry.id),
      receivedAt: entry.receivedAt || entry.createdAt || null
    })).sort((left, right) => left.receiptId.localeCompare(right.receiptId));
  }

  async function reconciliationSnapshot(transaction, uid, input) {
    const [profileDoc, modeDoc, productDoc, setupDoc, balanceDoc, countDoc, receiptsDoc, salesDoc] = await Promise.all([
      transaction.get(db.collection("users").doc(uid)),
      transaction.get(db.collection("settings").doc("secureSales")),
      transaction.get(db.collection("products").doc(input.productId)),
      transaction.get(db.collection("openingStockProducts").doc(input.productId)),
      transaction.get(db.collection("openingStockBalances").doc(input.productId)),
      transaction.get(db.collection("openingStockCounts").doc(input.productId)),
      transaction.get(db.collection("stockReceipts").where("productId", "==", input.productId).limit(200)),
      transaction.get(db.collection("sales").where("productId", "==", input.productId).limit(200))
    ]);
    const profile = profileDoc.exists ? profileDoc.data() : null;
    if (!activeAdmin(profile)) workflowFailure("permission-denied", "Only an active Admin can reconcile recorded opening stock.", {
      condition: "admin_required", resolver: "an active Admin", destination: "Opening Stock → Reconciliation required"
    });
    if (modeDoc.exists && modeDoc.data()?.enabled === true) {
      workflowFailure("failed-precondition", "Opening-stock reconciliation is unavailable in secure inventory mode.", {
        condition: "secure_inventory_mode", resolver: "an inventory administrator", destination: "Inventory → authoritative batches"
      });
    }
    const product = productDoc.exists ? productDoc.data() : null;
    const setup = setupDoc.exists ? setupDoc.data() : null;
    if (!product || !setup || setup.status !== "unverified" || balanceDoc.exists || countDoc.data?.()?.status === "counting") {
      workflowFailure("failed-precondition", "This product is no longer eligible for opening-stock reconciliation. Reload the Opening Stock list.", {
        condition: "workflow_changed", resolver: "an active Admin", destination: "Opening Stock → Reconciliation required"
      });
    }
    if (!Number.isSafeInteger(product.quantity) || product.quantity < 0 ||
        (product.sellableQuantity !== undefined && (!Number.isSafeInteger(product.sellableQuantity) || product.sellableQuantity !== 0))) {
      workflowFailure("failed-precondition", "The recorded product balance is not safe to reconcile. No change was committed.", {
        condition: "invalid_recorded_balance", resolver: "an active Admin", destination: "Opening Stock → Reconciliation required"
      });
    }
    if (product.quantity === 0 || setup.revision !== input.expectedSetupRevision || product.quantity !== input.expectedProductQuantity) {
      workflowFailure("aborted", "The opening-stock setup or recorded balance changed. Reload the preview before confirming.", {
        condition: "stale_revision_or_stock", resolver: "an active Admin", destination: "Opening Stock → Reconciliation required"
      });
    }
    if (!packagingMatchesReconciliation(setup, input.packaging)) {
      workflowFailure("failed-precondition", "Verified packaging does not match the approved opening-stock setup. No change was committed.", {
        condition: "packaging_not_verified", resolver: "an active Admin", destination: "Opening Stock → update approved packaging"
      });
    }
    const receipts = receiptsDoc.docs.map((snapshot) => ({ id: snapshot.ref.path.split("/").pop(), ...(snapshot.data() || {}) }));
    const sales = salesDoc.docs.map((snapshot) => ({ id: snapshot.ref.path.split("/").pop(), ...(snapshot.data() || {}) }));
    const receiptDecisions = receiptAudit(receipts, input.receiptDecisions);
    const anomalySummary = {
      receiptRecords: receipts.length,
      saleRecords: sales.length,
      openingStockSaleRecords: sales.filter((sale) => sale.openingStock === true).length,
      // Sales can be missing, duplicated, or not tied to a physical count. They
      // remain an anomaly indicator only and never reduce the physical count.
      salesAreNotProofOfPhysicalMovement: true
    };
    const previewCore = {
      productId: input.productId,
      expectedSetupRevision: input.expectedSetupRevision,
      expectedProductQuantity: input.expectedProductQuantity,
      packaging: input.packaging,
      physicalBaseQuantity: input.physicalBaseQuantity,
      receiptDecisions,
      anomalySummary,
      explanation: input.explanation
    };
    const previewFingerprint = hash(JSON.stringify(previewCore));
    return {
      profile, product, setup, receipts, receiptDecisions, anomalySummary,
      preview: {
        ...previewCore,
        before: { recordedProductQuantity: product.quantity, openingStatus: setup.status, balanceExists: false },
        after: { verifiedCurrentBalance: input.physicalBaseQuantity, productQuantity: input.physicalBaseQuantity, openingStatus: "verified" },
        previewFingerprint,
        committed: false,
        uncertain: false
      }
    };
  }

  async function previewReconciliation(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before previewing opening-stock reconciliation.");
    const input = reconciliationInput(request.data);
    return db.runTransaction(async (transaction) => reconciliationSnapshot(transaction, uid, input).then((value) => value.preview));
  }

  async function confirmReconciliation(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before confirming opening-stock reconciliation.");
    const input = reconciliationInput(request.data, { confirmation: true });
    const requestHash = hash(`${uid}\u0000${input.idempotencyKey}`);
    const confirmationFingerprint = hash(JSON.stringify({
      productId: input.productId, expectedSetupRevision: input.expectedSetupRevision,
      expectedProductQuantity: input.expectedProductQuantity, packaging: input.packaging,
      physicalBaseQuantity: input.physicalBaseQuantity, receiptDecisions: input.receiptDecisions,
      explanation: input.explanation, expectedPreviewFingerprint: input.expectedPreviewFingerprint
    }));
    const requestRef = db.collection("openingStockReconciliationRequests").doc(requestHash);
    return db.runTransaction(async (transaction) => {
      const [profileDoc, existingDoc] = await Promise.all([transaction.get(db.collection("users").doc(uid)), transaction.get(requestRef)]);
      if (!activeAdmin(profileDoc.exists ? profileDoc.data() : null)) fail("permission-denied", "Only an active Admin can reconcile recorded opening stock.");
      if (!existingDoc.exists) return null;
      const existing = existingDoc.data() || {};
      if (existing.uid !== uid || existing.confirmationFingerprint !== confirmationFingerprint || !existing.response) {
        fail("already-exists", "This reconciliation idempotency key was already used with a different confirmation.");
      }
      return existing.response;
    }).then(async (recovered) => {
      if (recovered) return recovered;
      return db.runTransaction(async (transaction) => {
        const existingDoc = await transaction.get(requestRef);
        if (existingDoc.exists) {
          const existing = existingDoc.data() || {};
          if (existing.uid !== uid || existing.confirmationFingerprint !== confirmationFingerprint || !existing.response) {
            fail("already-exists", "This reconciliation idempotency key was already used with a different confirmation.");
          }
          return existing.response;
        }
        const snapshot = await reconciliationSnapshot(transaction, uid, input);
        if (snapshot.preview.previewFingerprint !== input.expectedPreviewFingerprint) {
          workflowFailure("aborted", "The reconciliation evidence changed. Reload the before/after preview; no change was committed.", {
            condition: "stale_preview", resolver: "an active Admin", destination: "Opening Stock → Reconciliation required"
          });
        }
        const reconciledBy = actor(snapshot.profile, uid);
        const committedAt = new Date().toISOString();
        const approved = validateSetup(persistedSetupInput(input.productId, snapshot.setup));
        const balance = {
          productId: input.productId, schemaVersion: 1, inventoryMode: "legacy",
          reconciliation: true, totalBaseQuantity: input.physicalBaseQuantity,
          remainingBaseQuantity: input.physicalBaseQuantity, baseUnit: input.packaging.baseUnit,
          bulkEnabled: input.packaging.bulkEnabled, bulkUnit: input.packaging.bulkUnit,
          unitsPerBulk: input.packaging.unitsPerBulk, costStatus: "unknown",
          batches: input.physicalBaseQuantity === 0 ? [] : [{
            id: `OR-${hash(`${input.productId}\u0000${input.expectedSetupRevision}`).slice(0, 24)}`,
            reference: "Reconciled physical count", baseQuantity: input.physicalBaseQuantity,
            remainingBaseQuantity: input.physicalBaseQuantity, inventoryStatus: "active", expiryDate: null, costStatus: "unknown"
          }],
          confirmedBy: reconciledBy, confirmedAt: committedAt
        };
        const audit = {
          productId: input.productId, status: "confirmed", setupRevisionBefore: snapshot.setup.revision,
          recordedProductQuantityBefore: snapshot.product.quantity,
          physicalBaseQuantity: input.physicalBaseQuantity,
          varianceBaseQuantity: input.physicalBaseQuantity - snapshot.product.quantity,
          packaging: input.packaging, explanation: input.explanation,
          receiptDecisions: snapshot.receiptDecisions, anomalySummary: snapshot.anomalySummary,
          reconciledBy, reconciledAt: committedAt,
          // Explicit invariant for reports and future repair tools.
          receiptQuantitiesAddedToBalance: false,
          physicalCountInferredFromCatalog: false,
          // This is an ID-based provenance boundary, not a date cutoff. Every
          // receipt observed for the reconciliation is historical evidence for
          // the physical count, including a delivery the reviewer chose to
          // mention in the explanation. Later approved opening deliveries are
          // separately identified by their server-owned request IDs.
          sourceBoundary: {
            schemaVersion: 1,
            reconciliationRequestId: requestHash,
            setupRevisionBefore: snapshot.setup.revision,
            supersededReceiptIds: snapshot.receiptDecisions.map((entry) => entry.receiptId)
          }
        };
        transaction.set(db.collection("openingStockBalances").doc(input.productId), { ...balance, serverConfirmedAt: FieldValue.serverTimestamp() });
        transaction.update(db.collection("products").doc(input.productId), {
          quantity: input.physicalBaseQuantity, baseUnit: approved.baseUnit,
          sellingPrice: approved.basePricePesewas / 100,
          packagingNeedsReview: false, bulkEnabled: approved.bulkEnabled,
          bulkSellingPrice: approved.bulkEnabled ? approved.bulkPricePesewas / 100 : null,
          ...(approved.bulkEnabled
            ? { bulkUnit: approved.bulkUnit, unitsPerBulk: approved.unitsPerBulk }
            : { bulkUnit: null, unitsPerBulk: null }),
          updatedAt: FieldValue.serverTimestamp(), updatedBy: reconciledBy.uid
        });
        transaction.update(db.collection("openingStockProducts").doc(input.productId), {
          status: "verified", revision: snapshot.setup.revision + 1,
          verifiedBy: reconciledBy, verifiedAt: FieldValue.serverTimestamp(),
          reconciliationRequired: false, reconciliationId: requestHash,
          updatedAt: FieldValue.serverTimestamp(), updatedBy: reconciledBy
        });
        transaction.set(db.collection("openingStockReconciliations").doc(input.productId), { ...audit, serverReconciledAt: FieldValue.serverTimestamp() });
        const response = { committed: true, uncertain: false, reconciliation: { ...audit, balance } };
        transaction.set(requestRef, { uid, previewFingerprint: input.expectedPreviewFingerprint, confirmationFingerprint, response, createdAt: committedAt, serverCreatedAt: FieldValue.serverTimestamp() });
        return response;
      });
    });
  }

  async function startCount(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before starting an opening-stock count.");
    const input = countInput(request.data);
    return db.runTransaction(async (transaction) => {
      const [profileDoc, modeDoc, productDoc, setupDoc, countDoc] = await Promise.all([
        transaction.get(db.collection("users").doc(uid)), transaction.get(db.collection("settings").doc("secureSales")),
        transaction.get(db.collection("products").doc(input.productId)), transaction.get(db.collection("openingStockProducts").doc(input.productId)),
        transaction.get(db.collection("openingStockCounts").doc(input.productId))
      ]);
      const profile = profileDoc.exists ? profileDoc.data() : null;
      const product = productDoc.exists ? productDoc.data() : null;
      const setup = setupDoc.exists ? setupDoc.data() : null;
      if (!profile || profile.role !== "admin" || profile.active === false || profile.isActive === false) fail("permission-denied", "Only an active Admin can start an opening-stock count.");
      if (modeDoc.exists && modeDoc.data().enabled === true) fail("failed-precondition", "Opening-stock counting is unavailable in secure inventory mode.");
      if (!product || !setup || Number(product.inventorySchemaVersion) === 2 || setup.status !== "unverified" || setup.revision !== input.expectedRevision) fail("failed-precondition", "Reload the eligible product before starting its opening-stock count.");
      if (!Number.isSafeInteger(product.quantity) || product.quantity !== 0 || Number(product.sellableQuantity || 0) !== 0) fail("failed-precondition", "Recorded stock needs reconciliation before physical count can begin.");
      if (countDoc.exists && countDoc.data()?.status === "counting") fail("failed-precondition", "An opening-stock count is already active for this product.");
      const startedBy = actor(profile, uid);
      const count = { productId: input.productId, status: "counting", setupRevision: setup.revision, baseUnit: setup.baseUnit, bulkEnabled: setupBulkEnabled(setup), bulkUnit: setup.bulkUnit, unitsPerBulk: setup.unitsPerBulk, startedBy, startedAt: new Date().toISOString(), revision: 1 };
      transaction.set(db.collection("openingStockCounts").doc(input.productId), { ...count, serverStartedAt: FieldValue.serverTimestamp() });
      transaction.update(db.collection("openingStockProducts").doc(input.productId), { status: "counting", revision: setup.revision + 1, countingBy: startedBy, countingAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      return { committed: true, count: { ...count, setupRevision: setup.revision + 1 } };
    });
  }

  async function cancelCount(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before cancelling an opening-stock count.");
    const input = countInput(request.data);
    return db.runTransaction(async (transaction) => {
      const [profileDoc, setupDoc, countDoc] = await Promise.all([transaction.get(db.collection("users").doc(uid)), transaction.get(db.collection("openingStockProducts").doc(input.productId)), transaction.get(db.collection("openingStockCounts").doc(input.productId))]);
      const profile = profileDoc.exists ? profileDoc.data() : null; const setup = setupDoc.exists ? setupDoc.data() : null; const count = countDoc.exists ? countDoc.data() : null;
      if (!profile || profile.role !== "admin" || profile.active === false || profile.isActive === false) fail("permission-denied", "Only an active Admin can cancel an opening-stock count.");
      if (!setup || !count || setup.status !== "counting" || count.status !== "counting" || setup.revision !== input.expectedRevision) fail("aborted", "This count changed. Reload before cancelling.");
      const cancelledBy = actor(profile, uid);
      transaction.update(countDoc.ref, { status: "cancelled", cancelledBy, cancelledAt: FieldValue.serverTimestamp(), revision: Number(count.revision || 1) + 1 });
      transaction.update(setupDoc.ref, { status: "unverified", revision: setup.revision + 1, updatedAt: FieldValue.serverTimestamp(), updatedBy: cancelledBy });
      return { committed: true, status: "cancelled" };
    });
  }

  async function confirmCount(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before confirming an opening-stock count.");
    const input = countInput(request.data, { allowZero: true });
    if (input.batches === null) fail("invalid-argument", "Enter counted batches. Use an empty list to confirm explicit zero stock.");
    return db.runTransaction(async (transaction) => {
      const [profileDoc, productDoc, setupDoc, countDoc, balanceDoc] = await Promise.all([
        transaction.get(db.collection("users").doc(uid)), transaction.get(db.collection("products").doc(input.productId)), transaction.get(db.collection("openingStockProducts").doc(input.productId)), transaction.get(db.collection("openingStockCounts").doc(input.productId)), transaction.get(db.collection("openingStockBalances").doc(input.productId))
      ]);
      const profile = profileDoc.exists ? profileDoc.data() : null; const product = productDoc.exists ? productDoc.data() : null; const setup = setupDoc.exists ? setupDoc.data() : null; const count = countDoc.exists ? countDoc.data() : null;
      if (!profile || profile.role !== "admin" || profile.active === false || profile.isActive === false) fail("permission-denied", "Only an active Admin can confirm an opening-stock count.");
      if (!product || !setup || !count || balanceDoc.exists || setup.status !== "counting" || count.status !== "counting" || setup.revision !== input.expectedRevision || !Number.isSafeInteger(product.quantity) || product.quantity !== 0 || Number(product.sellableQuantity || 0) !== 0 || count.setupRevision !== setup.revision - 1) fail("aborted", "This count or product changed. Reload before confirming.");
      // The approved opening prices become the normal legacy product prices at
      // activation. Revalidate the persisted approval so a malformed setup can
      // never activate stock with a zero-price checkout path.
      const approved = validateSetup(persistedSetupInput(setup.productId, setup));
      const totalBaseQuantity = input.batches.reduce((total, batch) => safeAdd(total, batch.baseQuantity, "opening balance"), 0);
      const confirmedBy = actor(profile, uid);
      const batches = input.batches.map((batch) => ({ id: `OB-${hash(`${input.productId}\u0000${batch.reference}`).slice(0, 24)}`, reference: batch.reference, baseQuantity: batch.baseQuantity, remainingBaseQuantity: batch.baseQuantity, inventoryStatus: "active", expiryDate: null, costStatus: "unknown" }));
      const balance = { productId: input.productId, schemaVersion: 1, inventoryMode: "legacy", totalBaseQuantity, remainingBaseQuantity: totalBaseQuantity, baseUnit: count.baseUnit, bulkEnabled: approved.bulkEnabled, bulkUnit: count.bulkUnit, unitsPerBulk: count.unitsPerBulk, costStatus: "unknown", batches, confirmedBy, confirmedAt: new Date().toISOString() };
      transaction.set(balanceDoc.ref, { ...balance, serverConfirmedAt: FieldValue.serverTimestamp() });
      transaction.update(productDoc.ref, {
        quantity: totalBaseQuantity,
        baseUnit: approved.baseUnit,
        sellingPrice: approved.basePricePesewas / 100,
        packagingNeedsReview: false,
        bulkEnabled: approved.bulkEnabled,
        bulkSellingPrice: approved.bulkEnabled ? approved.bulkPricePesewas / 100 : null,
        ...(approved.bulkEnabled
          ? { bulkUnit: approved.bulkUnit, unitsPerBulk: approved.unitsPerBulk }
          : { bulkUnit: null, unitsPerBulk: null }),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: confirmedBy.uid
      });
      transaction.update(setupDoc.ref, { status: "verified", revision: setup.revision + 1, verifiedBy: confirmedBy, verifiedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      transaction.update(countDoc.ref, { status: "confirmed", confirmedBy, confirmedAt: FieldValue.serverTimestamp(), revision: Number(count.revision || 1) + 1, totalBaseQuantity });
      return { committed: true, balance };
    });
  }

  function provisionalSubmitInput(data) {
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        Object.keys(data).some((key) => !["idempotencyKey", "expectedQuoteFingerprint", "items", "paymentMethod", "payment", "authorizeEnteredPrices"].includes(key))) {
      fail("invalid-argument", "Invalid provisional opening-stock sale request.");
    }
    const idempotencyKey = requestKey(data.idempotencyKey);
    if (typeof data.expectedQuoteFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(data.expectedQuoteFingerprint)) {
      fail("failed-precondition", "Review the current provisional quote before completing this sale.");
    }
    if (data.authorizeEnteredPrices !== undefined && typeof data.authorizeEnteredPrices !== "boolean") {
      fail("invalid-argument", "Price authorization must be confirmed explicitly.");
    }
    return { idempotencyKey, expectedQuoteFingerprint: data.expectedQuoteFingerprint, payment: data.payment,
      authorizeEnteredPrices: data.authorizeEnteredPrices === true,
      quoteData: provisionalQuoteInput({ items: data.items, paymentMethod: data.paymentMethod }) };
  }

  async function submitProvisionalSale(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before completing a sale.");
    const input = provisionalSubmitInput(request.data);
    assertCoordinatorCaller(request, input.idempotencyKey, fail);
    const fingerprint = hash(JSON.stringify({ ...input.quoteData, payment: input.payment, expectedQuoteFingerprint: input.expectedQuoteFingerprint,
      authorizeEnteredPrices: input.authorizeEnteredPrices }));
    const requestHash = hash(`${uid}\u0000${input.idempotencyKey}`);
    const requestRef = db.collection("provisionalOpeningStockSaleRequests").doc(requestHash);
    const saleId = `POSL-${requestHash.slice(0, 24)}`;

    const recovered = await db.runTransaction(async (transaction) => {
      const [profileDoc, savedDoc] = await Promise.all([transaction.get(db.collection("users").doc(uid)), transaction.get(requestRef)]);
      if (!activeSeller(profileDoc.exists ? profileDoc.data() : null)) fail("permission-denied", "This staff account cannot create sales.");
      if (!savedDoc.exists) return null;
      const saved = savedDoc.data() || {};
      if (saved.uid !== uid || saved.fingerprint !== fingerprint || !saved.response) fail("already-exists", "This idempotency key was already used with a different sale.");
      return saved.response;
    });
    if (recovered) return recovered;

    const quote = await quoteProvisionalSale({ auth: request.auth, data: input.quoteData });
    if (quote.quoteFingerprint !== input.expectedQuoteFingerprint) {
      fail("failed-precondition", "Provisional details, tax settings, or eligibility changed. Review the refreshed checkout before confirming.");
    }

    return db.runTransaction(async (transaction) => {
      await readCoordinatorFence({ transaction, db, request, uid, type: "provisional", key: input.idempotencyKey, quoteFingerprint: input.expectedQuoteFingerprint, fail });
      const existing = await transaction.get(requestRef);
      if (existing.exists) {
        const saved = existing.data() || {};
        if (saved.uid !== uid || saved.fingerprint !== fingerprint || !saved.response) fail("already-exists", "This idempotency key was already used with a different sale.");
        return saved.response;
      }
      const eligible = await eligibleProvisionalLines(transaction, uid, input.quoteData.items);
      const profile = eligible[0].profile;
      if (input.authorizeEnteredPrices && !activeAdmin(profile)) {
        fail("permission-denied", "Only an active Admin can authorize an entered provisional selling price.");
      }
      const taxDoc = await transaction.get(db.collection("settings").doc("tax"));
      if (!taxDoc.exists) fail("failed-precondition", "Business tax settings must be saved first.");
      const calculatedTax = calculateTax(quote.sale.subtotalPesewas, normalizedTax(taxDoc.data()));
      const plans = provisionalRevisionPlan(eligible);
      const revisions = input.quoteData.items.map((line) => plans.get(line.productId).revision);
      if (quote.sale.items.some((item, index) => item.provisionalRevision !== revisions[index]) ||
          hash(JSON.stringify({ input: input.quoteData, revisions, items: quote.sale.items, calculatedTax })) !== quote.quoteFingerprint) {
        fail("failed-precondition", "Provisional details, tax settings, or eligibility changed. Review the refreshed checkout before confirming.");
      }
      const createdBy = actor(profile, uid);
      const payment = validatePaymentDetails({ method: quote.sale.paymentMethod, payment: input.payment, totalAmountPesewas: calculatedTax.totalAmountPesewas, fail, allowLegacyOmission: true });
      const committedAt = new Date().toISOString();
      // Only units that have never been authorized are added here. A retry
      // recovers before this point, and later sales at the saved price need no
      // repeat authorization.
      const priceAuthorizations = input.authorizeEnteredPrices
        ? eligible.filter(({ provisional, line }) => !authorizedDetailsByUnit(provisional)[line.details.saleUnit])
          .map(({ line }) => ({ productId: line.productId, saleUnit: line.details.saleUnit,
            unit: line.details.saleUnit === "bulk" ? line.details.bulkUnit : line.details.baseUnit,
            unitPricePesewas: line.details.unitPricePesewas,
            setupRevision: plans.get(line.productId).revision,
            authorizedBy: createdBy, authorizedAt: committedAt }))
        : [];
      const authorizationsByProduct = new Map();
      for (const authorization of priceAuthorizations) {
        const existing = authorizationsByProduct.get(authorization.productId) || {};
        const line = input.quoteData.items.find((entry) => entry.productId === authorization.productId && entry.details.saleUnit === authorization.saleUnit);
        authorizationsByProduct.set(authorization.productId, { ...existing, [authorization.saleUnit]: line.details });
      }
      const writtenProducts = new Set();
      eligible.forEach(({ provisional, provisionalRef, line }) => {
        if (writtenProducts.has(line.productId)) return;
        writtenProducts.add(line.productId);
        const plan = plans.get(line.productId);
        const newAuthorizations = authorizationsByProduct.get(line.productId) || {};
        const authorizedUpdate = Object.keys(newAuthorizations).length
          ? { authorizedDetailsByUnit: { ...authorizedDetailsByUnit(provisional), ...newAuthorizations } }
          : {};
        if (plan.changed) {
          const revision = { productId: line.productId, revision: plan.revision, details: plan.latest,
            detailsByUnit: plan.latestByUnit, source: "cashier_sale", enteredBy: createdBy, enteredAt: committedAt };
          transaction.set(provisionalRef.collection("revisions").doc(String(plan.revision)), { ...revision, serverEnteredAt: FieldValue.serverTimestamp() });
          transaction.set(provisionalRef, { productId: line.productId, status: "needs_review", revision: plan.revision,
            latest: plan.latest, latestByUnit: plan.latestByUnit, latestSource: "cashier_sale", latestEnteredBy: createdBy,
            createdBy: provisional?.createdBy || createdBy, createdAt: provisional?.createdAt || FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(), salesStarted: true, ...authorizedUpdate }, { merge: true });
        } else {
          transaction.update(provisionalRef, { salesStarted: true, updatedAt: FieldValue.serverTimestamp(), ...authorizedUpdate });
        }
      });
      const items = quote.sale.items.map((item) => ({ ...item }));
      // This authorizes only the explicit unit prices carried by this sale.
      // It neither supplies the other unit's price nor activates stock; later
      // changes to an authorized unit go through Price Changes.
      const sale = {
        id: saleId, schemaVersion: 1, inventorySchemaVersion: 1,
        openingStock: true, provisionalOpeningStock: true, stockEffect: "unverified",
        costStatus: "unknown", profit: null, currency: "GHS", paymentMethod: quote.sale.paymentMethod, ...(payment ? { payment } : {}),
        createdBy, user: createdBy.fullName, items, productId: items.length === 1 ? items[0].productId : null,
        product: items.length === 1 ? items[0].name : "Multiple Items", qty: items.length === 1 ? items[0].quantity : items.length,
        saleUnit: items.length === 1 ? items[0].unitLabel : "items", saleUnitType: items.length === 1 ? items[0].saleUnit : "mixed",
        actualQtySold: items.reduce((total, item) => safeAdd(total, item.baseQuantity, "sale quantity"), 0), subtotalPesewas: calculatedTax.subtotalPesewas,
        subtotalAmount: calculatedTax.subtotalPesewas / 100, netAmountPesewas: calculatedTax.netAmountPesewas,
        grossAmountPesewas: calculatedTax.grossAmountPesewas, netAmount: calculatedTax.netAmountPesewas / 100,
        grossAmount: calculatedTax.grossAmountPesewas / 100, pricingBasis: calculatedTax.pricingBasis,
        pricingCalculationVersion: calculatedTax.pricingCalculationVersion, taxBreakdown: legacyTax(calculatedTax),
        taxSettingsSnapshot: calculatedTax, totalAmountPesewas: calculatedTax.totalAmountPesewas,
        totalAmount: calculatedTax.totalAmountPesewas / 100, quoteFingerprint: quote.quoteFingerprint,
        ...(priceAuthorizations.length ? { priceAuthorizations } : {}),
        provisionalRevisions: items.map((item) => ({ productId: item.productId, revision: item.provisionalRevision })), createdAt: committedAt,
        committedAt, syncStatus: "synced", cloudSyncedAt: committedAt
      };
      const response = { committed: true, saleId, sale };
      transaction.set(db.collection("sales").doc(saleId), { ...sale, serverCreatedAt: FieldValue.serverTimestamp() });
      for (const authorization of priceAuthorizations) {
        const authorizationRef = db.collection("provisionalOpeningStockProducts").doc(authorization.productId)
          .collection("priceAuthorizations").doc(`${saleId}-${authorization.saleUnit}`);
        transaction.set(authorizationRef, { ...authorization, saleId, serverAuthorizedAt: FieldValue.serverTimestamp() });
      }
      transaction.set(requestRef, { uid, fingerprint, response, saleId, createdAt: committedAt, serverCreatedAt: FieldValue.serverTimestamp() });
      return response;
    });
  }

  function approvalDraft(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).some((key) => !["baseUnit", "bulkEnabled", "bulkUnit", "unitsPerBulk", "basePricePesewas", "bulkPricePesewas"].includes(key))) {
      fail("invalid-argument", "Invalid approval draft.");
    }
    const optionalLabel = (entry, field) => entry == null || entry === "" ? null : shortLabel(entry, field);
    const optionalInteger = (entry, field, min, max) => entry == null || entry === "" ? null : boundedInteger(entry, field, min, max);
    if (typeof value.bulkEnabled !== "boolean") fail("invalid-argument", "Choose whether this product is sold in bulk.");
    return {
      baseUnit: optionalLabel(value.baseUnit, "Individual unit"),
      bulkEnabled: value.bulkEnabled,
      bulkUnit: optionalLabel(value.bulkUnit, "Bulk unit"),
      unitsPerBulk: optionalInteger(value.unitsPerBulk, "Individual units per bulk", 1, 1000000),
      basePricePesewas: optionalInteger(value.basePricePesewas, "Individual price", 1, 1000000000),
      bulkPricePesewas: optionalInteger(value.bulkPricePesewas, "Bulk price", 1, 1000000000)
    };
  }

  function completeApprovalSetup(id, draft) {
    return validateSetup({
      productId: id,
      baseUnit: draft.baseUnit,
      bulkEnabled: draft.bulkEnabled,
      ...(draft.bulkEnabled ? {
        bulkUnit: draft.bulkUnit,
        unitsPerBulk: draft.unitsPerBulk,
        bulkPricePesewas: draft.bulkPricePesewas
      } : {}),
      basePricePesewas: draft.basePricePesewas,
      expectedRevision: 0,
      confirmUncounted: true
    });
  }

  function reviewInput(data) {
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !["productId", "expectedRevision", "decision", "details", "approval"].includes(key))) fail("invalid-argument", "Invalid provisional review request.");
    const decision = data.decision;
    if (!["correct", "draft", "approve"].includes(decision)) fail("invalid-argument", "Choose whether to save a correction, draft, or approval.");
    const id = productId(data.productId);
    const expectedRevision = boundedInteger(data.expectedRevision, "Revision", 1, 1000000000);
    if (decision === "correct") {
      if (data.approval !== undefined) fail("invalid-argument", "Approval fields cannot be saved with a cashier correction.");
      return { productId: id, expectedRevision, decision, details: provisionalDetails(data.details), approval: null };
    }
    if (data.details !== undefined) fail("invalid-argument", "Cashier submission fields are read-only during approval.");
    const draft = approvalDraft(data.approval);
    return { productId: id, expectedRevision, decision, details: null,
      approval: decision === "approve" ? completeApprovalSetup(id, draft) : draft };
  }

  async function reviewProvisionalProduct(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before reviewing provisional details.");
    const input = reviewInput(request.data);
    return db.runTransaction(async (transaction) => {
      const { profile, provisional, provisionalRef } = await assertProvisionalEligibility(transaction, { uid, productId: input.productId, requireSeller: false });
      if (!provisional || provisional.revision !== input.expectedRevision) fail("aborted", "Provisional details changed. Reload and explicitly resolve the conflict.");
      // The Firestore SDK requires every transaction read to precede its first
      // write. Approval depends on the saved tax configuration, so load it
      // before recording either the revision or review audit entry.
      const taxDoc = input.decision === "approve"
        ? await transaction.get(db.collection("settings").doc("tax"))
        : null;
      if (input.decision === "approve" && !taxDoc.exists) {
        fail("failed-precondition", "Business tax settings must be saved before approval.");
      }
      const reviewer = actor(profile, uid);
      const reviewedAt = new Date().toISOString();
      if (input.decision === "draft") {
        const draftRevision = Number(provisional.approvalDraftRevision || 0) + 1;
        const draft = { productId: input.productId, forRevision: provisional.revision,
          approval: input.approval, source: "review", decision: "draft",
          enteredBy: reviewer, enteredAt: reviewedAt, draftRevision };
        transaction.set(provisionalRef.collection("reviews").doc(`draft-${draftRevision}`), {
          ...draft, reviewedBy: reviewer, reviewedAt,
          serverReviewedAt: FieldValue.serverTimestamp()
        });
        transaction.update(provisionalRef, {
          approvalDraft: input.approval,
          approvalDraftForRevision: provisional.revision,
          approvalDraftRevision: draftRevision,
          updatedAt: FieldValue.serverTimestamp()
        });
        return { committed: true, status: "needs_review", revision: provisional.revision, draftRevision };
      }
      const nextRevision = provisional.revision + 1;
      const latestByUnit = input.decision === "correct"
        ? { ...latestDetailsByUnit(provisional), [input.details.saleUnit]: input.details }
        : latestDetailsByUnit(provisional);
      if (input.decision === "correct") {
        assertConsistentProvisionalPackaging(Object.values(latestByUnit));
      }
      const revision = { productId: input.productId, revision: nextRevision,
        details: input.decision === "correct" ? input.details : provisional.latest,
        detailsByUnit: latestByUnit,
        approval: input.decision === "approve" ? input.approval : null,
        source: "review", decision: input.decision, enteredBy: reviewer,
        enteredAt: reviewedAt, replacesRevision: provisional.revision };
      transaction.set(provisionalRef.collection("revisions").doc(String(nextRevision)), { ...revision, serverEnteredAt: FieldValue.serverTimestamp() });
      transaction.set(provisionalRef.collection("reviews").doc(String(nextRevision)), { ...revision, reviewedBy: reviewer, reviewedAt, serverReviewedAt: FieldValue.serverTimestamp() });
      if (input.decision === "correct") {
        transaction.update(provisionalRef, { revision: nextRevision, latest: input.details, latestByUnit, latestSource: "review", latestEnteredBy: reviewer, updatedAt: FieldValue.serverTimestamp() });
        return { committed: true, status: "needs_review", revision: nextRevision };
      }
      // Both prices are explicit reviewer input. In particular, do not derive a
      // base price from the cashier's bulk price (or vice versa).
      const approved = input.approval;
      transaction.set(db.collection("openingStockProducts").doc(input.productId), {
        ...approved, status: "unverified", revision: 1, salesStarted: provisional.salesStarted === true,
        approvedBy: uid, approvedFromProvisionalRevision: nextRevision,
        createdBy: uid, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
      });
      transaction.update(provisionalRef, { status: "approved", revision: nextRevision, latest: provisional.latest, latestByUnit,
        latestSource: "review", latestEnteredBy: reviewer, approvedSetupRevision: 1,
        updatedAt: FieldValue.serverTimestamp() });
      return { committed: true, status: "approved", revision: nextRevision, setupRevision: 1 };
    });
  }

  function receiptText(value, field, { required = true, max = 240 } = {}) {
    const result = String(value ?? "").trim();
    if (required && !result) fail("invalid-argument", `${field} is required.`);
    if (result.length > max || /[\x00-\x1f\x7f]/.test(result)) fail("invalid-argument", `${field} is invalid.`);
    return result;
  }

  function receiptInput(data) {
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !["idempotencyKey", "productId", "bulkQuantity", "looseBaseQuantity", "supplier", "invoiceNumber", "purchaseDate", "paymentStatus", "dueDate", "notes", "receivedBy", "totalPurchaseCostPesewas", "additionalExpensesPesewas", "expiryDate"].includes(key))) fail("invalid-argument", "Invalid opening-stock delivery request.");
    const bulkQuantity = boundedInteger(data.bulkQuantity, "Bulk quantity", 0, 1000000000);
    const looseBaseQuantity = boundedInteger(data.looseBaseQuantity, "Loose base quantity", 0, 1000000000);
    if (!bulkQuantity && !looseBaseQuantity) fail("invalid-argument", "Enter a positive delivery quantity.");
    return {
      idempotencyKey: requestKey(data.idempotencyKey), productId: productId(data.productId), bulkQuantity, looseBaseQuantity,
      supplier: receiptText(data.supplier, "Supplier"), invoiceNumber: receiptText(data.invoiceNumber, "Invoice number"),
      purchaseDate: receiptText(data.purchaseDate, "Purchase date", { max: 40 }), paymentStatus: receiptText(data.paymentStatus, "Payment status", { max: 80 }),
      dueDate: receiptText(data.dueDate, "Due date", { required: false, max: 40 }), notes: receiptText(data.notes, "Notes", { required: false, max: 4000 }),
      receivedBy: receiptText(data.receivedBy, "Received by"), totalPurchaseCostPesewas: boundedInteger(data.totalPurchaseCostPesewas, "Purchase cost", 0, 1000000000000),
      additionalExpensesPesewas: boundedInteger(data.additionalExpensesPesewas || 0, "Additional expenses", 0, 1000000000000),
      expiryDate: receiptText(data.expiryDate, "Expiry date", { required: false, max: 40 })
    };
  }

  async function submitVerifiedReceipt(request) {
    const uid = request.auth?.uid; if (!uid) fail("unauthenticated", "Sign in before recording a delivery.");
    const input = receiptInput(request.data); const requestHash = hash(`${uid}\u0000${input.idempotencyKey}`); const ref = db.collection("openingStockReceiptRequests").doc(requestHash);
    return db.runTransaction(async (transaction) => {
      const [profileDoc, productDoc, setupDoc, balanceDoc, existing] = await Promise.all([transaction.get(db.collection("users").doc(uid)), transaction.get(db.collection("products").doc(input.productId)), transaction.get(db.collection("openingStockProducts").doc(input.productId)), transaction.get(db.collection("openingStockBalances").doc(input.productId)), transaction.get(ref)]);
      const profile = profileDoc.exists ? profileDoc.data() : null;
      if (!profile || !["admin", "manager", "storekeeper"].includes(profile.role) || profile.active === false || profile.isActive === false) fail("permission-denied", "Only active stock staff can record a delivery.");
      if (existing.exists) { const saved = existing.data() || {}; if (saved.uid !== uid || saved.inputFingerprint !== hash(JSON.stringify(input))) fail("already-exists", "This delivery key was already used with different details."); return { committed: true, receipt: saved }; }
      const product = productDoc.exists ? productDoc.data() : null; const setup = setupDoc.exists ? setupDoc.data() : null;
      if (!product || !setup || setup.status !== "verified" || !balanceDoc.exists) fail("failed-precondition", "Confirm opening stock first, then record this delivery from Receive Stock.");
      if (!setupBulkEnabled(setup) && input.bulkQuantity) fail("failed-precondition", "This verified product accepts individual-unit deliveries only.");
      const baseQuantity = safeAdd(safeMultiply(input.bulkQuantity, setupBulkEnabled(setup) ? setup.unitsPerBulk : 0, "Delivery quantity"), input.looseBaseQuantity, "Delivery quantity");
      const receipt = { id: `OSR-${requestHash.slice(0, 24)}`, requestId: requestHash, uid, inputFingerprint: hash(JSON.stringify(input)), status: "pending", revision: 1, productId: input.productId, productName: String(product.name || input.productId), batchId: `ORB-${requestHash.slice(0, 24)}`, baseUnit: setup.baseUnit, bulkEnabled: setupBulkEnabled(setup), bulkUnit: setupBulkEnabled(setup) ? setup.bulkUnit : null, unitsPerBulk: setup.unitsPerBulk, bulkQuantityReceived: input.bulkQuantity, looseBaseQuantityReceived: input.looseBaseQuantity, quantityReceived: baseQuantity, baseUnitsReceived: baseQuantity, totalPurchaseCost: input.totalPurchaseCostPesewas / 100, additionalExpenses: input.additionalExpensesPesewas / 100, totalLandedCost: (input.totalPurchaseCostPesewas + input.additionalExpensesPesewas) / 100, unitCost: (input.totalPurchaseCostPesewas + input.additionalExpensesPesewas) / 100 / baseQuantity, receivedQuantityBreakdown: { bulkQuantity: input.bulkQuantity, looseBaseQuantity: input.looseBaseQuantity, baseQuantity }, createdBy: actor(profile, uid), createdAt: new Date().toISOString() };
      transaction.set(ref, { ...receipt, serverCreatedAt: FieldValue.serverTimestamp() });
      return { committed: true, receipt };
    });
  }

  async function approveVerifiedReceipt(request) {
    const uid = request.auth?.uid; if (!uid) fail("unauthenticated", "Sign in before approving a delivery.");
    const data = request.data;
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some((key) => !["receiptId", "expectedRevision"].includes(key))) fail("invalid-argument", "Invalid delivery approval request.");
    const receiptId = receiptText(data.receiptId, "Receipt ID", { max: 128 }); const expectedRevision = boundedInteger(data.expectedRevision, "Revision", 1, 1000000000);
    return db.runTransaction(async (transaction) => {
      const receiptRef = db.collection("openingStockReceiptRequests").doc(receiptId); const receiptDoc = await transaction.get(receiptRef);
      if (!receiptDoc.exists) fail("not-found", "Pending delivery not found."); const receipt = receiptDoc.data() || {};
      const [profileDoc, productDoc, setupDoc, balanceDoc] = await Promise.all([transaction.get(db.collection("users").doc(uid)), transaction.get(db.collection("products").doc(receipt.productId)), transaction.get(db.collection("openingStockProducts").doc(receipt.productId)), transaction.get(db.collection("openingStockBalances").doc(receipt.productId))]);
      const profile = profileDoc.exists ? profileDoc.data() : null;
      if (!profile || !["admin", "manager"].includes(profile.role) || profile.active === false || profile.isActive === false) fail("permission-denied", "Only an active Manager or Admin can approve a delivery.");
      if (receipt.status === "approved") return { committed: true, receipt };
      if (receipt.status !== "pending" || receipt.revision !== expectedRevision) fail("aborted", "This delivery changed. Reload before approving.");
      const product = productDoc.exists ? productDoc.data() : null; const setup = setupDoc.exists ? setupDoc.data() : null;
      if (!product || !setup || setup.status !== "verified" || !balanceDoc.exists) fail("failed-precondition", "Confirm opening stock first before approving this delivery.");
      const quantity = Number(product.quantity); if (!Number.isSafeInteger(quantity) || quantity < 0) fail("failed-precondition", "Recorded stock needs reconciliation before this delivery can be approved.");
      const approvedBy = actor(profile, uid); const approvedAt = new Date().toISOString();
      transaction.update(productDoc.ref, { quantity: safeAdd(quantity, receipt.quantityReceived, "Recorded stock"), baseUnit: setup.baseUnit, bulkEnabled: setupBulkEnabled(setup), bulkUnit: setupBulkEnabled(setup) ? setup.bulkUnit : null, unitsPerBulk: setupBulkEnabled(setup) ? setup.unitsPerBulk : null, updatedAt: FieldValue.serverTimestamp(), updatedBy: uid });
      transaction.set(db.collection("stockReceipts").doc(receipt.id), { ...receipt, status: "approved", approvedBy, approvedAt, openingStockReceiptApproval: true, serverApprovedAt: FieldValue.serverTimestamp() });
      const approved = { ...receipt, status: "approved", revision: receipt.revision + 1, approvedBy, approvedAt };
      transaction.update(receiptRef, { status: "approved", revision: approved.revision, approvedBy, approvedAt, serverApprovedAt: FieldValue.serverTimestamp() });
      return { committed: true, receipt: approved };
    });
  }

  return { configureProduct, quoteSale, submitSale, startCount, cancelCount, confirmCount,
    previewReconciliation, confirmReconciliation,
    provisionalEligibility, quoteProvisionalSale, submitProvisionalSale, reviewProvisionalProduct,
    submitVerifiedReceipt, approveVerifiedReceipt };

}

module.exports = { createOpeningStockService };
