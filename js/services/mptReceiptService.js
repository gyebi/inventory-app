import receiptContent from "../../shared/receiptContent.cjs";
import {
  fetchPrinterBridgeStatus,
  PREPARED_RECEIPT_VERSION,
  printReceiptThroughBridge,
  testPrinterBridge,
} from "./printerBridgeService.js";
import { webSerialPrinter } from "./webSerialPrinterService.js";

const { buildReceiptText, createReceiptContent } = receiptContent;

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function createLocalHelperReceiptJob(sale) {
  const receipt = createReceiptContent(sale);

  return {
    version: PREPARED_RECEIPT_VERSION,
    receiptId: receipt.receiptId,
    // Local helpers receive the same already-wrapped 58mm text as all browser
    // and direct-printer outputs. They only own the device transport.
    text: buildReceiptText(receipt, { paperWidthMm: 58 }),
  };
}

async function sendReceiptToMptPrinter(sale) {
  return printReceiptThroughBridge(createLocalHelperReceiptJob(sale));
}

async function getPrinterStatus() {
  return fetchPrinterBridgeStatus();
}

export function buildThermalReceiptMarkup(sale, { webSerial = false } = {}) {
  const receipt = createReceiptContent(sale);
  const printFunction = webSerial ? "printWebSerialReceipt()" : "printMptReceiptBridge()";
  const testFunction = webSerial ? "testWebSerialPrinter()" : "testMptPrinter()";
  const printerLabel = webSerial ? "Bluetooth/Web Serial Printer" : "Local Print Service";
  const printLabel = webSerial ? "Submit Bluetooth/Web Serial Receipt" : "Print MPT-II Receipt";

  return `
    <div class="mpt-receipt-page">
      <div class="mpt-printer-status">
        <div>Printer: <strong id="mptPrinterName">${printerLabel}</strong></div>
        <div>Status: <strong id="mptPrinterStatus">Checking...</strong></div>
        <button onclick="${testFunction}">Test Print</button>
      </div>
      <div class="mpt-receipt">
        <pre class="receipt-paper" aria-label="Sales receipt">${escapeHtml(buildReceiptText(receipt))}</pre>
      </div>
      <div class="mpt-actions">
        <button onclick="navigate('sales')">Back to Sale</button>
        <button onclick="${printFunction}">${printLabel}</button>
      </div>
    </div>
  `;
}

function renderThermalReceiptPage(sale, { webSerial = false } = {}) {
  const printFunctionName = webSerial ? "printWebSerialReceipt" : "printMptReceiptBridge";
  const testFunctionName = webSerial ? "testWebSerialPrinter" : "testMptPrinter";
  const printLabel = webSerial ? "Submit Bluetooth/Web Serial Receipt" : "Print MPT-II Receipt";

  window[printFunctionName] = async () => {
    const button = document.querySelector(`[onclick="${printFunctionName}()"]`);
    try {
      if (button) {
        button.disabled = true;
        button.textContent = "Printing...";
      }

      if (webSerial) {
        await webSerialPrinter.printSaleReceipt(sale);
      } else {
        await sendReceiptToMptPrinter(sale);
      }

      if (button) button.textContent = webSerial ? "Bytes Submitted — Confirm Paper" : "Job Submitted";
    } catch (error) {
      console.error("Receipt printing failed:", error);
      alert(`Unable to submit the print job (${error.code || "print-job-failed"}).\n\n${error.message}`);
    } finally {
      setTimeout(() => {
        if (button) {
          button.disabled = false;
          button.textContent = printLabel;
        }
      }, 1500);
    }
  };

  window[testFunctionName] = async () => {
    try {
      if (webSerial) {
        await webSerialPrinter.printTestReceipt();
      } else {
        await testPrinterBridge();
      }
      alert("Test bytes submitted. Confirm that a physical receipt was printed.");
    } catch (error) {
      alert(`Printer test failed (${error.code || "print-job-failed"}).\n\n${error.message}`);
    }
  };

  window.app.renderPage(buildThermalReceiptMarkup(sale, { webSerial }));

  setTimeout(async () => {
    const nameElement = document.getElementById("mptPrinterName");
    const statusElement = document.getElementById("mptPrinterStatus");

    try {
      const printer = webSerial ? webSerialPrinter.getStatus() : await getPrinterStatus();
      if (nameElement) {
        nameElement.textContent = webSerial ? "Bluetooth/Web Serial Printer" : (printer.name || "Receipt Printer");
      }
      if (statusElement) {
        statusElement.textContent = webSerial
          ? (printer.connected ? "Connected" : "Not connected")
          : (printer.type === "windows-bluetooth"
            ? (printer.configured ? "Configured - confirm paper after printing" : "Setup required")
            : (printer.ready ? "Ready" : "Offline"));
      }
    } catch {
      if (nameElement) nameElement.textContent = "Receipt Printer";
      if (statusElement) statusElement.textContent = "Unavailable";
    }
  }, 0);
}

export function renderMptReceiptPage(sale) {
  renderThermalReceiptPage(sale);
}

export function renderWebSerialReceiptPage(sale) {
  renderThermalReceiptPage(sale, { webSerial: true });
}
