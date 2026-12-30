"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createBasketCoordinatorService } = require("../services/basketCoordinatorService");
const { createCoordinatedLegacySaleService } = require("../services/coordinatedLegacySaleService");
const { createOpeningStockService } = require("../services/openingStockService");
const { COORDINATED_COMPONENT } = require("../services/coordinatedComponentFence");

class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
const copy = (value) => value === undefined ? undefined : structuredClone(value);
class Ref {
  constructor(db, path) { this.db = db; this.path = path; this.id = path.split("/").pop(); }
  get() { return Promise.resolve(this.db.snapshot(this)); }
  set(value, options) { this.db.write(this, value, options?.merge); return Promise.resolve(); }
  update(value) { this.db.write(this, value, true); return Promise.resolve(); }
  collection(name) { return new Query(this.db, `${this.path}/${name}`); }
}
class Query {
  constructor(db, path, filters = [], maximum = Infinity) { Object.assign(this, { db, path, filters, maximum }); this.isQuery = true; }
  doc(id) { return new Ref(this.db, `${this.path}/${id}`); }
  where(field, operator, value) { return new Query(this.db, this.path, [...this.filters, [field, operator, value]], this.maximum); }
  limit(maximum) { return new Query(this.db, this.path, this.filters, maximum); }
  get() { return Promise.resolve(this.db.query(this)); }
}
class Database {
  constructor(seed) { this.documents = new Map(Object.entries(copy(seed))); this.versions = new Map(); this.sequence = 0; }
  collection(name) { return new Query(this, name); }
  snapshot(ref) { const value = copy(this.documents.get(ref.path)); return { ref, id: ref.id, exists: value !== undefined, data: () => copy(value) }; }
  query(query) {
    const prefix = `${query.path}/`;
    const docs = [...this.documents].filter(([path, value]) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/") && query.filters.every(([field, op, match]) => op === "in" ? match.includes(value[field]) : value[field] === match))
      .slice(0, query.maximum).map(([path]) => this.snapshot(new Ref(this, path)));
    return { docs, empty: !docs.length, size: docs.length };
  }
  write(ref, value, merge) { this.documents.set(ref.path, merge ? { ...this.documents.get(ref.path), ...copy(value) } : copy(value)); this.versions.set(ref.path, ++this.sequence); }
  async runTransaction(callback) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const reads = new Map(); const queries = []; const writes = []; let startedWriting = false;
      const transaction = {
        get: async (target) => {
          assert.equal(startedWriting, false, "Firestore reads must precede writes");
          if (target.isQuery) { queries.push(this.sequence); return this.query(target); }
          reads.set(target.path, this.versions.get(target.path) || 0); return this.snapshot(target);
        },
        set: (ref, value, options) => { startedWriting = true; writes.push([ref, value, options?.merge]); },
        update: (ref, value) => { startedWriting = true; assert(this.documents.has(ref.path)); writes.push([ref, value, true]); }
      };
      const result = await callback(transaction);
      if (this.beforeCommit) await this.beforeCommit(writes);
      if ([...reads].some(([path, version]) => (this.versions.get(path) || 0) !== version) || queries.some((sequence) => sequence !== this.sequence)) continue;
      writes.forEach((args) => this.write(...args)); return result;
    }
    throw new HttpsError("aborted", "Synthetic transaction retry limit");
  }
}
const FieldValue = { serverTimestamp: () => "<server-timestamp>" };
const req = (data, uid = "cashier") => ({ auth: { uid }, data });
const reject = (operation, code = "failed-precondition") => assert.rejects(operation, (error) => error.code === code);
const line = (productId, extra = {}) => ({ productId, quantity: 1, unit: "base", ...extra });
function setup() {
  const db = new Database({
    "users/cashier": { role: "sales", active: true, fullName: "Cashier" },
    "users/other": { role: "sales", active: true },
    "settings/secureSales": { enabled: false },
    "settings/tax": { enabled: false, taxMode: "exempt" },
    "products/verified": { name: "Verified", active: true, quantity: 60, baseUnit: "Bottle", bulkUnit: "Carton", unitsPerBulk: 12, sellingPrice: 4, bulkSellingPrice: 48 },
    "stockReceipts/receipt": { productId: "verified", batchId: "verified-batch", quantityReceived: 60, expiryDate: "2099-01-01" },
    "products/opening": { name: "Opening", active: true, quantity: 0 },
    "openingStockProducts/opening": { productId: "opening", status: "unverified", revision: 1, baseUnit: "Bottle", bulkUnit: "Carton", unitsPerBulk: 12, basePricePesewas: 500, bulkPricePesewas: 6000 },
    "products/provisional": { name: "Provisional", active: true, quantity: 0 },
    "provisionalOpeningStockProducts/provisional": { productId: "provisional", status: "needs_review", revision: 0 }
  });
  const dependencies = { db, FieldValue, HttpsError };
  const legacy = createCoordinatedLegacySaleService(dependencies);
  const opening = createOpeningStockService(dependencies);
  const service = createBasketCoordinatorService({ ...dependencies, legacyService: legacy, openingStockService: opening });
  const payload = { protocolVersion: 1, attemptId: "synthetic-checkout-0001", version: 1, paymentMethod: "cash", items: [line("verified"), line("opening")] };
  const action = (version = 1) => ({ protocolVersion: 1, attemptId: payload.attemptId, version });
  const quote = (data = payload) => service.quoteCoordinatedBasket(req(data));
  const confirm = (version = 1, payment = { cashReceivedPesewas: 2000, momoAmountPesewas: 0 }, method = payload.paymentMethod) => service.confirmCoordinatedBasket(req({ ...action(version), paymentMethod: method, payment }));
  const submit = (version = 1) => service.submitCoordinatedBasket(req(action(version)));
  const refresh = (version = 1) => quote({ ...action(version), refreshSaved: true });
  const stored = () => copy(db.documents.get(`purchaseAttempts/cashier_${payload.attemptId}`));
  const sales = () => [...db.documents].filter(([path]) => path.startsWith("sales/")).map(([, value]) => copy(value));
  const changeOpening = () => db.collection("openingStockProducts").doc("opening").update({ revision: 2, basePricePesewas: 600 });
  return { db, legacy, opening, service, payload, action, quote, confirm, submit, refresh, stored, sales, changeOpening };
}

