import { defineConfig, devices } from "@playwright/test";

// Real-browser end-to-end for the playground: build the production bundle and
// drive it in headless Chromium. Verifies the whole in-browser path — the
// compiler running client-side on user-typed .ts2, the VM wasm fetched and
// instantiated in the browser, VaultModule ticking, state read back, and a
// draw() program painting a canvas — which the Node tests can't cover.
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: "http://localhost:4181",
    trace: "on-first-retry",
    // Pin the browser locale so UI-language auto-detection is deterministic:
    // the playground defaults to English for a non-"ja" navigator.language, and
    // the existing tests assert English labels. The i18n test exercises Japanese
    // explicitly (toggle + ?lang=ja), independent of the host locale.
    locale: "en-US",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run build && npm run preview -- --port 4181 --strictPort",
    url: "http://localhost:4181",
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
