import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Price Changes uses independent unit fields, immediate-save copy, confirmation, and no effective date", async () => {
  const source = await readFile(new URL("../js/pages/sellingPriceChanges.js", import.meta.url), "utf8");
  assert.match(source, /New selling price per \$\{escapeHtml\(baseUnit\)\} \(GH₵\)/);
  assert.match(source, /New selling price per \$\{escapeHtml\(bulkUnit\)\} \(GH₵\)/);
  assert.match(source, /Changes apply immediately after saving, to future sales only\./);
  assert.match(source, /Confirm price change/);
  assert.doesNotMatch(source, /id="effectiveDate"/);
  assert.match(source, /supportsBulkPriceChanges/);
  assert.match(source, /draft = \{ productId, basePrice: "", bulkPrice: ""/);
});
