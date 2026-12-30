"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

async function client(fixture, initial) {
  const values = new Map([["jyaano_coordinated_basket_attempt", JSON.stringify(initial)]]);
  const context = vm.createContext({
    localStorage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) },
    crypto: { randomUUID: () => "synthetic-id-000000000000" },
    __jyaanoBrowserTestCoordinator: fixture
  });
  const source = readFileSync(path.join(__dirname, "../../js/services/basketCoordinatorService.js"), "utf8");
  const module = new vm.SourceTextModule(source, { context, initializeImportMeta: (meta) => { meta.env = { MODE: "emulator" }; } });
  await module.link(async (specifier) => {
    const exports = specifier === "firebase/functions" ? { httpsCallable: () => { throw new Error("Unexpected hosted callable"); } }
      : specifier === "../firebase.js" ? { functions: {} }
      : specifier === "../utils/errorUtils.js" ? { createAppError: (message, data) => Object.assign(new Error(message), data), ERROR_FLAGS: { SOURCE_VALIDATION: "validation", SOURCE_FUNCTIONS: "functions" } }
      : { buildCombinedReceipt: (value) => value };
    return new vm.SyntheticModule(Object.keys(exports), function () { Object.entries(exports).forEach(([key, value]) => this.setExport(key, value)); }, { context });
  });
  await module.evaluate();
  return { api: module.namespace, saved: () => JSON.parse(values.get("jyaano_coordinated_basket_attempt")) };
}
function attempt(extra = {}) {
  return { capability: "coordinated-basket-receipt/v1", protocolVersion: 1, id: "synthetic-checkout-0001", version: 1, status: "partial", paymentMethod: "cash",
    items: [{ productId: "original", quantity: 1, unit: "base", originalIndex: 0 }], groups: [{ type: "legacy", status: "completed" }], ...extra };
}

test("recovery fetches the exact attempt and latest version, never browser cart or tender", async () => {
  const calls = [];
  const current = attempt({ version: 2, payment: { totalPaidPesewas: 900 } });
  const renewed = attempt({ version: 3 });
  const c = await client({
    discover: async (payload) => { calls.push(JSON.parse(JSON.stringify(payload))); return [attempt({ id: "another-attempt-0001" }), current]; },
    quote: async (payload) => { calls.push(JSON.parse(JSON.stringify(payload))); return renewed; }
  }, { ...attempt(), cart: [{ productId: "tampered", quantity: 99 }], payment: { totalPaidPesewas: 1 } });
  const response = await c.api.refreshSavedCoordinatedBasket();
  assert.equal(response.version, 3);
  assert.deepEqual(calls, [{ protocolVersion: 1, attemptId: current.id }, { protocolVersion: 1, attemptId: current.id, version: 2, refreshSaved: true }]);
  assert.equal(c.saved().payment, null); assert.deepEqual(c.saved().cart, renewed.items);
});

test("a completed or cancelled server result does not request a new quote", async () => {
  for (const status of ["completed", "cancelled"]) {
    const c = await client({ discover: async () => [attempt({ status })], quote: () => { throw new Error("Terminal checkout must never be requoted"); } }, attempt());
    const result = await c.api.refreshSavedCoordinatedBasket();
    assert.equal(result.status, status); assert.equal(c.saved().status, status);
  }
});

test("malformed recovery responses cannot replace the local recovery reference", async () => {
  const c = await client({ discover: async () => [attempt({ capability: "wrong" })] }, attempt());
  await assert.rejects(c.api.refreshSavedCoordinatedBasket(), /incomplete/);
  assert.equal(c.saved().version, 1); assert.equal(c.saved().id, "synthetic-checkout-0001");
});

test("a lost refresh response preserves the last authoritative attempt for retry", async () => {
  const c = await client({ discover: async () => [attempt({ version: 2 })], quote: async () => { const error = new Error("lost response"); error.code = "unavailable"; throw error; } }, attempt());
  await assert.rejects(c.api.refreshSavedCoordinatedBasket(), /saved basket is locked/);
  assert.equal(c.saved().version, 2); assert.equal(c.saved().payment, null);
});
