import { test, expect } from "@playwright/test";

// Drive the playground in a real browser: the compiler runs client-side on the
// user's source, the VM wasm is fetched and instantiated, and ticks run.

const pgState = (page) => page.evaluate(() => window.__ts2vaultPlayground.getState());

async function compileRun(page) {
  await page.getByRole("button", { name: /Compile & Run/ }).click();
}

test("boots with the first example and a source editor", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#src")).toBeVisible();
  // Boot populates the editor asynchronously (it awaits a possible shared-link
  // decode), so wait for the value rather than reading it once.
  await expect(page.locator("#src")).toHaveValue(/export function tick/);
  // Starts in the ready (not-yet-compiled) state.
  await expect(page.locator("#status")).toContainText(/Ready/i);
  const s = await pgState(page);
  expect(s.ticks).toBe(0);
});

test("compiles the Calculator example in-browser and computes outputs", async ({ page }) => {
  await page.goto("/");
  await compileRun(page);
  await expect(page.locator("#status")).toContainText(/compiled/i);
  const s = await pgState(page);
  expect(s.ticks).toBeGreaterThan(0);
  expect(s.trap).toBeNull();
  // initial a=6, b=7, divisor=3 -> sum 13, product 42, quotient 2.
  expect(s.slots.sum).toBe(13);
  expect(s.slots.product).toBe(42);
  expect(s.slots.quotient).toBe(2);
  // Q8 300.0 * 200.0 == 60000.0 == 15360000 — proves mulfp's 64-bit intermediate.
  expect(s.slots.bigMul).toBe(15360000);
});

test("the Counter example advances state across ticks", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Counter" }).click();
  await compileRun(page);
  const before = (await pgState(page)).slots.n;
  // Tick a few times via the Tick button.
  for (let i = 0; i < 5; i++) await page.getByRole("button", { name: "Tick ×1" }).click();
  const s = await pgState(page);
  expect(s.slots.n).toBe(before + 5);
  // Fibonacci grows.
  expect(s.slots.fib).toBeGreaterThan(1);
});

test("a draw() program paints the canvas", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Bouncing box" }).click();
  await compileRun(page);
  // Advance several frames so the box has moved.
  for (let i = 0; i < 8; i++) await page.getByRole("button", { name: "Tick ×1" }).click();
  const nonBg = await page.evaluate(() => {
    const c = document.querySelector("canvas");
    const scratch = document.createElement("canvas");
    scratch.width = c.width;
    scratch.height = c.height;
    const ctx = scratch.getContext("2d");
    ctx.drawImage(c, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 40 || d[i + 1] > 60 || d[i + 2] > 90) n++;
    return n;
  });
  expect(nonBg).toBeGreaterThan(100); // the box (and HUD number) are painted
});

test("a compile error shows a framed message and does not run", async ({ page }) => {
  await page.goto("/");
  // Break the source: an array literal is rejected by the subset.
  await page.locator("#src").fill(`let x: i32;\nexport function tick(): void { x = ; }`);
  await compileRun(page);
  await expect(page.locator("#status")).toContainText(/compile error/i);
  await expect(page.locator(".error-frame")).toBeVisible();
  const s = await pgState(page);
  expect(s.ticks).toBe(0); // nothing ran
});

test("built-ins and bitwise ops compute correctly (Clamp & bits)", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Clamp & bits" }).click();
  await compileRun(page);
  // Wait for compile+run to finish before reading state: compileRun only clicks
  // the button, and compile (fetch+instantiate wasm, then tick) is async, so a
  // one-shot pgState() can race ahead of it and read stale/zero slots — an
  // intermittent CI failure. Gate on the "compiled" status first, like the
  // Calculator test above.
  await expect(page.locator("#status")).toContainText(/compiled/i);
  const s = await pgState(page);
  // input=130 clamped to [0,100] == 100; abs(0-130)==130.
  expect(s.slots.clamped).toBe(100);
  expect(s.slots.absVal).toBe(130);
  // packed = (130<<8)|(0&0xFF) == 33280; hiByte == 130.
  expect(s.slots.packed).toBe(33280);
  expect(s.slots.hiByte).toBe(130);
});

test("fixed-point helpers (tofp/fromfp/lerp/avg) compute correctly", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Fixed-point helpers" }).click();
  await compileRun(page);
  await expect(page.locator("#status")).toContainText(/compiled/i);
  const s = await pgState(page);
  // intIn=37: tofp 37<<8 == 9472; fromfp rounds back to 37.
  expect(s.slots.asFixed).toBe(9472);
  expect(s.slots.backToInt).toBe(37);
  // lerp 10..20 at t=0.25 (Q8 64) == 12.5 == 3200 in Q8; fromfp rounds to 13.
  expect(s.slots.midQ8).toBe(3200);
  expect(s.slots.midInt).toBe(13);
  // avg(INT_MAX, INT_MAX) stays INT_MAX — the overflow-safe point.
  expect(s.slots.safeMean).toBe(2147483647);
});