test("Cash, MoMo and split payment complete once using actual component services", async () => {
  for (const [method, payment] of [["cash", { cashReceivedPesewas: 1000, momoAmountPesewas: 0 }], ["mobile_money", { cashReceivedPesewas: 0, momoAmountPesewas: 900 }], ["cash_mobile_money", { cashReceivedPesewas: 500, momoAmountPesewas: 500 }]]) {
    const s = setup(); s.payload.paymentMethod = method;
    await s.quote(); await s.confirm(1, payment, method);
    const result = await s.submit(); const retry = await s.submit();
    assert.equal(result.status, "completed"); assert.deepEqual(result, retry);
    assert.equal(result.payment.totalPaidPesewas, 900);
    assert.equal(result.payment.cashAppliedPesewas + result.payment.momoAppliedPesewas, 900);
    assert.equal(s.db.documents.get("products/verified").quantity, 59);
    assert.equal(s.sales().length, 2); assert(s.sales().every((sale) => !sale.payment), "basket payment is never duplicated on components");
  }
});

test("changed total requires fresh confirmation and preserves the first committed sale", async () => {
  const s = setup(); await s.quote(); await s.changeOpening(); await s.confirm();
  await reject(s.submit());
  const before = s.sales()[0]; assert.equal(s.sales().length, 1);
  const renewed = await s.refresh();
  assert.equal(renewed.version, 2); assert.equal(renewed.payment, undefined); assert.equal(renewed.totalAmountPesewas, 1000);
  assert.equal(renewed.previousPayment.totalPaidPesewas, 900);
  await reject(s.submit(1)); await reject(s.submit(2));
  await s.confirm(2, { cashReceivedPesewas: 2000, momoAmountPesewas: 0 });
  const complete = await s.submit(2);
  assert.equal(complete.status, "completed"); assert.equal(complete.payment.totalPaidPesewas, 1000); assert.equal(complete.payment.changeGivenPesewas, 1000);
  assert.deepEqual(s.sales().find((sale) => sale.id === before.id), before);
  assert.equal(s.db.documents.get("products/verified").quantity, 59);
  assert.equal(s.stored().history[1].priorPayment.totalPaidPesewas, 900);
});

