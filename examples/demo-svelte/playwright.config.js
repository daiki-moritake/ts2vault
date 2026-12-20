import { defineConfig, devices } from "@playwright/test";

// Real-browser end-to-end for the Svelte demo: build the production bundle and
// drive it in headless Chromium. Verifies the whole shipped path through the
// OFFICIAL Svelte binding — the Vite plugin's emitted module, the VM wasm
// instantiated in a real browser, the `vaultCanvas` action's rAF render loop,
// and input-driven ticks.
export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: "http://localhost:4180",
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run build && npm run preview -- --port 4180 --strictPort",
    url: "http://localhost:4180",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
