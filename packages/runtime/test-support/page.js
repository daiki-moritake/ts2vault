// Playwright's test() with a blank page that can import the runtime's source files
// from /src/ and load the VM from /vm.wasm.

import { test as base } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { fileIn, listen } from "./serve.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VM = fileURLToPath(
  new URL(
    "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
    import.meta.url,
  ),
);

export const test = base.extend({
  /** Response headers of the page. */
  headers: [{}, { option: true }],
  page: async ({ page, headers }, use) => {
    const server = await listen((path) => {
      if (path === "/") return { body: "<!doctype html><body>", type: "text/html", headers };
      return path === "/vm.wasm" ? fileIn("/", VM) : fileIn(ROOT, path);
    });
    await page.goto(server.origin);
    await use(page);
    await server.close();
  },
});

/** Skip the test, and say so, unless `ok`. */
export function skipUnless(ok, why) {
  // The reporters used in CI name a skipped test but not the reason.
  if (!ok) console.warn(`NOT CHECKED: "${test.info().title}": ${why}`);
  test.skip(!ok, why);
}

/**
 * Skip a WebGPU test where the browser has no adapter to run it on. Returns whether the
 * adapter is software. Chromium's draws correctly, but on Linux, as in CI, a canvas
 * stays empty with it, and using one can end the browser's GPU process.
 */
export async function skipWithoutGpu(page) {
  const found = await page.evaluate(async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    return adapter && { software: adapter.info.isFallbackAdapter };
  });
  skipUnless(found, "this browser has no WebGPU adapter");
  return found.software;
}