test("MoMo renewal rejects the old amount; split renewal keeps integer payment arithmetic", async () => {
  for (const method of ["mobile_money", "cash_mobile_money"]) {
    const s = setup(); s.payload.paymentMethod = method; await s.quote(); await s.changeOpening();
    const old = method === "mobile_money" ? { cashReceivedPesewas: 0, momoAmountPesewas: 900 } : { cashReceivedPesewas: 400, momoAmountPesewas: 500 };
    await s.confirm(1, old, method); await reject(s.submit()); await s.refresh();
    await reject(s.confirm(2, old, method));
    const next = method === "mobile_money" ? { cashReceivedPesewas: 0, momoAmountPesewas: 1000 } : { cashReceivedPesewas: 600, momoAmountPesewas: 500 };
    await s.confirm(2, next, method); const done = await s.submit(2);
    assert.equal(done.payment.totalPaidPesewas, 1000);
    if (method === "cash_mobile_money") { assert.equal(done.payment.cashAppliedPesewas, 500); assert.equal(done.payment.changeGivenPesewas, 100); }
  }
});

test("server refreshes only unfinished provisional revision metadata after two commits", async () => {
  const s = setup();
  s.payload.items.push(line("provisional", { expectedRevision: 0, details: { baseUnit: "Each", saleUnit: "base", unitPricePesewas: 725 } }));
  await s.quote(); await s.db.collection("provisionalOpeningStockProducts").doc("provisional").update({ revision: 1 });
  await s.confirm(); await reject(s.submit(), "aborted"); assert.equal(s.sales().length, 2);
  const before = s.sales(); const renewed = await s.refresh();
  assert.equal(renewed.version, 2); assert.equal(renewed.items[2].expectedRevision, 1);
  await s.confirm(2); const done = await s.submit(2);
  assert.equal(done.status, "completed"); assert.equal(s.sales().length, 3);
  for (const sale of before) assert.deepEqual(s.sales().find((entry) => entry.id === sale.id), sale);
});

test("partial recovery rejects quantity, order, entered-price, payment-method and bogus revision changes", async () => {
  const s = setup(); await s.quote(); await s.changeOpening(); await s.confirm(); await reject(s.submit());
  const changes = [ { ...s.payload, paymentMethod: "card" }, { ...s.payload, items: [...s.payload.items].reverse() },
    { ...s.payload, items: [line("verified", { quantity: 2 }), line("opening")] },
    { ...s.payload, items: [line("verified", { expectedRevision: 99 }), line("opening")] },
    { ...s.payload, items: [line("verified"), line("opening", { details: { unitPricePesewas: 1 } })] } ];
  const before = s.stored();
  for (const data of changes) await reject(s.quote(data));
  assert.deepEqual(s.stored(), before);
});

test("lost response and overlapping submissions resolve immutable sales without duplicate stock", async () => {
  const s = setup(); await s.quote(); await s.confirm();
  const results = await Promise.all([s.submit(), s.submit()]);
  assert(results.every((entry) => ["partial", "completed"].includes(entry.status)));
  const recovered = await s.service.getCoordinatedBasketAttempts(req({ protocolVersion: 1, attemptId: s.payload.attemptId }));
  assert.equal(recovered.attempts[0].status, "completed");
  assert.equal(s.sales().length, 2); assert.equal(s.db.documents.get("products/verified").quantity, 59);
});

test("renewal racing another submit cannot overwrite a committed component or version", async () => {
  const s = setup(); await s.quote(); await s.changeOpening(); await s.confirm(); await reject(s.submit());
  const outcomes = await Promise.allSettled([s.refresh(), s.submit()]);
  for (const outcome of outcomes) if (outcome.status === "rejected") assert.equal(outcome.reason.code, "failed-precondition");
  const current = s.stored();
  assert.equal(s.sales().length, 1); assert.equal(s.db.documents.get("products/verified").quantity, 59);
  if (current.version === 2) { assert.equal(current.payment, null); await reject(s.submit(1)); }
  else { assert.equal(current.version, 1); assert.equal((await s.refresh()).version, 2); }
});

