import { defineConfig, devices } from "@playwright/test";

// Real-browser end-to-end for the Vue demo: build the production bundle and
// drive it in headless Chromium. Verifies the whole shipped path through the
// OFFICIAL Vue binding — the Vite plugin's emitted module, the VM wasm
// instantiated in a real browser, useVaultCanvas's rAF render loop, and
// input-driven ticks — which the Node tests (direct wasm calls) can't cover.
export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: "http://localhost:4179",
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run build && npm run preview -- --port 4179 --strictPort",
    url: "http://localhost:4179",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
