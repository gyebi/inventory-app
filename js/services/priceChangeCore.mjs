export const supportsBulkPriceChanges = (product = {}) => product.bulkEnabled !== false &&
  typeof product.bulkUnit === "string" && product.bulkUnit.trim() !== "" &&
  Number.isSafeInteger(Number(product.unitsPerBulk)) && Number(product.unitsPerBulk) >= 1;

export function priceToPesewas(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error("Enter a positive GHS amount with at most two decimal places.");
  const pesewas = Math.round(Number(text) * 100);
  if (!Number.isSafeInteger(pesewas) || pesewas < 1) throw new Error("Enter a positive GHS amount with at most two decimal places.");
  return pesewas;
}

export function productPricePesewas(product = {}, unit = "base") {
  const isSecure = Number(product.inventorySchemaVersion) === 2;
  const raw = isSecure
    ? (unit === "bulk" ? product.bulkSellingPricePesewas : product.sellingPricePesewas)
    : (unit === "bulk" ? product.bulkSellingPrice : product.sellingPrice);
  const amount = isSecure ? Number(raw) : Math.round(Number(raw) * 100);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

export function buildPriceChangeRequest({ product, baseInput = "", bulkInput = "", notes = "" }) {
  if (!product?.id) throw new Error("Choose a product before saving the price change.");
  const changes = {};
  const base = priceToPesewas(baseInput);
  const bulk = priceToPesewas(bulkInput);
  if (base !== null) changes.basePricePesewas = base;
  if (bulk !== null) {
    if (!supportsBulkPriceChanges(product)) throw new Error("This individual-only product has no bulk price.");
    changes.bulkPricePesewas = bulk;
  }
  if (Object.keys(changes).length === 0) throw new Error("Enter at least one new selling price. Blank fields are unchanged.");
  const expectedPrices = {
    ...(Object.hasOwn(changes, "basePricePesewas") ? { basePricePesewas: productPricePesewas(product, "base") } : {}),
    ...(Object.hasOwn(changes, "bulkPricePesewas") ? { bulkPricePesewas: productPricePesewas(product, "bulk") } : {})
  };
  for (const [key, next] of Object.entries(changes)) {
    if (expectedPrices[key] === next) throw new Error("The submitted price is unchanged. Enter a different price.");
  }
  return { productId: product.id, expectedPrices, changes, notes: String(notes || "").trim() };
}

export const formatPricePesewas = (value) => Number.isSafeInteger(value) && value > 0 ? `GH₵${(value / 100).toFixed(2)}` : "Not set";
