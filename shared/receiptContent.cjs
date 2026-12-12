const RECEIPT_BUSINESS = Object.freeze({
  name: "Kay-Flo Enterprise",
  address: "Teshie Fertilizer Road",
  phone: "0241590268 / 0538700336",
  email: "kayflo218@gmail.com",
});

function cleanText(value, fallback = "") {
  const text = String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, " ")
    .replace(/[^\x20-\x7e]/g, "?")
    .replace(/\s+/g, " ")
    .trim();

  return text || fallback;
}

function amount(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function formatCurrency(value) {
  return `GHS ${amount(value).toFixed(2)}`;
}

function formatQuantity(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "0";
  return Number.isInteger(number) ? String(number) : String(number);
}

function formatTaxRate(value) {
  return `${amount(value).toFixed(1)}%`;
}

function formatReceiptReference(saleOrId) {
  const rawId = typeof saleOrId === "object" && saleOrId !== null
    ? saleOrId.id
    : saleOrId;
  const id = cleanText(rawId);
  const prefixedId = /^([A-Za-z][A-Za-z0-9]*)-([A-Za-z0-9]+)$/.exec(id);

  if (!prefixedId) return id || "N/A";

  const [, prefix, suffix] = prefixedId;
  return `${prefix}-${suffix.slice(0, 8)}`;
}

function formatReceiptDateTime(value) {
  if (!value) return "N/A";

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? cleanText(value, "N/A")
    : parsed.toLocaleString();
}

function getTaxBreakdown(sale = {}) {
  const breakdown = sale.tax || sale.taxBreakdown || {};

  return {
    subtotal: amount(sale.subtotalAmount ?? breakdown.subtotal ?? sale.totalAmount),
    vatRate: amount(breakdown.vatRate ?? sale.taxSettingsSnapshot?.vatRate),
    nhilRate: amount(breakdown.nhilRate ?? sale.taxSettingsSnapshot?.nhilRate),
    getfundRate: amount(breakdown.getfundRate ?? sale.taxSettingsSnapshot?.getfundRate),
    vatAmount: amount(breakdown.vatAmount),
    nhilAmount: amount(breakdown.nhilAmount),
    getfundAmount: amount(breakdown.getfundAmount),
    taxAmount: amount(breakdown.taxAmount),
    enabled: breakdown.enabled !== false,
    pricingBasis: breakdown.pricingBasis || sale.pricingBasis || "exclusive",
  };
}

function getCashierName(sale = {}) {
  return cleanText(
    sale.cashier ?? sale.createdBy?.fullName ?? sale.createdBy?.username ?? sale.user,
    "Unknown"
  );
}

function createReceiptContent(sale = {}) {
  const items = Array.isArray(sale.items) ? sale.items.slice(0, 100) : [];
  const combinedReceipt = sale.combinedReceipt === true;
  const componentReferences = Array.isArray(sale.componentSaleIds) ? sale.componentSaleIds.map(formatReceiptReference) : [];
  const receiptId = combinedReceipt
    ? (componentReferences.join(", ") || "N/A")
    : sale.receiptId
    ? formatReceiptReference(sale.receiptId)
    : formatReceiptReference(sale);

  return {
    business: RECEIPT_BUSINESS,
    receiptId,
    date: cleanText(sale.date ?? formatReceiptDateTime(sale.createdAt), "N/A"),
    cashier: getCashierName(sale),
    items: items.map((item = {}) => ({
      name: cleanText(item.name, "Item"),
      quantity: formatQuantity(item.quantity),
      unit: cleanText(item.unitLabel ?? item.unit),
      unitPrice: amount(item.unitPrice),
      total: amount(item.total),
    })),
    tax: getTaxBreakdown(sale),
    totalAmount: amount(sale.totalAmount),
    combinedReceipt,
    componentReferences,
  };
}

function getLineWidth(paperWidthMm) {
  return Number(paperWidthMm) >= 80 ? 48 : 32;
}

function wrapText(value, lineWidth) {
  const text = cleanText(value);
  const width = Math.max(1, Number(lineWidth) || getLineWidth());
  if (!text) return [""];

  const lines = [];
  let line = "";

  for (const word of text.split(/\s+/)) {
    if (word.length > width) {
      if (line) lines.push(line);
      line = "";
      for (let index = 0; index < word.length; index += width) {
        lines.push(word.slice(index, index + width));
      }
    } else if (!line) {
      line = word;
    } else if (line.length + word.length + 1 <= width) {
      line += ` ${word}`;
    } else {
      lines.push(line);
      line = word;
    }
  }

  if (line) lines.push(line);
  return lines;
}

function center(text, lineWidth) {
  return wrapText(text, lineWidth)
    .map((line) => " ".repeat(Math.floor((lineWidth - line.length) / 2)) + line)
    .join("\n");
}

function leftRight(left, right, lineWidth) {
  const rightText = cleanText(right);
  if (rightText.length > lineWidth - 2) {
    return [...wrapText(left, lineWidth), ...wrapText(rightText, lineWidth)].join("\n");
  }

  const leftLines = wrapText(left, Math.max(1, lineWidth - rightText.length - 1));
  const finalLeft = leftLines.pop() || "";
  const spaces = Math.max(1, lineWidth - finalLeft.length - rightText.length);
  return [...leftLines, finalLeft + " ".repeat(spaces) + rightText].join("\n");
}

function buildReceiptText(source = {}, { paperWidthMm = 58 } = {}) {
  const receipt = createReceiptContent(source);
  const lineWidth = getLineWidth(paperWidthMm);
  const lines = [
    center(receipt.business.name, lineWidth),
    center(receipt.business.address, lineWidth),
    center(`Tel: ${receipt.business.phone}`, lineWidth),
    center(receipt.business.email, lineWidth),
    center(receipt.combinedReceipt ? "MULTI-SALE CUSTOMER RECEIPT" : "SALES RECEIPT", lineWidth),
    "-".repeat(lineWidth),
    "Receipt:",
    ...wrapText(receipt.receiptId, lineWidth),
    leftRight("Date:", receipt.date, lineWidth),
    leftRight("Cashier:", receipt.cashier, lineWidth),
    ...(receipt.combinedReceipt ? ["Components:", ...receipt.componentReferences.flatMap((reference) => wrapText(reference, lineWidth)), "Amounts below are summed from saved component snapshots."] : []),
    "-".repeat(lineWidth),
  ];

  for (const item of receipt.items) {
    lines.push(...wrapText(item.name, lineWidth));
    lines.push(leftRight(
      `${item.quantity}${item.unit ? ` ${item.unit}` : ""} x ${item.unitPrice.toFixed(2)}`,
      formatCurrency(item.total),
      lineWidth
    ));
  }

  lines.push("-".repeat(lineWidth));

  if (receipt.tax.enabled && receipt.tax.pricingBasis !== "component snapshots") {
    lines.push(leftRight(receipt.tax.pricingBasis === "inclusive" ? "Net (tax included)" : "Subtotal", formatCurrency(receipt.tax.subtotal), lineWidth));
    lines.push(leftRight(`NHIL ${formatTaxRate(receipt.tax.nhilRate)}`, formatCurrency(receipt.tax.nhilAmount), lineWidth));
    lines.push(leftRight(`GETFund ${formatTaxRate(receipt.tax.getfundRate)}`, formatCurrency(receipt.tax.getfundAmount), lineWidth));
    lines.push(leftRight(`VAT ${formatTaxRate(receipt.tax.vatRate)}`, formatCurrency(receipt.tax.vatAmount), lineWidth));
    lines.push(leftRight("Total Tax", formatCurrency(receipt.tax.taxAmount), lineWidth));
    if (receipt.tax.pricingBasis === "inclusive") lines.push(center("TAXES INCLUDED IN TOTAL", lineWidth));
  }
  if (receipt.combinedReceipt && receipt.tax.enabled) {
    lines.push(leftRight("Saved component tax", formatCurrency(receipt.tax.taxAmount), lineWidth));
  }

  lines.push(
    "=".repeat(lineWidth),
    leftRight("TOTAL", formatCurrency(receipt.totalAmount), lineWidth),
    "=".repeat(lineWidth),
    "",
    center("Merry Christmas and a Prosperous New Year!", lineWidth),
    "",
    "",
    ""
  );

  return lines.join("\n");
}

module.exports = {
  RECEIPT_BUSINESS,
  cleanText,
  createReceiptContent,
  formatCurrency,
  formatReceiptReference,
  formatReceiptDateTime,
  getLineWidth,
  buildReceiptText,
};
