import receiptContent from "../../shared/receiptContent.cjs";

const {
  RECEIPT_BUSINESS,
  buildReceiptText,
  createReceiptContent,
  formatCurrency,
  formatReceiptReference,
} = receiptContent;

export const RECEIPT_BUSINESS_NAME = RECEIPT_BUSINESS.name;

export function formatReceiptCurrency(value) {
  return formatCurrency(value).replace("GHS", "Ghs");
}

export { formatReceiptReference };

export function generateReceiptText(sale, options) {
  return buildReceiptText(sale, options);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function buildReceiptMarkup(sale) {
  const receipt = createReceiptContent(sale);
  const receiptText = buildReceiptText(receipt);

  return `
    <div class="receipt-page">
      <div class="page-title">
        <h2>Receipt</h2>
        <p>${escapeHtml(receipt.business.name)}</p>
      </div>
      <div class="card receipt-card">
        <pre class="receipt-paper" aria-label="Sales receipt">${escapeHtml(receiptText)}</pre>
      </div>
      <div class="receipt-actions">
        <button onclick="navigate('sales')">Back to Sale</button>
        <button onclick="printReceipt()">Print</button>
      </div>
    </div>
  `;
}

export function renderReceiptPage(sale) {
  window.app.renderPage(buildReceiptMarkup(sale));
}
