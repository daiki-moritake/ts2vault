import { test, expect } from "@playwright/test";

// The dev server, because only there does React.StrictMode (see src/main.jsx)
// mount every component twice. The production bundle the other tests use never
// does, so it cannot show a module that loads only once, or a second loop.

test("StrictMode's double mount loads once more, and still runs one loop", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await page.waitForFunction(() => window.__ts2vaultStats?.().ticks > 5);

  // Count animation frames next to ticks: one loop makes one tick per frame,
  // whatever the frame rate of this machine is.
  const { ticks, frames } = await page.evaluate(
    () =>
      new Promise((done) => {
        const before = window.__ts2vaultStats().ticks;
        let frames = 0;
        const count = () => {
          if (++frames < 60) return requestAnimationFrame(count);
          done({ frames, ticks: window.__ts2vaultStats().ticks - before });
        };
        requestAnimationFrame(count);
      }),
  );
  expect(ticks).toBeGreaterThan(frames * 0.8);
  expect(ticks).toBeLessThan(frames * 1.2);

  await expect(page.getByText("load error")).toHaveCount(0);
  expect(errors).toEqual([]);
});
