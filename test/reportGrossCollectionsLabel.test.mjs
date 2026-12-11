import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("product-grouped report labels saved item totals as gross collections", async () => {
  const dashboardSource = await readFile(new URL("../js/pages/dashboard.js", import.meta.url), "utf8");
  const productReport = dashboardSource.slice(
    dashboardSource.indexOf("function buildSalesByProductReport()"),
    dashboardSource.indexOf("function buildSalesPeriodReport()")
  );

  assert.match(productReport, /"Gross collections \(including tax\)"/);
  assert.match(productReport, /<strong>Gross collections \(including tax\):<\/strong>/);
  assert.doesNotMatch(productReport, /"Sales Amount"/);
});