test("late obsolete component cannot commit even when its old group was marked submitting", async () => {
  const s = setup(); await s.quote(); await s.changeOpening(); await s.confirm(); await reject(s.submit());
  const old = s.stored(); const group = old.groups.find((entry) => entry.type === "opening");
  await s.refresh();
  const attemptPath = `purchaseAttempts/cashier_${old.id}`;
  // Model a delayed pre-renewal invocation reaching the final transaction.
  const context = { attemptId: old.id, version: old.version };
  const quote = await s.opening.quoteSale(req({ items: group.items.map(({ productId, quantity, unit }) => ({ productId, quantity, unit })), paymentMethod: "cash" }));
  const nested = { ...req({ items: group.items.map(({ productId, quantity, unit }) => ({ productId, quantity, unit })), paymentMethod: "cash", idempotencyKey: group.stableSaleKey, expectedQuoteFingerprint: quote.quoteFingerprint }), [COORDINATED_COMPONENT]: context };
  const before = copy(s.db.documents.get(attemptPath)); await reject(s.opening.submitSale(nested));
  assert.deepEqual(s.db.documents.get(attemptPath), before); assert.equal(s.sales().length, 1);
});

test("reserved coordinator keys reject direct component calls without internal context", async () => {
  const s = setup();
  const quote = await s.legacy.quoteLegacySale(req({ items: [line("verified")], paymentMethod: "cash" }));
  await reject(s.legacy.submitLegacySale(req({ items: [line("verified")], paymentMethod: "cash", idempotencyKey: "basket-direct-bypass-0001", expectedQuoteFingerprint: quote.quoteFingerprint })));
  const openingQuote = await s.opening.quoteSale(req({ items: [line("opening")], paymentMethod: "cash" }));
  await reject(s.opening.submitSale(req({ items: [line("opening")], paymentMethod: "cash", idempotencyKey: "basket-direct-bypass-0002", expectedQuoteFingerprint: openingQuote.quoteFingerprint })));
  const provisional = { items: [{ productId: "provisional", quantity: 1, expectedRevision: 0, details: { baseUnit: "Each", saleUnit: "base", unitPricePesewas: 725 } }], paymentMethod: "cash" };
  const provisionalQuote = await s.opening.quoteProvisionalSale(req(provisional));
  await reject(s.opening.submitProvisionalSale(req({ ...provisional, idempotencyKey: "basket-direct-bypass-0003", expectedQuoteFingerprint: provisionalQuote.quoteFingerprint })));
  assert.equal(s.sales().length, 0);
});

test("cancelled IDs cannot be resurrected and owner isolation is enforced", async () => {
  const s = setup(); await s.quote(); await s.service.cancelCoordinatedBasket(req(s.action()));
  await reject(s.submit());
  const other = await s.service.getCoordinatedBasketAttempts(req({ protocolVersion: 1 }, "other")); assert.equal(other.attempts.length, 0);
  await reject(s.service.getCoordinatedBasketAttempts(req({ protocolVersion: 1, attemptId: s.payload.attemptId }, "other")), "not-found");
  s.db.documents.delete(`purchaseAttempts/cashier_${s.payload.attemptId}`);
  await reject(s.quote()); assert.equal(s.sales().length, 0);
});

test("submit/cancel has exactly one transactional winner", async () => {
  const s = setup(); await s.quote(); await s.confirm();
  const results = await Promise.allSettled([s.service.cancelCoordinatedBasket(req(s.action())), s.submit()]);
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
  const cancelled = s.stored().status === "cancelled";
  assert.equal(s.sales().length, cancelled ? 0 : 2); assert.equal(s.db.documents.get("products/verified").quantity, cancelled ? 60 : 59);
});

test("stale saved payment is blocked before any component starts", async () => {
  const s = setup(); await s.quote(); await s.confirm();
  const path = `purchaseAttempts/cashier_${s.payload.attemptId}`;
  await s.db.collection("purchaseAttempts").doc(`cashier_${s.payload.attemptId}`).update({ payment: { ...s.stored().payment, totalPaidPesewas: 1 } });
  await reject(s.submit()); assert.equal(s.sales().length, 0); assert.equal(s.db.documents.get("products/verified").quantity, 60);
  assert.equal(s.db.documents.get(path).payment.totalPaidPesewas, 1, "a corrupt historical payment is never silently rewritten");
});


