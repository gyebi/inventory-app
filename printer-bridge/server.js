const http = require("http");

const bridgeConfig = require("./config");
const { buildReceipt } = require("./formatter/receiptFormatter");
const { createPrinter } = require("./adapters/printerFactory");
const {
  loadPrinterConfig,
  normalizePrinterConfig,
  savePrinterConfig,
} = require("./services/configStore");
const {
  discoverWindowsPrinters,
} = require("./services/windowsPrinterDiscovery");
const { toPrinterErrorPayload } = require("./services/printerErrors");
const {
  discoverWindowsSerialPorts,
} = require("./services/windowsSerialDiscovery");

const PREPARED_RECEIPT_VERSION = "receipt-content-v1";
const MAX_PREPARED_RECEIPT_BYTES = 32768;

let runtimeConfig = loadPrinterConfig();
let printer = createPrinter(runtimeConfig.printer, {
  listPrinters: discoverWindowsPrinters,
});

function getOrigin(req) {
  return req.headers.origin || "";
}

function getConfiguredOrigins() {
  return String(process.env.INVENTORY_ALLOWED_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => {
      try {
        // A configured origin must be an exact URL origin, not a path or a
        // prefix. Invalid deployment configuration fails closed.
        return new URL(value).origin === value;
      } catch (error) {
        return false;
      }
    });
}

function isLocalhostOrigin(origin) {
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:" && (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]"
    );
  } catch (error) {
    return false;
  }
}

function isAllowedOrigin(origin) {
  if (!origin || origin === "null") return false;

  const configuredOrigins = getConfiguredOrigins();

  if (configuredOrigins.includes(origin)) {
    return true;
  }

  return isLocalhostOrigin(origin);
}

function isLoopbackAddress(address) {
  if (!address) return false;
  const normalized = address.replace(/^::ffff:/, "");
  return normalized === "127.0.0.1" || normalized === "::1";
}

function isAuthorizedRequest(req, origin) {
  // Requests with no Origin are useful for local health checks and curl. They
  // are accepted only from loopback, never from a proxied/network connection.
  return origin ? isAllowedOrigin(origin) : isLoopbackAddress(req.socket.remoteAddress);
}

function buildCorsHeaders(origin) {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Vary": "Origin, Access-Control-Request-Private-Network",
  };

  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin === "null" ? "null" : origin;
    // Supports Chromium's Private Network Access preflight where it is
    // enforced. The origin remains explicitly allow-listed above.
    headers["Access-Control-Allow-Private-Network"] = "true";
  }

  return headers;
}

function sendJson(res, statusCode, body, origin = "") {
  res.writeHead(statusCode, buildCorsHeaders(origin));
  res.end(JSON.stringify(body));
}

function readJsonBody(req, callback) {
  let body = "";

  req.on("data", (chunk) => {
    body += chunk;

    if (body.length > 100000) {
      req.destroy();
    }
  });

  req.on("end", () => {
    try {
      callback(null, JSON.parse(body || "{}"));
    } catch (error) {
      callback(error);
    }
  });
}

function refreshPrinter() {
  runtimeConfig = loadPrinterConfig();
  printer = createPrinter(runtimeConfig.printer, {
    listPrinters: discoverWindowsPrinters,
  });

  return printer;
}

function buildReceiptForPrinting(receipt) {
  return buildReceipt({
    ...receipt,
    paperWidthMm: runtimeConfig.printer.paperWidthMm,
  });
}

function printReceipt(receipt, callback) {
  const text = buildReceiptForPrinting(receipt);
  printer.print(text, callback);
}

function validatePreparedReceipt(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "Prepared receipt data is required." };
  }

  if (value.version !== PREPARED_RECEIPT_VERSION) {
    return { error: "Unsupported prepared receipt version." };
  }

  if (typeof value.receiptId !== "string" || !value.receiptId.trim()) {
    return { error: "Prepared receipt reference is required." };
  }

  if (typeof value.text !== "string" || !value.text.trim()) {
    return { error: "Prepared receipt text is required." };
  }

  // This is a text-only printer protocol. Reject controls instead of allowing
  // receipt fields to inject ESC/POS commands into an installed helper.
  if (!/^[\n -~]*$/.test(value.text)) {
    return { error: "Prepared receipt contains unsupported control characters." };
  }

  const text = value.text.replace(/\r\n?/g, "\n");
  if (Buffer.byteLength(text, "ascii") > MAX_PREPARED_RECEIPT_BYTES) {
    return { error: "Prepared receipt is too large." };
  }

  return {
    value: {
      receiptId: Array.from(value.receiptId, (character) => {
        const code = character.charCodeAt(0);
        return code >= 32 && code <= 126 ? character : " ";
      }).join("").trim(),
      text,
    },
  };
}

