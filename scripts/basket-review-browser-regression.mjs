import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { build } from "vite";

const run = promisify(execFile);
const chrome = ["google-chrome", "chromium", "chromium-browser"].find((candidate) => spawnSync("sh", ["-lc", `command -v ${candidate}`], { stdio: "ignore" }).status === 0);
assert(chrome, "A Chrome/Chromium executable is required for the browser regression check.");

const testBuild = await mkdtemp(join(tmpdir(), "jyaano-basket-review-browser-"));
let server;
try {
  await build({ mode: "emulator", build: { outDir: testBuild, emptyOutDir: true, lib: { entry: "test/basketReviewBrowserHarness.mjs", name: "BasketReviewBrowserHarness", formats: ["iife"] } } });
  const bundle = (await readdir(testBuild)).find((name) => name.endsWith(".iife.js"));
  assert(bundle, "Vite did not produce the browser regression bundle.");
  const bundleSource = await readFile(join(testBuild, bundle));
  server = createServer((request, response) => {
    if (request.url?.startsWith("/browser-harness.js")) {
      response.writeHead(200, { "content-type": "text/javascript" }); response.end(bundleSource); return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end('<!doctype html><html lang="en"><body><main id="page"></main><section id="modal"></section><output id="browser-test-result" aria-live="polite">Running browser regression…</output><script src="/browser-harness.js"></script></body></html>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string", "Browser regression server did not bind a local port.");
  for (const scenario of ["fresh-mixed", "homogeneous-provisional", "admin-price-authorization", "stale-homogeneous", "classification-race", "missing-classifier", "opaque-classifier-error", "unfinished", "completed", "malformed", "payment-cash", "payment-momo", "payment-split", "completed-receipt", "cancel-ready"]) {
    const browser = await run(chrome, ["--headless=new", "--no-sandbox", "--disable-gpu", "--virtual-time-budget=15000", "--dump-dom", `http://127.0.0.1:${address.port}/?scenario=${scenario}`], { timeout: 30000 });
    assert.match(browser.stdout, /data-browser-test-status="pass"/, `${scenario}: ${browser.stdout}\n${browser.stderr}`);
    assert.match(browser.stdout, new RegExp(`PASS: basket review browser scenario ${scenario}`), browser.stdout);
  }
  console.log("PASS: basket review rendered POS regression coverage");
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(testBuild, { recursive: true, force: true });
}