test("unknown component outcomes retain the same version and stable identity until resolved", async () => {
  const s = setup(); await s.quote(); await s.confirm();
  const original = s.opening.submitSale;
  s.opening.submitSale = async () => { throw new HttpsError("unavailable", "Synthetic lost connection before result"); };
  await reject(s.submit(), "unavailable");
  const pending = s.stored(); assert.equal(pending.status, "uncertain");
  const refreshed = await s.refresh(); assert.equal(refreshed.version, 1);
  assert.equal(s.stored().groups[1].stableSaleKey, pending.groups[1].stableSaleKey);
  await reject(s.service.cancelCoordinatedBasket(req(s.action())));
  s.opening.submitSale = original;
  const done = await s.submit(); assert.equal(done.status, "completed"); assert.equal(s.sales().length, 2);
  assert.equal(s.db.documents.get("products/verified").quantity, 59);
});

test("lost component success response is recovered from the durable deterministic sale", async () => {
  const s = setup(); await s.quote(); await s.confirm();
  const original = s.opening.submitSale;
  s.opening.submitSale = async (request) => { await original(request); throw new HttpsError("deadline-exceeded", "Synthetic ignored success response"); };
  const done = await s.submit(); assert.equal(done.status, "completed");
  assert.equal(s.sales().length, 2); assert.equal(s.db.documents.get("products/verified").quantity, 59);
});

test("ID-only recovery returns the requested attempt and current version without scanning other cashiers", async () => {
  const s = setup(); await s.quote(); await s.changeOpening(); await s.confirm(); await reject(s.submit()); await s.refresh();
  const found = await s.service.getCoordinatedBasketAttempts(req({ protocolVersion: 1, attemptId: s.payload.attemptId }));
  assert.equal(found.attempts.length, 1); assert.equal(found.attempts[0].version, 2);
  assert.equal(found.attempts[0].payment, undefined);
  await reject(s.service.quoteCoordinatedBasket(req({ ...s.action(2), refreshSaved: true, items: s.payload.items })), "invalid-argument");
});

test("Card remains supported and invalid confirmation leaves every component uncommitted", async () => {
  const s = setup(); await s.quote();
  for (const payment of [{ cashReceivedPesewas: 899, momoAmountPesewas: 0 }, { cashReceivedPesewas: -1, momoAmountPesewas: 0 }, { cashReceivedPesewas: 900.5, momoAmountPesewas: 0 }, { cashReceivedPesewas: "900", momoAmountPesewas: 0 }]) {
    await assert.rejects(s.confirm(1, payment)); assert.equal(s.sales().length, 0);
  }
  const card = setup(); card.payload.paymentMethod = "card"; await card.quote();
  await card.confirm(1, { cashReceivedPesewas: 0, momoAmountPesewas: 0 }, "card");
  const done = await card.submit(); assert.equal(done.payment.method, "card"); assert.equal(done.payment.totalPaidPesewas, 900);
});

test("an excessively long component identity is rejected before creating a recovery record", async () => {
  const s = setup(); s.payload.attemptId = "a".repeat(128);
  await reject(s.quote(), "invalid-argument");
  assert.equal([...s.db.documents.keys()].filter((key) => key.startsWith("purchaseAttempts/")).length, 0);
});


test("a renewal committed during a component transaction forces its fence to recheck", async () => {
  const s = setup(); await s.quote(); await s.confirm();
  s.db.beforeCommit = async (writes) => {
    if (!writes.some(([ref]) => ref.path.startsWith("sales/OSL-"))) return;
    s.db.beforeCommit = null;
    await s.changeOpening();
    // Model a second same-key invocation reporting a known stale-quote
    // rejection while the first invocation is about to commit its snapshot.
    const saved = s.stored(); saved.groups.find((group) => group.type === "opening").status = "pending";
    saved.status = "partial";
    await s.db.collection("purchaseAttempts").doc(`cashier_${s.payload.attemptId}`).update(saved);
    assert.equal((await s.refresh()).version, 2);
  };
  await reject(s.submit());
  assert.equal(s.stored().version, 2); assert.equal(s.sales().length, 1);
  assert.equal(s.db.documents.get("products/verified").quantity, 59);
  await s.confirm(2); assert.equal((await s.submit(2)).status, "completed");
  assert.equal(s.sales().length, 2);
});
