import assert from "node:assert/strict";
import test from "node:test";
import {
  PREPARED_RECEIPT_VERSION,
  PRINTER_BRIDGE_ERROR_CODES,
  printReceiptThroughBridge,
} from "../js/services/printerBridgeService.js";

const job = Object.freeze({
  version: PREPARED_RECEIPT_VERSION,
  receiptId: "SEC-HOSTED-RECEIPT",
  text: "Tel: 0241510968\n",
});

function jsonResponse(body) {
  return { ok: true, json: async () => body };
}

test("hosted receipt printing refuses a legacy helper before submitting a print job", async (t) => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return jsonResponse({ ok: true, printer: {} });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  await assert.rejects(
    printReceiptThroughBridge(job),
    { code: PRINTER_BRIDGE_ERROR_CODES.HELPER_UPDATE_REQUIRED },
  );
  assert.deepEqual(calls.map((call) => call.url), ["http://127.0.0.1:17820/status"]);
});

test("hosted receipt printing sends only the prepared receipt to a compatible helper", async (t) => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith("/status")) {
      return jsonResponse({
        ok: true,
        capabilities: { preparedReceiptText: { versions: [PREPARED_RECEIPT_VERSION] } },
      });
    }
    return jsonResponse({ ok: true, printJob: { submitted: true } });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  await printReceiptThroughBridge(job);

  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "http://127.0.0.1:17820/print");
  assert.deepEqual(JSON.parse(calls[1].options.body), { preparedReceipt: job });
});
