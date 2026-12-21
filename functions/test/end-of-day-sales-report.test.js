"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createEndOfDaySalesReportService } = require("../services/endOfDaySalesReportService");

class FakeHttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
class Snap { constructor(id, data) { this.id = id; this._data = data; this.exists = data !== undefined; } data() { return structuredClone(this._data); } }
function db(seed) {
  const documents = new Map(Object.entries(seed));
  return { collection(name) { return { doc(id) { return { get: async () => new Snap(id, documents.get(`${name}/${id}`)) }; }, get: async () => ({ docs: [...documents.entries()].filter(([path]) => path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes("/")).map(([path, value]) => new Snap(path.slice(name.length + 1), value)) }) }; } };
}
const payment = (method, total, cash = 0, momo = 0, tendered = cash) => ({ schemaVersion: 1, method, totalPaidPesewas: total, cashAppliedPesewas: cash, momoAppliedPesewas: momo, cashReceivedPesewas: tendered, changeGivenPesewas: tendered - cash });
const sale = (createdAt, createdBy, total, savedPayment) => ({ createdAt, createdBy, totalAmountPesewas: total, payment: savedPayment });
function report(seed, date = "2026-12-21") { return createEndOfDaySalesReportService({ db: db(seed), HttpsError: FakeHttpsError, now: () => new Date("2026-12-21T12:00:00.000Z") }).getEndOfDaySalesReport({ auth: { uid: "manager" }, data: { businessDate: date } }); }

test("Ghana-day report uses saved split payment once, assigns cashiers, and keeps legacy records unclassified", async () => {
  const result = await report({
    "users/manager": { role: "manager", active: true },
    "sales/split": sale("2026-12-21T00:05:00.000Z", { uid: "cashier-a", fullName: "Ama" }, 8500, payment("cash_mobile_money", 8500, 3500, 5000, 4000)),
    "sales/card": sale("2026-12-21T23:59:59.000Z", { uid: "cashier-b", fullName: "Kojo" }, 2000, payment("card", 2000)),
    "sales/legacy": { createdAt: "2026-12-21T13:00:00.000Z", totalAmountPesewas: 700, cashier: "Old till", paymentMethod: "cash" },
    "sales/next-day": sale("2026-12-22T00:00:00.000Z", { uid: "cashier-a", fullName: "Ama" }, 999, payment("cash", 999, 999, 0, 999))
  });
  assert.deepEqual(result.totals, { salesTotalPesewas: 11200, cashPesewas: 3500, momoPesewas: 5000, cardPesewas: 2000, unclassifiedPesewas: 700, other: {} });
  assert.equal(result.cashiers.find((row) => row.name === "Ama").cashPesewas, 3500);
  assert.equal(result.cashiers.find((row) => row.name === "Kojo").cardPesewas, 2000);
  assert.equal(result.ambiguousRecords.length, 1);
});

test("completed coordinated basket is counted once while a partial basket is excluded", async () => {
  const result = await report({
    "users/manager": { role: "manager", active: true },
    "sales/a": sale("2026-12-21T10:00:00.000Z", { uid: "cashier-a", fullName: "Ama" }, 4000, payment("cash", 4000, 4000)),
    "sales/b": sale("2026-12-21T10:00:01.000Z", { uid: "cashier-a", fullName: "Ama" }, 4500, payment("mobile_money", 4500, 0, 4500)),
    "sales/partial": sale("2026-12-21T11:00:00.000Z", { uid: "cashier-b", fullName: "Kojo" }, 3000, payment("cash", 3000, 3000)),
    "purchaseAttempts/one": { status: "completed", paymentMethod: "cash_mobile_money", payment: payment("cash_mobile_money", 8500, 3500, 5000, 4000), groups: [{ status: "completed", saleId: "a" }, { status: "completed", saleId: "b" }] },
    "purchaseAttempts/two": { status: "partial", groups: [{ status: "completed", saleId: "partial" }, { status: "pending" }] }
  });
  assert.equal(result.totals.salesTotalPesewas, 8500);
  assert.equal(result.totals.cashPesewas, 3500);
  assert.equal(result.totals.momoPesewas, 5000);
  assert.equal(result.completedBaskets, 1);
  assert.equal(result.partialBaskets.length, 1);
});

test("report permission matches Reports: manager allowed, sales denied", async () => {
  const service = createEndOfDaySalesReportService({ db: db({ "users/sales": { role: "sales", active: true } }), HttpsError: FakeHttpsError });
  await assert.rejects(() => service.getEndOfDaySalesReport({ auth: { uid: "sales" }, data: { businessDate: "2026-12-21" } }), (error) => error.code === "permission-denied");
});
