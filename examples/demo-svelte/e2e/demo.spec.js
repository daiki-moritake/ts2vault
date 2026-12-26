import { test, expect } from "@playwright/test";

// Same real-browser checks as the React/Vue demos, against the OFFICIAL Svelte
// binding (@ts2vault/runtime/svelte). Proves the `vaultCanvas` action drives a
// real render loop in a browser and that no game state leaks into the DOM.

async function canvasStats(page) {
  return page.evaluate(() => {
    const c = document.querySelector("canvas");
    if (!c) return null;
    const { width, height } = c;
    const scratch = document.createElement("canvas");
    scratch.width = width;
    scratch.height = height;
    const ctx = scratch.getContext("2d");
    ctx.drawImage(c, 0, 0);
    const data = ctx.getImageData(0, 0, width, height).data;
    let nonBg = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 40 || data[i + 1] > 60 || data[i + 2] > 90) nonBg++;
    }
    return { url: scratch.toDataURL(), nonBg, total: width * height };
  });
}
const backendName = (page) => page.evaluate(() => window.__ts2vaultBackend ?? null);
const vaultStats = (page) =>
  page.evaluate(() => (window.__ts2vaultStats ? window.__ts2vaultStats() : null));

test("renders on a single canvas with no game-state DOM (Svelte)", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("canvas")).toHaveCount(1);
  // A canvas says nothing to a screen reader unless it is given a name.
  await expect(page.getByRole("img", { name: "ブロック崩しの画面" })).toHaveCount(1);
  const html = await page.content();
  expect(html).not.toContain("ballVX");
  expect(html).not.toContain("paddleX");
  expect(html).not.toContain("function tick");
});

test("the VM runs and paints the canvas in-browser (Svelte)", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(500);
  const stats = await canvasStats(page);
  expect(stats).not.toBeNull();
  expect(stats.nonBg).toBeGreaterThan(200);
  const be = await backendName(page);
  expect(["webgl", "2d"]).toContain(be);
});

test("the ball keeps moving after a serve (real-time physics, Svelte)", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(400);
  await page.locator("canvas").click({ position: { x: 160, y: 90 } });
  await page.waitForTimeout(120);
  const a = await canvasStats(page);
  await page.waitForTimeout(160);
  const b = await canvasStats(page);
  expect(b.url).not.toEqual(a.url);
});

test("arrow keys move the paddle (input drives the sim, Svelte)", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(400);
  const before = await canvasStats(page);
  await page.keyboard.down("ArrowRight");
  await page.waitForTimeout(350);
  await page.keyboard.up("ArrowRight");
  await page.waitForTimeout(120);
  const after = await canvasStats(page);
  expect(after.url).not.toEqual(before.url);
});

test("the Canvas 2D fallback also renders (?backend=2d, Svelte)", async ({ page }) => {
  await page.goto("/?backend=2d");
  await page.waitForTimeout(500);
  expect(await backendName(page)).toBe("2d");
  const stats = await canvasStats(page);
  expect(stats.nonBg).toBeGreaterThan(200);
});

test("observability stats report ticks and fps; recover restarts the loop (Svelte)", async ({
  page,
}) => {
  await page.goto("/");
  await page.waitForTimeout(600);
  const s = await vaultStats(page);
  expect(s).not.toBeNull();
  expect(s.ticks).toBeGreaterThan(10);
  expect(s.fps).toBeGreaterThan(0);
  expect(s.traps).toBe(0);

  const before = (await vaultStats(page)).ticks;
  await page.getByRole("button", { name: "Reset" }).click();
  await page.waitForTimeout(400);
  const after = (await vaultStats(page)).ticks;
  expect(after).toBeGreaterThan(before);
});
