import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { buildAndroidRawBtIntent } from "../js/services/androidRawBtPrinterService.js";
import {
  buildThermalReceiptMarkup,
  createLocalHelperReceiptJob,
} from "../js/services/mptReceiptService.js";
import {
  buildReceiptMarkup,
  generateReceiptText,
} from "../js/services/receiptService.js";
import { createWebSerialPrinter } from "../js/services/webSerialPrinterService.js";
import { buildCombinedReceipt } from "../js/services/combinedReceiptService.js";

const require = createRequire(import.meta.url);
const { buildReceipt } = require("../printer-bridge/formatter/receiptFormatter.js");

const sale = Object.freeze({
  id: "SEC-61136997edb1f4aa44770011cc22dd33",
  date: "Friday 17 October 2026 at 12:34 PM",
  createdAt: "2026-10-17T12:34:00.000Z",
  createdBy: { fullName: "Ama Cashier" },
  items: [
    {
      name: "Sparkling mineral water with a deliberately long name",
      quantity: 2,
      unit: "Bottle",
      unitPrice: 3.75,
      total: 7.5,
    },
    {
      name: "Family rice pack",
      quantity: 1,
      unit: "bulk",
      unitLabel: "Carton",
      unitPrice: 12.25,
      total: 12.25,
    },
  ],
  subtotalAmount: 19.75,
  totalAmount: 23.69,
  taxBreakdown: {
    enabled: true,
    subtotal: 19.75,
    nhilRate: 2.5,
    nhilAmount: 0.49,
    getfundRate: 2.5,
    getfundAmount: 0.49,
    vatRate: 15,
    vatAmount: 2.96,
    taxAmount: 3.94,
  },
});

function decodeRawBt(intent) {
  const match = /^intent:base64,([A-Za-z0-9+/=]+)#Intent;scheme=rawbt;package=ru\.a402d\.rawbtprinter;end;$/.exec(intent);
  assert.ok(match, "RawBT must retain its fixed explicit package target.");
  return Buffer.from(match[1], "base64").toString("ascii");
}

function createWebSerialPort() {
  const writes = [];
  return {
    writes,
    writable: {
      getWriter() {
        return {
          async write(payload) { writes.push(payload); },
          releaseLock() {},
        };
      },
    },
    async open() {},
    async close() {},
  };
}

test("every receipt output uses the Linux 58mm content, layout, and business phone", async () => {
  const expected = generateReceiptText(sale, { paperWidthMm: 58 });
  const linux = buildReceipt({ ...sale, paperWidthMm: 58 });
  const rawBt = decodeRawBt(buildAndroidRawBtIntent(sale));
  const localHelper = createLocalHelperReceiptJob(sale);
  const port = createWebSerialPort();
  const webSerial = createWebSerialPrinter({
    serial: {
      async requestPort() { return port; },
      addEventListener() {},
    },
    storage: { getItem: () => null, setItem() {} },
  });

  await webSerial.connect();
  await webSerial.printSaleReceipt(sale);
  const webSerialText = new TextDecoder().decode(port.writes[0]);

  assert.equal(linux, expected);
  assert.equal(rawBt, `\x1b\x40${expected.trimEnd()}\n\n\n`);
  assert.equal(webSerialText, `\x1b\x40${expected.trimEnd()}\n\n\n`);
  assert.equal(localHelper.text, expected);
  assert.equal(localHelper.version, "receipt-content-v1");

  for (const output of [expected, linux, rawBt, webSerialText, localHelper.text]) {
    assert.match(output, /Tel: 0241590268 \/ 0538700336/);
    assert.match(output, /Merry Christmas and a Prosperous\n\s*New Year!/);
    assert.match(output, /SEC-61136997/);
    assert.match(output, /Teshie Fertilizer Road/);
    assert.match(output, /kayflo218@gmail\.com/);
    assert.match(output, /Ama Cashier/);
    assert.match(output, /Bottle x 3\.75/);
    assert.match(output, /Carton x 12\.25/);
    assert.match(output, /NHIL 2\.5%/);
    assert.match(output, /GETFund 2\.5%/);
    assert.match(output, /VAT 15\.0%/);
    assert.match(output, /Total Tax/);
  }

  assert.ok(expected.split("\n").every((line) => line.length <= 32), "58mm text must remain at 32 columns.");
});

test("browser and thermal previews render the shared receipt text safely", () => {
  const unsafeSale = {
    ...sale,
    createdBy: { fullName: "<script>not executable</script>" },
    items: [{ ...sale.items[0], name: "Water\x1b\nwith controls" }],
  };
  const browser = buildReceiptMarkup(unsafeSale);
  const thermal = buildThermalReceiptMarkup(unsafeSale);

  for (const preview of [browser, thermal]) {
    assert.match(preview, /receipt-paper/);
    assert.match(preview, /Tel: 0241590268 \/ 0538700336/);
    assert.match(preview, /Merry Christmas and a Prosperous/);
    assert.match(preview, /SEC-61136997/);
    assert.match(preview, /Total Tax/);
    assert.doesNotMatch(preview, /<script>not executable<\/script>/);
  }
});

