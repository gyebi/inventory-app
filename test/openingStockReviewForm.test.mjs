import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("opening-stock review keeps cashier details read-only and submits a separate approval payload", async () => {
  const source = await readFile(new URL("../js/pages/openingStock.js", import.meta.url), "utf8");
  assert.match(source, /Cashier submission — read only/);
  assert.match(source, /Sold in packs\/cartons too/);
  assert.match(source, /Save draft/);
  assert.match(source, /Approve selling details/);
  assert.match(source, /decision, approval/);
  assert.doesNotMatch(source, /review-\$\{entry\.productId\}-unit/);
  assert.match(source, /Selling details approved\. Physical stock count is still pending\./);
});
