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

function pesewas(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function amountPesewas(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 100) : null;
}

function savedPesewas(sale, field) {
  const pesewasField = `${field}Pesewas`;
  const taxSources = [sale.taxSettingsSnapshot, sale.taxBreakdown, sale.tax]
    .filter((tax) => tax && typeof tax === "object" && !Array.isArray(tax));
  const values = [sale[pesewasField], ...taxSources.map((tax) => tax[pesewasField])];
  for (const value of values) {
    const exact = pesewas(value);
    if (exact !== null) return exact;
  }
  for (const value of [sale[field], ...taxSources.map((tax) => tax[field])]) {
    const converted = amountPesewas(value);
    if (converted !== null) return converted;
  }
  return null;
}

function savedTaxRate(sale, field) {
  const basisPointField = `${field}RateBasisPoints`;
  const taxSources = [sale.taxSettingsSnapshot, sale.taxBreakdown, sale.tax]
    .filter((tax) => tax && typeof tax === "object" && !Array.isArray(tax));
  for (const tax of taxSources) {
    const basisPoints = tax[basisPointField];
    if (Number.isSafeInteger(basisPoints) && basisPoints >= 0) return basisPoints / 100;
    const rate = Number(tax[`${field}Rate`]);
    if (Number.isFinite(rate) && rate >= 0) return rate;
  }
  return null;
}

function savedTaxSource(sale) {
  const tax = sale.taxSettingsSnapshot || sale.taxBreakdown || sale.tax;
  return tax && typeof tax === "object" && !Array.isArray(tax) ? tax : null;
}

