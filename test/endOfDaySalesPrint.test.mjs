import assert from "node:assert/strict";
import test from "node:test";
import { buildTillSummaryText } from "../js/services/endOfDaySalesPrintService.js";

test("58 mm till summary uses cash applied, not tendered, and includes manual count lines", () => {
  const text = buildTillSummaryText({ businessDate: "2026-12-21", totals: { cashPesewas: 3500, momoPesewas: 5000, cardPesewas: 0, unclassifiedPesewas: 0, other: {}, salesTotalPesewas: 8500 } }, { shopName: "Test Shop" });
  assert.match(text, /Cash\s+GHS 35\.00/);
  assert.match(text, /MoMo\s+GHS 50\.00/);
  assert.match(text, /TOTAL SALES\s+GHS 85\.00/);
  assert.match(text, /Cash Count Owner/);
  assert.doesNotMatch(text, /GHS 40\.00/);
});
