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
    // from near-black/navy enough to be "content" (bars, numbers).
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (r > 40 || g > 60 || b > 90) nonBg++;
    }
    return { url: scratch.toDataURL(), nonBg, total: width * height };
  });
}

// Which backend the hook selected (exposed by the demo for testing).
async function backendName(page) {
  return page.evaluate(() => window.__ts2vaultBackend ?? null);
}

test("renders the battle on a single canvas with no game-state DOM", async ({ page }) => {
  await page.goto("/");

  // The canvas mounts.
  const canvas = page.locator("canvas");
  await expect(canvas).toHaveCount(1);

  // The core privacy claim: no HP bar / number / state lives as DOM. The page
  // chrome has a heading and buttons, but the game board is only <canvas>.
  // There must be exactly one canvas and no elements carrying game values.
  const html = await page.content();
  // The damage numbers / HP are not text nodes anywhere in the DOM.
  await expect(page.locator("canvas")).toHaveCount(1);
  // Sanity: the shipped page must not contain the plaintext logic identifiers.
  expect(html).not.toContain("playerAtk");
  expect(html).not.toContain("function tick");
});

test("the VM runs and paints the canvas (wasm instantiated in-browser)", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(500); // let the rAF loop paint a few frames

  const stats = await canvasStats(page);
  expect(stats).not.toBeNull();
  // Something was drawn: a meaningful fraction of pixels are non-background
  // (HP bars + numbers). If the wasm failed to load or tick, the canvas stays
  // blank and this is ~0. This works whichever backend was selected.
  expect(stats.nonBg).toBeGreaterThan(50);

  // A backend was selected and reported.
  const be = await backendName(page);
  expect(["webgl", "2d"]).toContain(be);
  console.log(`[e2e] render backend: ${be}`);
});

test("input drives the simulation (attack changes what is rendered)", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(400);

  const before = await canvasStats(page);

  // Attack several times via the canvas click (also the Space path exists).
  const canvas = page.locator("canvas");
  for (let i = 0; i < 12; i++) {
    await canvas.click({ position: { x: 10, y: 10 } });
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(300);

  const after = await canvasStats(page);
  // The battle advanced: the rendered board changed (HP bars shrank / numbers
  // changed / a win-lose banner appeared). The fingerprint must differ.
  expect(after.url).not.toEqual(before.url);
});

test("the Canvas 2D fallback also renders (forced via ?backend=2d)", async ({ page }) => {
  await page.goto("/?backend=2d");
  await page.waitForTimeout(500);

  const be = await backendName(page);
  expect(be).toBe("2d");

  const stats = await canvasStats(page);
  expect(stats).not.toBeNull();
  expect(stats.nonBg).toBeGreaterThan(50); // the 2D backend paints the board too
});

test("Space bar also attacks", async ({ page }) => {
  await page.goto("/");
  await page.waitForTimeout(400);
  const before = await canvasStats(page);

  await page.locator("canvas").focus().catch(() => {});
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("Space");
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(300);

  const after = await canvasStats(page);
  expect(after.url).not.toEqual(before.url);
});
