import { defineConfig, devices } from "@playwright/test";

// What the packages themselves do in a real browser, apart from any demo: loading
// a ?vault module in the ways an app can, and the pixels the renderers put on a
// canvas. Each test creates and serves what it needs on a free port, so there is no
// server to start here. Needs the VM (npm run build:vm).
export default defineConfig({
  testDir: ".",
  testMatch: "*/e2e/*.spec.js",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  // "list" in CI too, because the "github" reporter does not name skipped tests.
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  outputDir: "../test-results/packages",
  use: {
    ...devices["Desktop Chrome"],
    // The full browser and not the headless shell, which has no WebGPU. The same
    // `playwright install chromium` provides both.
    channel: "chromium",
    launchOptions: { args: ["--enable-unsafe-webgpu"] },
    trace: "on-first-retry",
  },
});
