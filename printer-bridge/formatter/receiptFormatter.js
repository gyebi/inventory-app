const { buildReceiptText } = require("../../shared/receiptContent.cjs");

function buildReceipt(receipt) {
  return buildReceiptText(receipt, {
    paperWidthMm: receipt?.paperWidthMm,
  });
}

module.exports = {
  buildReceipt,
};