function sumPesewas(values) {
  if (values.some((value) => !Number.isSafeInteger(value))) return null;
  const total = values.reduce((sum, value) => sum + value, 0);
  return Number.isSafeInteger(total) ? total : null;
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

function paymentContent(sale = {}, totalAmount = 0) {
  const saved = sale.payment;
  if (saved && typeof saved === "object" && !Array.isArray(saved)) {
    const integer = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const cashAppliedPesewas = integer(saved.cashAppliedPesewas);
    const momoAppliedPesewas = integer(saved.momoAppliedPesewas);
    const totalPaidPesewas = integer(saved.totalPaidPesewas);
    const cashReceivedPesewas = integer(saved.cashReceivedPesewas);
    const changeGivenPesewas = integer(saved.changeGivenPesewas);
    if ([cashAppliedPesewas, momoAppliedPesewas, totalPaidPesewas, cashReceivedPesewas, changeGivenPesewas].every((value) => value !== null)) {
      return { recorded: true, legacy: false, method: cleanText(saved.method || sale.paymentMethod), cashApplied: cashAppliedPesewas / 100, momoApplied: momoAppliedPesewas / 100, totalPaid: totalPaidPesewas / 100, cashReceived: cashReceivedPesewas / 100, changeGiven: changeGivenPesewas / 100 };
    }
  }
  // Historical sales retain their recorded method and total but never acquire
  // made-up tender/change values during a reprint.
  const method = cleanText(sale.paymentMethod, "");
  return method ? { recorded: true, legacy: true, method, cashApplied: null, momoApplied: null, totalPaid: totalAmount, cashReceived: null, changeGiven: null } : { recorded: false };
}

function receiptSection(item = {}) {
  return item.receiptSource === "opening-stock" ? "opening-stock" : "counted-stock";
}

function sectionContent(items) {
  const sections = [
    { key: "counted-stock", title: "Counted stock", items: [] },
    { key: "opening-stock", title: "Opening stock", items: [] },
  ];
  const byKey = new Map(sections.map((section) => [section.key, section]));
  for (const item of items) byKey.get(receiptSection(item)).items.push(item);
  return sections.filter((section) => section.items.length).map((section) => ({
    ...section,
    subtotalPesewas: sumPesewas(section.items.map((item) => item.totalPesewas)),
  }));
}

function taxRateLabel(name, tax) {
  const rates = tax.rates[name] || [];
  if (tax.missingRates[name]) return `${name} (saved rate unavailable)`;
  if (rates.length === 1) return `${name} ${formatTaxRate(rates[0])}`;
  if (rates.length > 1) return `${name} (${rates.map(formatTaxRate).join(", ")})`;
  return name;
}

function combinedTaxContent(componentSales) {
  const components = componentSales.slice(0, 100);
  const savedComponents = components.filter((sale) => savedTaxSource(sale));
  if (!savedComponents.length) return { present: false };

  const fields = ["vat", "nhil", "getfund", "tax"];
  const tax = { present: true, enabled: savedComponents.some((sale) => savedTaxSource(sale).enabled !== false), amounts: {}, rates: {}, missingAmounts: {}, missingRates: {} };
  for (const field of fields) {
    const amountField = `${field}Amount`;
    const values = components.map((sale) => savedPesewas(sale, amountField));
    tax.amounts[field] = sumPesewas(values);
    tax.missingAmounts[field] = values.some((value) => value === null);
  }
  for (const field of ["vat", "nhil", "getfund"]) {
    const rates = components.map((sale) => savedTaxRate(sale, field));
    tax.missingRates[field] = rates.some((rate) => rate === null);
    tax.rates[field] = [...new Set(rates.filter((rate) => rate !== null))];
  }
  const bases = components.map((sale) => String(savedTaxSource(sale)?.pricingBasis || sale.pricingBasis || ""));
  tax.hasInclusiveSale = bases.includes("inclusive");
  tax.allInclusive = bases.length > 0 && bases.every((basis) => basis === "inclusive");
  return tax;
}

function createReceiptContent(sale = {}) {
  // Adapters may prepare this immutable display snapshot before sending it to
  // another output. Do not normalize it again and lose combined-sale fields.
  if (sale.receiptContentVersion === 2) return sale;
  const items = Array.isArray(sale.items) ? sale.items.slice(0, 100) : [];
  const combinedReceipt = sale.combinedReceipt === true;
  const componentReferences = (Array.isArray(sale.componentSaleIds) ? sale.componentSaleIds : Array.isArray(sale.componentReferences) ? sale.componentReferences : [])
    .filter((value) => cleanText(value))
    .map(formatReceiptReference);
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
      totalPesewas: savedPesewas(item, "lineTotal") ?? amountPesewas(item.total),
      receiptSource: item.receiptSource,
    })),
    tax: getTaxBreakdown(sale),
    totalAmount: amount(sale.totalAmountPesewas) / 100 || amount(sale.totalAmount),
    payment: paymentContent(sale, amount(sale.totalAmountPesewas) / 100 || amount(sale.totalAmount)),
    combinedReceipt,
    componentReferences,
    sections: combinedReceipt ? sectionContent(items.map((item = {}) => ({ ...item, totalPesewas: savedPesewas(item, "lineTotal") ?? amountPesewas(item.total) }))) : [],
    combinedTax: combinedReceipt ? combinedTaxContent(Array.isArray(sale.componentSales) ? sale.componentSales : []) : null,
    receiptContentVersion: 2,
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
    center("SALES RECEIPT", lineWidth),
    "-".repeat(lineWidth),
    ...(receipt.combinedReceipt
      ? ["Sale references:", ...(receipt.componentReferences.length ? receipt.componentReferences.flatMap((reference) => wrapText(reference, lineWidth)) : ["Not recorded"])]
      : ["Receipt:", ...wrapText(receipt.receiptId, lineWidth)]),
    leftRight("Date:", receipt.date, lineWidth),
    leftRight("Cashier:", receipt.cashier, lineWidth),
    "-".repeat(lineWidth),
  ];

  const addItem = (item) => {
    lines.push(...wrapText(item.name, lineWidth));
    lines.push(leftRight(`${item.quantity}${item.unit ? ` ${item.unit}` : ""} x ${item.unitPrice.toFixed(2)}`, formatCurrency(item.total), lineWidth));
  };
  if (receipt.combinedReceipt) {
    for (const section of receipt.sections) {
      lines.push(section.title);
      for (const item of section.items) addItem({
        name: cleanText(item.name, "Item"), quantity: formatQuantity(item.quantity), unit: cleanText(item.unitLabel ?? item.unit),
        unitPrice: amount(item.unitPrice), total: amount(item.total),
      });
      if (section.subtotalPesewas === null) lines.push(leftRight(`${section.title} subtotal`, "Not recorded", lineWidth));
      else lines.push(leftRight(`${section.title} subtotal`, formatCurrency(section.subtotalPesewas / 100), lineWidth));
      lines.push("-".repeat(lineWidth));
    }
  } else {
    for (const item of receipt.items) addItem(item);
    lines.push("-".repeat(lineWidth));
  }

  if (!receipt.combinedReceipt && receipt.tax.enabled) {
    lines.push(leftRight(receipt.tax.pricingBasis === "inclusive" ? "Net (tax included)" : "Subtotal", formatCurrency(receipt.tax.subtotal), lineWidth));
    lines.push(leftRight(`NHIL ${formatTaxRate(receipt.tax.nhilRate)}`, formatCurrency(receipt.tax.nhilAmount), lineWidth));
    lines.push(leftRight(`GETFund ${formatTaxRate(receipt.tax.getfundRate)}`, formatCurrency(receipt.tax.getfundAmount), lineWidth));
    lines.push(leftRight(`VAT ${formatTaxRate(receipt.tax.vatRate)}`, formatCurrency(receipt.tax.vatAmount), lineWidth));
    lines.push(leftRight("Total Tax", formatCurrency(receipt.tax.taxAmount), lineWidth));
    if (receipt.tax.pricingBasis === "inclusive") lines.push(center("TAXES INCLUDED IN TOTAL", lineWidth));
  }
  if (receipt.combinedReceipt && receipt.combinedTax?.present) {
    const tax = receipt.combinedTax;
    if (tax.enabled) {
      for (const field of ["nhil", "getfund", "vat"]) {
        const label = taxRateLabel(field === "nhil" ? "NHIL" : field === "getfund" ? "GETFund" : "VAT", {
          rates: { NHIL: tax.rates.nhil, GETFund: tax.rates.getfund, VAT: tax.rates.vat },
          missingRates: { NHIL: tax.missingRates.nhil, GETFund: tax.missingRates.getfund, VAT: tax.missingRates.vat },
        });
        const saved = tax.amounts[field];
        lines.push(leftRight(label, saved === null ? "Not recorded" : formatCurrency(saved / 100), lineWidth));
      }
      lines.push(leftRight("Total Tax", tax.amounts.tax === null ? "Not recorded" : formatCurrency(tax.amounts.tax / 100), lineWidth));
      if (tax.hasInclusiveSale) lines.push(center(tax.allInclusive ? "Tax included in total" : "Tax included in total for applicable sales", lineWidth));
    }
  }

  lines.push(
    "=".repeat(lineWidth),
    leftRight(receipt.combinedReceipt ? "FINAL PAYABLE TOTAL" : "TOTAL", formatCurrency(receipt.totalAmount), lineWidth)
  );
  if (receipt.payment?.recorded) {
    lines.push("Payments");
    if (receipt.payment.legacy) {
      lines.push(leftRight("Recorded method", receipt.payment.method, lineWidth));
    } else {
      if (receipt.payment.cashApplied > 0) lines.push(leftRight("Cash", formatCurrency(receipt.payment.cashApplied), lineWidth));
      if (receipt.payment.momoApplied > 0) lines.push(leftRight("MoMo", formatCurrency(receipt.payment.momoApplied), lineWidth));
    }
    lines.push(leftRight("Total Paid", formatCurrency(receipt.payment.totalPaid), lineWidth));
    if (!receipt.payment.legacy && receipt.payment.cashReceived > 0) {
      lines.push(leftRight("Cash Received", formatCurrency(receipt.payment.cashReceived), lineWidth));
      lines.push(leftRight("Used towards this order", formatCurrency(receipt.payment.cashApplied), lineWidth));
      lines.push(leftRight("Change", formatCurrency(receipt.payment.changeGiven), lineWidth));
    }
  }
  lines.push(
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
