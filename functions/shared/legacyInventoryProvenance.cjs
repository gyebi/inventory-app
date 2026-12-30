"use strict";

// Legacy receipts predate the verified-opening workflow.  Once an explicit
// reconciliation has been confirmed, they are evidence for that count, not a
// second inventory source.  This module deliberately uses durable document
// IDs and approval state rather than receipt timestamps.

const asArray = (value) => Array.isArray(value) ? value : [];
const string = (value) => typeof value === "string" ? value.trim() : "";

function reconciliationBoundary({ openingBalance, reconciliation, openingSetup }) {
  const issues = [];
  if (openingBalance?.reconciliation !== true) return { reconciled: false, issues, supersededReceiptIds: new Set() };

  if (openingSetup?.status !== "verified" || !string(openingSetup.reconciliationId)) {
    issues.push({ code: "reconciliation_setup_unverified", message: "The reconciled opening-stock setup is incomplete." });
  }
  if (reconciliation?.status !== "confirmed" || reconciliation?.productId !== openingBalance.productId) {
    issues.push({ code: "reconciliation_audit_missing", message: "The confirmed reconciliation audit is unavailable or does not match the opening balance." });
  }
  if (reconciliation?.physicalCountInferredFromCatalog !== false || reconciliation?.receiptQuantitiesAddedToBalance !== false) {
    issues.push({ code: "reconciliation_boundary_ambiguous", message: "The reconciliation does not explicitly establish a physical-count receipt boundary." });
  }

  const sourceBoundary = reconciliation?.sourceBoundary || {};
  if (string(sourceBoundary.reconciliationRequestId) && string(openingSetup?.reconciliationId) &&
      sourceBoundary.reconciliationRequestId !== openingSetup.reconciliationId) {
    issues.push({ code: "reconciliation_request_mismatch", message: "The opening setup and reconciliation audit refer to different confirmations." });
  }
  const sourceIds = asArray(sourceBoundary.supersededReceiptIds).map(string).filter(Boolean);
  const auditedIds = asArray(reconciliation?.receiptDecisions).map((entry) => string(entry?.receiptId)).filter(Boolean);
  const supersededReceiptIds = new Set(sourceIds.length ? sourceIds : auditedIds);
  if (!supersededReceiptIds.size && asArray(reconciliation?.receiptDecisions).length) {
    issues.push({ code: "reconciliation_receipt_ids_invalid", message: "The reconciliation receipt decisions do not contain usable receipt IDs." });
  }
  if (!sourceIds.length && !auditedIds.length) {
    issues.push({ code: "reconciliation_receipt_boundary_missing", message: "The reconciliation has no explicit receipt source boundary." });
  }
  return { reconciled: true, issues, supersededReceiptIds };
}

function isApprovedOpeningDelivery(receipt, requests) {
  const requestId = string(receipt?.requestId);
  const request = requests.find((entry) => string(entry?.id) === requestId);
  if (receipt?.openingStockReceiptApproval !== true || receipt?.status !== "approved" || !request) return false;
  return request.status === "approved" &&
    string(request.productId) === string(receipt.productId) &&
    string(request.id) === requestId &&
    string(request.batchId) === string(receipt.batchId) &&
    Number(request.quantityReceived) === Number(receipt.quantityReceived);
}

/**
 * Produces the active source records for a legacy product. Historical receipt
 * records are returned separately so reporting can retain them without
 * treating them as sellable batches.
 */
function deriveLegacyInventorySources({
  productId,
  receipts = [],
  openingBalance = null,
  reconciliation = null,
  openingSetup = null,
  receiptRequests = []
} = {}) {
  const productReceipts = asArray(receipts).filter((entry) => string(entry?.productId) === string(productId));
  const boundary = reconciliationBoundary({ openingBalance, reconciliation, openingSetup });
  const result = {
    reconciled: boundary.reconciled,
    activeReceipts: [],
    openingBatches: [],
    historicalReceipts: [],
    unresolvedReceipts: [],
    issues: [...boundary.issues]
  };

  if (!boundary.reconciled) {
    result.activeReceipts = productReceipts;
    result.openingBatches = asArray(openingBalance?.batches);
    return result;
  }

  result.openingBatches = asArray(openingBalance?.batches);
  productReceipts.forEach((receipt) => {
    const receiptId = string(receipt?.id);
    if (boundary.supersededReceiptIds.has(receiptId)) {
      result.historicalReceipts.push(receipt);
      return;
    }
    if (isApprovedOpeningDelivery(receipt, asArray(receiptRequests))) {
      result.activeReceipts.push(receipt);
      return;
    }
    result.unresolvedReceipts.push(receipt);
    result.issues.push({
      code: "unresolved_reconciled_receipt",
      receiptId,
      message: `Receipt ${receiptId || "with no ID"} is neither audited as historical evidence nor a verified approved delivery.`
    });
  });
  // A batch identity must belong to exactly one current source.
  const batchCounts = new Map();
  for (const batch of result.openingBatches) {
    const id = string(batch?.id);
    if (id) batchCounts.set(id, (batchCounts.get(id) || 0) + 1);
  }
  for (const receipt of result.activeReceipts) {
    const id = string(receipt?.batchId);
    if (id) batchCounts.set(id, (batchCounts.get(id) || 0) + 1);
  }
  const duplicateIds = new Set(
    [...batchCounts].filter(([, count]) => count > 1).map(([id]) => id)
  );
  if (duplicateIds.size) {
    result.issues.push({
      code: "duplicate_current_stock_source",
      message: "Multiple current records use the same stock batch. An Admin must review the source records."
    });
    result.openingBatches = result.openingBatches.filter(
      (batch) => !duplicateIds.has(string(batch?.id))
    );
    const duplicates = result.activeReceipts.filter(
      (receipt) => duplicateIds.has(string(receipt?.batchId))
    );
    result.unresolvedReceipts.push(...duplicates);
    result.activeReceipts = result.activeReceipts.filter(
      (receipt) => !duplicateIds.has(string(receipt?.batchId))
    );
  }
  return result;
}

module.exports = { deriveLegacyInventorySources };


// Called only for an allocation whose batch is explicitly superseded.
// Missing, invalid, or boundary-equal timing must not silently discard stock.
function movementTime(value) {
  if (value && typeof value.toMillis === "function") {
    const result = value.toMillis();
    return Number.isFinite(result) ? result : null;
  }
  if (value instanceof Date) {
    const result = value.getTime();
    return Number.isFinite(result) ? result : null;
  }
  if (typeof value === "string" &&
      /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    const result = Date.parse(value);
    return Number.isFinite(result) ? result : null;
  }
  return null;
}

function isSupersededHistoricalAllocation(movement, reconciliation) {
  if (reconciliation?.status !== "confirmed") return false;
  const boundary = movementTime(reconciliation.reconciledAt);
  const recorded = movementTime(
    movement?.serverCreatedAt ??
    movement?.committedAt ??
    movement?.createdAt
  );
  return boundary !== null && recorded !== null && recorded < boundary;
}

module.exports.isSupersededHistoricalAllocation =
  isSupersededHistoricalAllocation;
