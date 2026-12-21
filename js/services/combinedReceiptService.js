// Builds a display-only customer receipt from durable, completed component
// sale snapshots. It never creates an accounting sale or re-reads products.
export function buildCombinedReceipt(attempt) {
  const groups = attempt?.response?.groups || [];
  if (!groups.length || groups.some((group) => group.status !== "completed" || !group.sale)) return null;
  // `saleId` is the durable Firestore document reference. Keep it when the
  // snapshot itself predates an `id` field, rather than manufacturing a new
  // customer receipt identity.
  const components = groups.map((group) => ({
    ...group.sale,
    id: group.saleId || group.sale.id || null,
    receiptSource: group.sale.openingStock === true || group.sale.provisionalOpeningStock === true
      ? "opening-stock"
      : "counted-stock",
  }));
  // Each persisted group retains the cart index. Match only against saved
  // component snapshots, then restore the customer's original basket order.
  const items = groups.flatMap((group) => (group.sale?.items || []).map((item) => ({
    item: {
      ...item,
      // These classifications are carried by the saved component sale, never
      // by a current product lookup that could have changed after checkout.
      receiptSource: group.sale.openingStock === true || group.sale.provisionalOpeningStock === true ? "opening-stock" : "counted-stock",
    },
    originalIndex: group.items?.find((line) => line.productId === item.productId && line.unit === (item.saleUnit || item.unit))?.originalIndex ?? Number.MAX_SAFE_INTEGER
  }))).sort((left, right) => left.originalIndex - right.originalIndex).map((entry) => entry.item);
  const savedPesewas = (sale, key) => {
    const direct = sale[`${key}Pesewas`];
    const tax = sale.taxSettingsSnapshot || sale.taxBreakdown || {};
    const fromTax = tax[`${key}Pesewas`];
    if (Number.isSafeInteger(direct) && direct >= 0) return direct;
    if (Number.isSafeInteger(fromTax) && fromTax >= 0) return fromTax;
    const amount = sale[key] ?? tax[key];
    return Number.isFinite(Number(amount)) && Number(amount) >= 0 ? Math.round(Number(amount) * 100) : null;
  };
  const sum = (key) => {
    const values = components.map((sale) => savedPesewas(sale, key));
    return values.every((value) => Number.isSafeInteger(value)) ? values.reduce((total, value) => total + value, 0) : null;
  };
  const totalAmountPesewas = sum("totalAmount");
  return {
    combinedReceipt: true, componentSaleIds: components.map((sale) => sale.id).filter(Boolean), componentSales: components,
    // This is a display-only receipt snapshot, not an accounting sale or new ID.
    id: components.map((sale) => sale.id).filter(Boolean).join(", "), createdAt: components[components.length - 1]?.createdAt,
    createdBy: components[0]?.createdBy, items,
    // The coordinator owns one customer payment for the entire basket.  Do
    // not copy it onto component sales: a partial basket must never look paid.
    ...(attempt?.response?.payment ? { payment: attempt.response.payment, paymentMethod: attempt.response.paymentMethod } : {}),
    ...(totalAmountPesewas === null ? { totalAmount: 0 } : { totalAmountPesewas, totalAmount: totalAmountPesewas / 100 })
  };
}
