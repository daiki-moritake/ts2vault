import { test, expect } from "@playwright/test";

// Read the canvas's pixels as a data URL (a cheap content fingerprint) and the
// fraction of non-background pixels, from inside the page. Backend-agnostic:
// the demo canvas may be a WebGL or a 2D context, and you can't get a 2D
// context from a WebGL canvas — so we copy it into a scratch 2D canvas via
// drawImage (which works for both) and read pixels from there.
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
    // Background is the clear() color (dark navy). Count pixels that differ
    // from it enough to be "content" (bricks, paddle, ball, HUD).
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i],
        g = data[i + 1],
        b = data[i + 2];
      if (r > 40 || g > 60 || b > 90) nonBg++;
    }
    return { url: scratch.toDataURL(), nonBg, total: width * height };
  });
}

// Which backend the hook selected (exposed by the demo for testing).
async function backendName(page) {
  return page.evaluate(() => window.__ts2vaultBackend ?? null);
}

test("renders the game on a single canvas with no game-state DOM", async ({ page }) => {
  await page.goto("/");

  // The canvas mounts — exactly one, and the board is only <canvas>.
  const canvas = page.locator("canvas");
  await expect(canvas).toHaveCount(1);
  // A canvas says nothing to a screen reader unless it is given a name.
  await expect(page.getByRole("img", { name: "ブロック崩しの画面" })).toHaveCount(1);

  // The core privacy claim: no brick / ball / score lives as DOM, and the
  // shipped page must not contain the plaintext logic identifiers.
  const html = await page.content();
  expect(html).not.toContain("ballVX");
  expect(html).not.toContain("paddleX");
  expect(html).not.toContain("bricks");
  expect(html).not.toContain("function tick");
});

test("the VM runs and paints the canvas (wasm instantiated in-browser)", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(500); // let the rAF loop paint a few frames

  const stats = await canvasStats(page);
  expect(stats).not.toBeNull();
  // Something was drawn: the brick wall + paddle + HUD mean a meaningful
  // fraction of pixels are non-background. If the wasm failed to load or tick,
  // the canvas stays blank and this is ~0. Works whichever backend was picked.
  expect(stats.nonBg).toBeGreaterThan(200);

  // A backend was selected and reported.
  const be = await backendName(page);
  expect(["webgl", "2d"]).toContain(be);
  console.log(`[e2e] render backend: ${be}`);
});

test("the ball is in continuous motion after a serve (real-time physics)", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(400);

  // Serve the ball (clicking the canvas pulses `serve`).
  await page.locator("canvas").click({ position: { x: 160, y: 90 } });
  await page.waitForTimeout(120);

  // With the ball launched, the scene must keep changing frame-to-frame with
  // NO further input — the VM integrates velocity every tick. Two snapshots a
  // few frames apart must differ.
  const a = await canvasStats(page);
  await page.waitForTimeout(160);
  const b = await canvasStats(page);
  expect(b.url).not.toEqual(a.url);
});

test("arrow keys move the paddle (input drives the simulation)", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(400);

  // Before serving, the ball is docked and rides the paddle. Hold ArrowRight a
  // while: the paddle (and the docked ball with it) must slide right, so the
  // rendered scene changes. We compare against a baseline captured first.
  const before = await canvasStats(page);

  await page.keyboard.down("ArrowRight");
  await page.waitForTimeout(350);
  await page.keyboard.up("ArrowRight");
  await page.waitForTimeout(120);

  const after = await canvasStats(page);
  expect(after.url).not.toEqual(before.url);
});

test("the Canvas 2D fallback also renders (forced via ?backend=2d)", async ({ page }) => {
  await page.goto("/?backend=2d");
  await page.waitForTimeout(500);

  const be = await backendName(page);
  expect(be).toBe("2d");

  const stats = await canvasStats(page);
  expect(stats).not.toBeNull();
  expect(stats.nonBg).toBeGreaterThan(200); // the 2D backend paints the board too
});

test("Space bar serves the ball too", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(400);
  const before = await canvasStats(page);

  await page
    .locator("canvas")
    .focus()
    .catch(() => {});
  await page.keyboard.press("Space");
  await page.waitForTimeout(200);

  const after = await canvasStats(page);
  // After the serve the ball leaves the paddle and the scene changes.
  expect(after.url).not.toEqual(before.url);
});

// --- M23: runtime robustness & observability --------------------------------

// Pull the hook's observability snapshot (getStats) exposed by the demo.
async function vaultStats(page) {
  return page.evaluate(() => (window.__ts2vaultStats ? window.__ts2vaultStats() : null));
}

test("M23: the observability stats report ticks and a live fps (no per-frame re-render)", async ({
  page,
}) => {
  await page.goto("/");
  await page.waitForTimeout(600); // let the rAF loop run

  const s = await vaultStats(page);
  expect(s).not.toBeNull();
  // The loop advanced many ticks and reports a plausible fps (the canvas hook
  // keeps these in refs, so reading them never triggered a React re-render).
  expect(s.ticks).toBeGreaterThan(10);
  expect(s.fps).toBeGreaterThan(0);
  expect(s.traps).toBe(0); // breakout does not trap
  expect(s.lastTrap).toBeNull();
});

test("M23: the renderer fallback is reported when the preferred backend is unavailable", async ({
  page,
}) => {
  await page.goto("/"); // auto backend
  await page.waitForTimeout(400);

  const be = await backendName(page);
  const fallbacks = await page.evaluate(() => window.__ts2vaultFallbacks || []);
  if (be !== "webgpu") {
    // The auto path could not use WebGPU (headless Chromium), so it must have
    // reported a fallback starting from webgpu before landing on `be`.
    expect(fallbacks.length).toBeGreaterThan(0);
    expect(fallbacks[0].from).toBe("webgpu");
  }
});

test("M23: recover() restarts the loop (ticks keep climbing after Reset)", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(400);

  const before = (await vaultStats(page)).ticks;
  await page.getByRole("button", { name: "Reset" }).click();
  await page.waitForTimeout(400);
  const after = (await vaultStats(page)).ticks;

  // recover() rebuilt the VM and the rAF loop kept running, so ticks advanced.
  expect(after).toBeGreaterThan(before);
});