function printPreparedReceipt(preparedReceipt, callback) {
  printer.print(preparedReceipt.text, callback);
}

async function getPrinterStatus() {
  const status = await Promise.resolve().then(() => printer.getStatus());

  return {
    ...status,
    displayName: status.displayName || status.name || runtimeConfig.printer.displayName || runtimeConfig.printer.name,
    paperWidthMm: Number(status.paperWidthMm || runtimeConfig.printer.paperWidthMm || 58),
  };
}

function createTestReceipt() {
  return {
    businessName: "Kay-Flo Enterprise",
    businessAddress: "Teshie Fertilizer Road",
    businessPhone: "0241510968",
    businessEmail: "kayflo218@gmail.com",
    receiptId: "TEST-001",
    date: new Date().toLocaleString(),
    cashier: "Test",
    items: [
      {
        name: "Inventory Print Service",
        quantity: 1,
        unit: "item",
        unitPrice: 10,
        total: 10,
      },
    ],
    tax: {
      enabled: true,
      subtotal: 10,
      nhilRate: 2.5,
      nhilAmount: 0.25,
      getfundRate: 2.5,
      getfundAmount: 0.25,
      vatRate: 15,
      vatAmount: 1.5,
      taxAmount: 2,
    },
    totalAmount: 12,
  };
}

async function handleGetStatus(res, origin) {
  const printerStatus = await getPrinterStatus();

  return sendJson(res, 200, {
    ok: true,
    service: {
      port: runtimeConfig.port || bridgeConfig.port,
      configFileLoaded: true,
    },
    capabilities: {
      preparedReceiptText: {
        versions: [PREPARED_RECEIPT_VERSION],
        maxBytes: MAX_PREPARED_RECEIPT_BYTES,
      },
    },
    printer: printerStatus,
    config: runtimeConfig.printer,
  }, origin);
}

async function handleListPrinters(res, origin) {
  if (process.platform !== "win32") {
    return sendJson(res, 200, {
      ok: true,
      printers: [],
      message: "Printer discovery is only available on Windows",
      selectedPrinterName: runtimeConfig.printer.printerName || "",
      config: runtimeConfig.printer,
    }, origin);
  }

  try {
    const printers = await discoverWindowsPrinters();

    return sendJson(res, 200, {
      ok: true,
      printers,
      selectedPrinterName: runtimeConfig.printer.printerName || "",
      config: runtimeConfig.printer,
    }, origin);
  } catch (error) {
    return sendJson(res, 500, {
      ok: false,
      ...toPrinterErrorPayload(error, "Unable to discover Windows printers"),
    }, origin);
  }
}

async function handleConfigure(req, res, origin) {
  return readJsonBody(req, async (error, body) => {
    try {
      if (error) {
        return sendJson(res, 400, {
          ok: false,
          error: "Invalid JSON",
        }, origin);
      }

      const incoming = body.printer || body;
      const nextPrinter = normalizePrinterConfig({
        ...runtimeConfig.printer,
        ...incoming,
      });

      if (nextPrinter.type === "windows-usb" && !nextPrinter.printerName) {
        return sendJson(res, 400, {
          ok: false,
          error: "Choose a Windows printer name before saving.",
        }, origin);
      }

      if (nextPrinter.type === "linux-rfcomm" && !nextPrinter.device) {
        return sendJson(res, 400, {
          ok: false,
          error: "Choose a Linux device path before saving.",
        }, origin);
      }

      runtimeConfig = savePrinterConfig({
        printer: nextPrinter,
      });

      refreshPrinter();

      return sendJson(res, 200, {
        ok: true,
        message: "Printer configuration saved",
        config: runtimeConfig.printer,
        printer: await getPrinterStatus(),
      }, origin);
    } catch (configureError) {
      return sendJson(res, 500, {
        ok: false,
        error: configureError.message || "Unable to save printer configuration",
      }, origin);
    }
  });
}

