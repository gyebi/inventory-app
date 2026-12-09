const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const bridge = require("../server");

function createPrinter() {
  const jobs = [];
  return {
    jobs,
    getStatus() {
      return { type: "test", name: "Test printer", ready: true, paperWidthMm: 58 };
    },
    print(text, callback) {
      jobs.push(text);
      callback(null, { submitted: true, physicalPrintConfirmed: false });
    },
  };
}

async function startTestHelper() {
  const printer = createPrinter();
  const server = bridge.startServer({
    port: 0,
    printer,
    runtimeConfig: { port: 0, printer: { name: "Test printer", paperWidthMm: 58 } },
  });
  await once(server, "listening");
  const { port } = server.address();
  return { printer, server, url: `http://127.0.0.1:${port}` };
}

async function jsonRequest(url, path, body) {
  const response = await fetch(`${url}${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

test("current helper advertises and submits validated prepared receipt text without reformatting", async (t) => {
  const helper = await startTestHelper();
  t.after(() => helper.server.close());

  const status = await jsonRequest(helper.url, "/status");
  assert.equal(status.status, 200);
  assert.deepEqual(status.body.capabilities.preparedReceiptText.versions, ["receipt-content-v1"]);

  const firstText = "     Kay-Flo Enterprise\nTel: 0241510968\nTOTAL                  GHS 1.00\n\n\n";
  const secondText = "HOSTED LAYOUT REVISION TWO\nTel: 0241510968\nTOTAL                  GHS 1.00\n\n\n";
  for (const text of [firstText, secondText]) {
    const result = await jsonRequest(helper.url, "/print", {
      preparedReceipt: { version: "receipt-content-v1", receiptId: "SEC-TEST-1", text },
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
  }

  assert.deepEqual(helper.printer.jobs, [firstText, secondText]);
});

test("current helper rejects unsafe prepared text before any printer submission", async (t) => {
  const helper = await startTestHelper();
  t.after(() => helper.server.close());

  const result = await jsonRequest(helper.url, "/print", {
    preparedReceipt: {
      version: "receipt-content-v1",
      receiptId: "SEC-TEST-2",
      text: "TOTAL\x1bCUT\n",
    },
  });

  assert.equal(result.status, 400);
  assert.equal(result.body.errorCode, "invalid-prepared-receipt");
  assert.equal(helper.printer.jobs.length, 0);
});
