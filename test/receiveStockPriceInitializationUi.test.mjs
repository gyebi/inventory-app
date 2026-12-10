import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Receive Stock keeps unit-specific initial pricing local to missing legacy prices", async () => {
  const source = await readFile(new URL("../js/pages/receiveStock.js", import.meta.url), "utf8");

  assert.match(source, /const baseUnit = escapeHtml\(product\?\.baseUnit \|\| "base unit"\)/);
  assert.match(source, /const bulkUnit = escapeHtml\(product\?\.bulkUnit \|\| "bulk unit"\)/);
  assert.match(source, /Selling price per \$\{baseUnit\} \(GH₵\)/);
  assert.match(source, /Selling price per \$\{bulkUnit\} \(GH₵\)/);
  assert.match(source, /readonly aria-readonly="true"/);
  assert.match(source, /Later selling-price changes belong in Price Changes\./);
  assert.match(source, /bulkEnabled \? priceField/);
  assert.match(source, /values\.lines\[index\]\.unitSellingPrice = ""/);
  assert.match(source, /values\.lines\[index\]\.bulkSellingPrice = ""/);
  assert.doesNotMatch(source, /line-unit-selling-price[^>]*oninput/);
  assert.doesNotMatch(source, /line-bulk-selling-price[^>]*oninput/);
});
