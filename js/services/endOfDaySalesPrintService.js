import { PREPARED_RECEIPT_VERSION, printReceiptThroughBridge } from "./printerBridgeService.js";

const clean = (value) => String(value ?? "").replace(/[\r\n\t]/g, " ").replace(/[^\x20-\x7e]/g, "?").trim();
const money = (pesewas) => `GHS ${(Number(pesewas || 0) / 100).toFixed(2)}`;
const wrap = (value, width = 32) => {
  const text = clean(value);
  if (!text) return [""];
  const lines = [];
  for (let rest = text; rest.length > width; rest = rest.slice(width)) lines.push(rest.slice(0, width));
  lines.push(text.slice(lines.length * width) || text);
  return lines;
};
const leftRight = (left, right, width = 32) => {
  const a = clean(left); const b = clean(right);
  if (a.length + b.length + 1 <= width) return `${a}${" ".repeat(width - a.length - b.length)}${b}`;
  return [...wrap(a, width), ...wrap(b, width)].join("\n");
};

export function buildTillSummaryText(report, { shopName = "Jyaano" } = {}) {
  const totals = report?.totals || {};
  const lines = [...wrap(shopName), ...wrap("END OF DAY SALES"), `Ghana date: ${clean(report?.businessDate)}`, "--------------------------------", leftRight("Cash", money(totals.cashPesewas)), leftRight("MoMo", money(totals.momoPesewas)), leftRight("Card", money(totals.cardPesewas))];
  Object.entries(totals.other || {}).sort(([a], [b]) => a.localeCompare(b)).forEach(([method, amount]) => lines.push(leftRight(method, money(amount))));
  if (totals.unclassifiedPesewas) lines.push(leftRight("Unclassified", money(totals.unclassifiedPesewas)));
  lines.push("================================", leftRight("TOTAL SALES", money(totals.salesTotalPesewas)), "", "Opening float: ________________", "Other cash in/out: ___________", "Expected drawer cash: ________", "Actual cash counted: _________", "Shortage / overage: __________", "", "Cash Count Owner: ____________", "Signature: ___________________", "", "", "");
  return lines.join("\n");
}

export async function printTillSummary(report, options = {}) {
  const text = buildTillSummaryText(report, options);
  return printReceiptThroughBridge({ version: PREPARED_RECEIPT_VERSION, receiptId: `eod-${report.businessDate}`, text });
}
