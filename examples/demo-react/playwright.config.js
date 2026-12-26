import { defineConfig, devices } from "@playwright/test";

// Real-browser end-to-end: build the demo and serve the production bundle,
// then drive it in headless Chromium. This verifies the whole shipped path —
// the Vite plugin's emitted module, the VM wasm fetched and instantiated in a
// real browser, the canvas render loop, and input-driven ticks — which the
// Node e2e suite (which calls the wasm directly) can't cover.
export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: "http://localhost:4178",
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      testIgnore: /\.dev\.spec\.js$/,
      use: { ...devices["Desktop Chrome"] },
    },
    // The dev server, for what differs there (React.StrictMode mounts twice).
    {
      name: "chromium-dev",
      testMatch: /\.dev\.spec\.js$/,
      use: { ...devices["Desktop Chrome"], baseURL: "http://localhost:4182" },
    },
  ],
  // Build once, then serve the production bundle. Reusing an existing server
  // locally keeps iteration fast; CI always starts fresh.
  webServer: [
    {
      command: "npm run build && npm run preview -- --port 4178 --strictPort",
      url: "http://localhost:4178",
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
    {
      command: "npm run dev -- --port 4182 --strictPort",
      url: "http://localhost:4182",
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