test("isqrt (dedicated opcode) computes integer square roots, negatives clamp to 0", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Integer sqrt" }).click();
  await compileRun(page);
  await expect(page.locator("#status")).toContainText(/compiled/i);
  const s = await pgState(page);
  expect(s.trap).toBeNull(); // isqrt never traps, even on the negative input
  expect(s.slots.root).toBe(31); // isqrt(1000)
  expect(s.slots.exact).toBe(64); // isqrt(4096), a perfect square
  expect(s.slots.ofNegative).toBe(0); // isqrt(-5) clamps to 0
  expect(s.slots.ceilingRoot).toBe(46340); // isqrt(INT_MAX)
});

test("the Bytecode pane shows the current wire VERSION (not a stale literal)", async ({ page }) => {
  await page.goto("/");
  await compileRun(page);
  await expect(page.locator("#status")).toContainText(/compiled/i);
  // The displayed VERSION is imported from the compiler, so it tracks the real
  // wire format. It must be a positive integer and match the status line.
  await page.getByRole("button", { name: "Bytecode" }).click();
  const facts = await page.locator("#bytecode .facts").innerText();
  const m = facts.match(/bytecode VERSION\s*(\d+)/i);
  expect(m).not.toBeNull();
  const version = Number(m[1]);
  expect(Number.isInteger(version)).toBe(true);
  expect(version).toBeGreaterThanOrEqual(9); // ISQRT (M47) bumped it to 9
  // The status line reports the same VERSION the Bytecode pane shows.
  await expect(page.locator("#status")).toContainText(`VERSION ${version}`);
});

test("Share link encodes the source into the URL fragment and it round-trips", async ({ page }) => {
  await page.goto("/");
  const unique = `let shared_marker_42: i32;\nexport function tick(): void { shared_marker_42 = isqrt(2025); }`;
  await page.locator("#src").fill(unique);
  // Click Share: it writes the fragment into the address bar (clipboard may be
  // blocked in headless, but the address-bar reflection does not depend on it).
  await page.getByRole("button", { name: /Share link|Copied|address bar/ }).click();
  await expect(page).toHaveURL(/#.+/); // a non-empty fragment appeared
  const sharedUrl = page.url();
  expect(sharedUrl).toContain("#");

  // Open the shared URL fresh: the editor must restore the exact source.
  const page2 = await page.context().newPage();
  await page2.goto(sharedUrl);
  await expect(page2.locator("#src")).toHaveValue(unique);
  await expect(page2.locator("#status")).toContainText(/shared program/i);
  // And it actually compiles + runs: isqrt(2025) == 45.
  await page2.getByRole("button", { name: /Compile & Run/ }).click();
  await expect(page2.locator("#status")).toContainText(/compiled/i);
  const s = await page2.evaluate(() => window.__ts2vaultPlayground.getState());
  expect(s.slots.shared_marker_42).toBe(45);
  await page2.close();
});

test("a malformed share fragment falls back to the default example", async ({ page }) => {
  await page.goto("/#1@@@not-a-valid-token@@@");
  // Bad token -> null -> the first example loads, no crash, ready state.
  await expect(page.locator("#src")).toHaveValue(/export function tick/);
  await expect(page.locator("#status")).toContainText(/Ready/i);
});

test("the Protection pane shows the obfuscation report with the honest-limit caveat", async ({
  page,
}) => {
  await page.goto("/");
  await compileRun(page);
  await expect(page.locator("#status")).toContainText(/compiled/i);

  // Switch to the Protection tab and assert the report rendered from result.report.
  await page.getByRole("button", { name: "Protection" }).click();
  const pane = page.locator("#tab-protection");
  await expect(pane).toBeVisible();
  await expect(pane).toContainText(/real ops protected/i);
  await expect(pane).toContainText(/MBA substitutions/i);
  await expect(pane).toContainText(/handler fusion \(FUSE\)/i);
  await expect(pane).toContainText(/plaintext immediates surviving/i);
  // The honest-limit caveat MUST be present — the feature is honest by construction.
  await expect(pane).toContainText(/dynamic per-instruction tracing is NOT prevented/i);
  // It must NOT invent a de-obfuscation cost in time or money.
  await expect(pane).not.toContainText(/\$|hours to (crack|break)|unbreakable/i);
});