async function handleRequest(req, res) {
  const origin = getOrigin(req);
  const requestUrl = new URL(req.url, "http://127.0.0.1");
  const pathname = requestUrl.pathname;

  if (!isAuthorizedRequest(req, origin)) {
    return sendJson(res, 403, {
      ok: false,
      error: "Origin not allowed",
    }, origin);
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, buildCorsHeaders(origin));
    return res.end();
  }

  try {
    if (req.method === "GET" && pathname === "/status") {
      return await handleGetStatus(res, origin);
    }

    if (req.method === "GET" && pathname === "/printers") {
      return await handleListPrinters(res, origin);
    }

    if (req.method === "GET" && pathname === "/serial-ports") {
      const ports = await discoverWindowsSerialPorts();
      return sendJson(res, 200, {
        ok: true,
        ports,
        supported: process.platform === "win32",
      }, origin);
    }

    if (req.method === "POST" && pathname === "/configure") {
      return await handleConfigure(req, res, origin);
    }

    if (req.method === "POST" && pathname === "/test-print") {
      return readJsonBody(req, (bodyError, body) => {
        if (bodyError || !body || typeof body !== "object" || Array.isArray(body)) {
          return sendJson(res, 400, {
            ok: false,
            error: "Invalid test request.",
          }, origin);
        }

        let testPrinter = printer;
        let testConfig = runtimeConfig.printer;

        try {
          if (Object.prototype.hasOwnProperty.call(body, "printer")) {
            if (!body.printer ||
                body.printer.type !== "windows-bluetooth" ||
                process.platform !== "win32") {
              throw new Error("Selected-printer testing requires Windows Bluetooth.");
            }
            testConfig = normalizePrinterConfig(body.printer);
            testPrinter = createPrinter(testConfig);
          }
        } catch (error) {
          return sendJson(res, 400, {
            ok: false,
            error: error.message || "Invalid test printer settings.",
          }, origin);
        }

        const text = buildReceipt({
          ...createTestReceipt(),
          paperWidthMm: testConfig.paperWidthMm,
        });

        testPrinter.print(text, (error, result) => {
          if (error) {
            return sendJson(res, 500, {
              ok: false,
              ...toPrinterErrorPayload(error),
            }, origin);
          }

          return sendJson(res, 200, {
            ok: true,
            message: "Test submitted. Confirm the physical receipt.",
            printJob: result || null,
          }, origin);
        });
      });
    }

    if (req.method === "POST" && pathname === "/print") {
      return readJsonBody(req, (error, body) => {
        if (error) {
          return sendJson(res, 400, {
            ok: false,
            error: "Invalid JSON",
          }, origin);
        }

        if (body?.preparedReceipt) {
          const prepared = validatePreparedReceipt(body.preparedReceipt);
          if (prepared.error) {
            return sendJson(res, 400, {
              ok: false,
              error: prepared.error,
              errorCode: "invalid-prepared-receipt",
            }, origin);
          }

          return printPreparedReceipt(prepared.value, (printError, result) => {
            if (printError) {
              return sendJson(res, 500, {
                ok: false,
                ...toPrinterErrorPayload(printError),
              }, origin);
            }

            console.log(`Prepared receipt ${prepared.value.receiptId} printed`);
            return sendJson(res, 200, {
              ok: true,
              message: "Print job accepted by the local print service. Confirm the physical receipt.",
              printJob: result || null,
            }, origin);
          });
        }

        const receipt = body;

        if (!receipt.receiptId || !Array.isArray(receipt.items)) {
          return sendJson(res, 400, {
            ok: false,
            error: "Invalid receipt data",
          }, origin);
        }

        printReceipt(receipt, (printError, result) => {
          if (printError) {
            return sendJson(res, 500, {
              ok: false,
              ...toPrinterErrorPayload(printError),
            }, origin);
          }

          console.log(`Receipt ${receipt.receiptId} printed`);

          return sendJson(res, 200, {
            ok: true,
            message: "Print job accepted by the local print service. Confirm the physical receipt.",
            printJob: result || null,
          }, origin);
        });
      });
    }

    return sendJson(res, 404, {
      ok: false,
      error: "Not found",
    }, origin);
  } catch (error) {
    console.error("Printer bridge request failed:", error);
    return sendJson(res, 500, {
      ok: false,
      ...toPrinterErrorPayload(error, "Internal server error"),
    }, origin);
  }
}

function startServer(options = {}) {
  if (options.runtimeConfig) runtimeConfig = options.runtimeConfig;
  if (options.printer) printer = options.printer;

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  // Loopback-only is intentional: this bridge is not a network print service.
  server.listen(options.port ?? runtimeConfig.port ?? bridgeConfig.port, "127.0.0.1", () => {
    console.log(
      `Inventory Print Service running on http://127.0.0.1:${server.address().port}`
    );
  });
  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  buildCorsHeaders,
  getConfiguredOrigins,
  isAllowedOrigin,
  isAuthorizedRequest,
  isLoopbackAddress,
  PREPARED_RECEIPT_VERSION,
  MAX_PREPARED_RECEIPT_BYTES,
  validatePreparedReceipt,
  startServer,
};
