"use strict";

// This projection is deliberately read-only.  Coordinated basket records are
// server-owned, so a browser-only report cannot safely decide which component
// sales comprise one customer payment.
const BUSINESS_TIME_ZONE = "Africa/Accra";
const REPORT_ROLES = new Set(["admin", "manager"]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function businessDate(value) {
  const date = value?.toDate ? value.toDate() : new Date(value);
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date).reduce((all, part) => ({ ...all, [part.type]: part.value }), {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function validBusinessDate(value) {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function whole(value) { return Number.isSafeInteger(value) && value >= 0 ? value : null; }
function savedTotal(sale) {
  const exact = whole(sale?.totalAmountPesewas);
  if (exact !== null) return exact;
  const legacy = Number(sale?.totalAmount);
  return Number.isFinite(legacy) && legacy >= 0 ? Math.round(legacy * 100) : null;
}
function cashier(sale) {
  const person = sale?.createdBy || {};
  const id = String(person.uid || sale?.cashierId || "").trim();
  const name = String(person.fullName || person.displayName || person.username || sale?.cashier || sale?.user || "").trim();
  return id || name ? { key: id || `name:${name}`, id: id || null, name: name || "Unknown cashier" } : { key: "unknown", id: null, name: "Unknown cashier" };
}

function paymentBreakdown(sale, total) {
  const payment = sale?.payment;
  if (!payment || typeof payment !== "object" || Array.isArray(payment)) return { unclassifiedPesewas: total, reason: "No reliable saved payment breakdown" };
  const paid = whole(payment.totalPaidPesewas);
  const cash = whole(payment.cashAppliedPesewas);
  const momo = whole(payment.momoAppliedPesewas);
  if (paid !== total || cash === null || momo === null || cash + momo > total) return { unclassifiedPesewas: total, reason: "Saved payment breakdown does not match the sale total" };
  const method = String(payment.method || sale.paymentMethod || "").trim().toLowerCase();
  if (method === "cash" || method === "mobile_money" || method === "cash_mobile_money") {
    if (cash + momo !== total) return { unclassifiedPesewas: total, reason: "Cash and MoMo applied amounts do not match the sale total" };
    return { cashPesewas: cash, momoPesewas: momo };
  }
  if (method === "card") return cash === 0 && momo === 0 ? { cardPesewas: total } : { unclassifiedPesewas: total, reason: "Card payment contains cash or MoMo amounts" };
  if (method) return cash === 0 && momo === 0 ? { other: { [method]: total } } : { unclassifiedPesewas: total, reason: "Other payment contains cash or MoMo amounts" };
  return { unclassifiedPesewas: total, reason: "Payment method is missing" };
}

function emptyTotals() { return { salesTotalPesewas: 0, cashPesewas: 0, momoPesewas: 0, cardPesewas: 0, unclassifiedPesewas: 0, other: {} }; }
function addOther(target, source) { Object.entries(source || {}).forEach(([method, amount]) => { target[method] = (target[method] || 0) + amount; }); }
function addEntry(target, entry) {
  target.salesTotalPesewas += entry.total;
  target.cashPesewas += entry.payment.cashPesewas || 0;
  target.momoPesewas += entry.payment.momoPesewas || 0;
  target.cardPesewas += entry.payment.cardPesewas || 0;
  target.unclassifiedPesewas += entry.payment.unclassifiedPesewas || 0;
  addOther(target.other, entry.payment.other);
}

function createEndOfDaySalesReportService({ db, HttpsError, now = () => new Date() }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  async function getEndOfDaySalesReport(request) {
    const uid = request.auth?.uid;
    if (!uid) fail("unauthenticated", "Sign in before viewing reports.");
    const profile = await db.collection("users").doc(uid).get();
    if (!profile.exists || profile.data()?.active === false || profile.data()?.isActive === false || !REPORT_ROLES.has(profile.data()?.role)) fail("permission-denied", "You do not have permission to view reports.");
    const requestedDate = request.data?.businessDate;
    const date = requestedDate === undefined ? businessDate(now()) : requestedDate;
    if (!validBusinessDate(date)) fail("invalid-argument", "businessDate must be a valid YYYY-MM-DD Ghana business date.");
    const [salesSnapshot, attemptsSnapshot] = await Promise.all([db.collection("sales").get(), db.collection("purchaseAttempts").get()]);
    const sales = new Map(salesSnapshot.docs.map((doc) => [doc.id, { id: doc.id, ...(doc.data() || {}) }]));
    const linked = new Set();
    const report = { businessDate: date, timeZone: BUSINESS_TIME_ZONE, totals: emptyTotals(), cashiers: new Map(), partialBaskets: [], ambiguousRecords: [], completedBaskets: 0, completedSales: 0 };
    const add = (sale, source, { forcePayment = null, ambiguity = null } = {}) => {
      const total = savedTotal(sale);
      if (total === null) { report.ambiguousRecords.push({ kind: source, id: sale.id || "unknown", reason: "Sale total is missing or invalid" }); return; }
      const owner = cashier(sale);
      const payment = forcePayment || paymentBreakdown(sale, total);
      const entry = { total, payment };
      addEntry(report.totals, entry);
      if (!report.cashiers.has(owner.key)) report.cashiers.set(owner.key, { id: owner.id, name: owner.name, ...emptyTotals(), salesCount: 0 });
      const row = report.cashiers.get(owner.key); addEntry(row, entry); row.salesCount += 1;
      report.completedSales += 1;
      if (ambiguity || payment.reason) report.ambiguousRecords.push({ kind: source, id: sale.id || "unknown", reason: ambiguity || payment.reason });
    };
    // A component may appear in only one coordinator record.  Any component
    // linked to a partial/uncertain record stays out of normal totals, because
    // its customer payment is not a completed basket payment.
    for (const attemptDoc of attemptsSnapshot.docs) {
      const attempt = { id: attemptDoc.id, ...(attemptDoc.data() || {}) };
      const groups = Array.isArray(attempt.groups) ? attempt.groups : [];
      const componentIds = groups.map((group) => group?.saleId).filter(Boolean);
      componentIds.forEach((id) => linked.add(id));
      const componentSales = groups.map((group) => sales.get(group?.saleId) || (group?.sale ? { id: group.saleId || "unknown", ...group.sale } : null)).filter(Boolean);
      const inDay = componentSales.filter((sale) => businessDate(sale.createdAt || sale.committedAt) === date);
      if (!inDay.length) continue;
      if (attempt.status !== "completed" || groups.some((group) => group?.status !== "completed")) {
        report.partialBaskets.push({ id: attempt.id, status: attempt.status || "unknown", componentSaleIds: componentIds, amountPesewas: inDay.map(savedTotal).filter((value) => value !== null).reduce((sum, value) => sum + value, 0) });
        continue;
      }
      // A basket that crosses Ghana midnight cannot be allocated without
      // inventing a split of one saved payment, so disclose it instead.
      if (componentSales.length !== inDay.length) { report.ambiguousRecords.push({ kind: "coordinated-basket", id: attempt.id, reason: "Completed basket crosses Ghana business dates" }); continue; }
      const total = componentSales.map(savedTotal);
      if (total.some((value) => value === null)) { report.ambiguousRecords.push({ kind: "coordinated-basket", id: attempt.id, reason: "Completed basket has an invalid component total" }); continue; }
      const basket = { id: attempt.id, totalAmountPesewas: total.reduce((sum, value) => sum + value, 0), payment: attempt.payment, paymentMethod: attempt.paymentMethod, createdBy: componentSales[0]?.createdBy };
      add(basket, "coordinated-basket"); report.completedBaskets += 1;
    }
    for (const sale of sales.values()) {
      if (linked.has(sale.id) || businessDate(sale.createdAt || sale.committedAt) !== date) continue;
      if (sale.status && !["completed", "synced", "paid"].includes(String(sale.status).toLowerCase())) continue;
      add(sale, "sale");
    }
    return { businessDate: date, timeZone: BUSINESS_TIME_ZONE, totals: report.totals, cashiers: [...report.cashiers.values()].sort((a, b) => a.name.localeCompare(b.name)), partialBaskets: report.partialBaskets, ambiguousRecords: report.ambiguousRecords, completedSales: report.completedSales, completedBaskets: report.completedBaskets };
  }
  return { getEndOfDaySalesReport };
}

module.exports = { BUSINESS_TIME_ZONE, businessDate, paymentBreakdown, createEndOfDaySalesReportService };
