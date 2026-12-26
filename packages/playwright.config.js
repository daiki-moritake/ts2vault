import { defineConfig, devices } from "@playwright/test";

// What the packages themselves do in a real browser, apart from any demo: loading
// a ?vault module in the ways an app can, and the pixels the renderers put on a
// canvas. Each test creates and serves what it needs on a free port, so there is no
// server to start here. Needs the VM (npm run build:vm), and all three browsers unless
// you choose one, for example with --project=chromium.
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
  use: { trace: "on-first-retry" },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // The full browser and not the headless shell, which has no WebGPU. The same
        // `playwright install chromium` provides both.
        channel: "chromium",
        launchOptions: { args: ["--enable-unsafe-webgpu"] },
      },
    },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    // The engine of Safari, in a build of Playwright's own.
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