test("shared receipt text sanitises optional and user-controlled fields before raw output", () => {
  const text = generateReceiptText({
    id: "SALE\x1bCONTROL",
    createdAt: null,
    items: [{
      name: "Long product\nname\x1b",
      quantity: 1.5,
      unit: null,
      unitPrice: 1.25,
      total: 1.875,
    }],
    totalAmount: 1.875,
    taxBreakdown: { enabled: false },
  }, { paperWidthMm: 58 });

  assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f]/);
  assert.match(text, /Long product name/);
  assert.match(text, /1\.5 x 1\.25/);
  assert.match(text, /Cashier:\s+Unknown/);
  assert.ok(text.split("\n").every((line) => line.length <= 32));
});

test("inclusive receipts use their saved snapshot while historical exclusive receipts do not change", () => {
  const inclusive = generateReceiptText({
    ...sale, totalAmount: 1.01, subtotalAmount: 0.84,
    taxBreakdown: { ...sale.taxBreakdown, subtotal: 0.84, vatAmount: 0.13, nhilAmount: 0.02, getfundAmount: 0.02, taxAmount: 0.17, pricingBasis: "inclusive" }
  }, { paperWidthMm: 58 });
  const historical = generateReceiptText({
    ...sale, taxBreakdown: { ...sale.taxBreakdown, pricingBasis: "exclusive" }
  }, { paperWidthMm: 58 });
  assert.match(inclusive, /TAXES INCLUDED IN TOTAL/);
  assert.match(inclusive, /Net \(tax included\)/);
  assert.doesNotMatch(historical, /TAXES INCLUDED IN TOTAL/);
  assert.match(historical, /Subtotal/);
});

test("combined saved-sale receipts have identical Browser, local, RawBT, and Web Serial content", async () => {
  const combined = buildCombinedReceipt({ response: { groups: [
    {
      status: "completed", saleId: "LEG-abcdef0123456789", items: [{ productId: "verified", unit: "base", originalIndex: 0 }],
      sale: { totalAmountPesewas: 600, taxSettingsSnapshot: { enabled: true, pricingBasis: "inclusive", vatRateBasisPoints: 1500, nhilRateBasisPoints: 250, getfundRateBasisPoints: 250, vatAmountPesewas: 75, nhilAmountPesewas: 13, getfundAmountPesewas: 12, taxAmountPesewas: 100 }, items: [{ productId: "verified", name: "Verified item", quantity: 3, saleUnit: "base", unit: "Each", unitPrice: 2, lineTotalPesewas: 600, total: 6 }] }
    },
    {
      status: "completed", saleId: "OSL-123456789abcdef0", items: [{ productId: "opening", unit: "base", originalIndex: 1 }],
      sale: { openingStock: true, totalAmountPesewas: 400, taxSettingsSnapshot: { enabled: true, pricingBasis: "inclusive", vatRateBasisPoints: 1500, nhilRateBasisPoints: 250, getfundRateBasisPoints: 250, vatAmountPesewas: 50, nhilAmountPesewas: 8, getfundAmountPesewas: 9, taxAmountPesewas: 67 }, items: [{ productId: "opening", name: "Opening item", quantity: 1, saleUnit: "base", unit: "Can", unitPrice: 4, lineTotalPesewas: 400, total: 4 }] }
    }
  ] } });
  const expected = generateReceiptText(combined, { paperWidthMm: 58 });
  const local = createLocalHelperReceiptJob(combined);
  const rawBt = decodeRawBt(buildAndroidRawBtIntent(combined));
  const port = createWebSerialPort();
  const webSerial = createWebSerialPrinter({ serial: { async requestPort() { return port; }, addEventListener() {} }, storage: { getItem: () => null, setItem() {} } });
  await webSerial.connect();
  await webSerial.printSaleReceipt(combined);
  const webSerialText = new TextDecoder().decode(port.writes[0]);

  assert.equal(local.text, expected);
  assert.equal(rawBt, `\x1b\x40${expected.trimEnd()}\n\n\n`);
  assert.equal(webSerialText, `\x1b\x40${expected.trimEnd()}\n\n\n`);
  assert.match(buildReceiptMarkup(combined), /Sale references:/);
  assert.match(expected, /Counted stock/);
  assert.match(expected, /Opening stock/);
  assert.doesNotMatch(expected, /Receipt:\nN\/A/);
});
