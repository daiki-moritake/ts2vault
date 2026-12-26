// A browser may take the drawing context away at any time. The picture has to come
// back without the app doing anything, and the logic has to keep its state.

import { expect } from "@playwright/test";
import { compile } from "../../compiler/src/index.js";
import { skipUnless, skipWithoutGpu, test } from "../test-support/page.js";

const PROGRAM = `
let n: i32;
export function tick(): void {
  n = n + 1;
  clear(0x204060ff);
  rect(10, 10, 20 * n, 20, 0xff8000ff);
}
`;

/** Mount a canvas like the framework bindings do, and tick once. */
async function mount(page, backend) {
  const { module, seed, nonce, globalIndex } = compile(PROGRAM, { srcMap: false });
  const logic = { module: [...module], seed, nonce, globalIndex: [...globalIndex] };
  await page.evaluate(
    async ({ backend, logic }) => {
      const { createCanvasDriver } = await import("/src/canvas-driver.js");
      const test = (window.test = { events: [], devices: [] });

      // The device of the WebGPU renderer, for the test to destroy.
      const { requestDevice } = globalThis.GPUAdapter?.prototype ?? {};
      if (requestDevice)
        GPUAdapter.prototype.requestDevice = async function (...args) {
          const device = await requestDevice.apply(this, args);
          test.devices.push(device);
          return device;
        };

      test.canvas = document.body.appendChild(document.createElement("canvas"));
      await new Promise((ready) => {
        test.driver = createCanvasDriver(
          {
            ...logic,
            module: new Uint8Array(logic.module),
            globalIndex: new Map(logic.globalIndex),
            wasm: "/vm.wasm",
            width: 120,
            height: 40,
            loop: false,
            backend,
          },
          {
            attached: (name) => (test.events.push(`attached ${name}`), ready()),
            change: (view) => ((test.view = view), test.changed?.()),
            error: (e) => test.events.push(`error ${e.message}`),
          },
        );
        test.driver.attach(test.canvas);
      });
    },
    { backend, logic },
  );
}

const LOSE = {
  // Browsers offer no way to lose a 2d context. This leaves it as a loss does: empty,
  // and without the state it had.
  "2d": () => window.test.canvas.getContext("2d").reset(),
  webgl: async () => {
    const { canvas } = window.test;
    const lost = new Promise((done) =>
      canvas.addEventListener("webglcontextlost", done, { once: true }),
    );
    window.test.loss = canvas.getContext("webgl2").getExtension("WEBGL_lose_context");
    window.test.loss.loseContext();
    await lost;
  },
  webgpu: () => window.test.devices.at(-1).destroy(),
};
/** What the browser does by itself some time later. A WebGPU device never returns. */
const GIVE_BACK = {
  "2d": () => window.test.canvas.dispatchEvent(new Event("contextrestored")),
  webgl: async () => {
    const rebuilt = new Promise((done) => (window.test.changed = done));
    window.test.loss.restoreContext();
    await rebuilt;
  },
};

test.use({ deviceScaleFactor: 2 }); // the 2d context has a transform to lose

for (const backend of ["2d", "webgl", "webgpu"]) {
  test(`${backend}: the picture returns after the context was lost`, async ({
    page,
    browserName,
  }) => {
    if (backend === "webgpu")
      skipUnless(!(await skipWithoutGpu(page)), "a software adapter may not show a canvas");
    await mount(page, backend);
    const canvas = page.locator("canvas");
    const look = async () => (await canvas.screenshot()).toString("base64");
    const state = () =>
      page.evaluate(() => {
        const { driver, view, events } = window.test;
        const { ticks } = driver.getStats();
        return { ticks, n: driver.module.get("n"), ready: view.ready, error: view.error, events };
      });
    const same = { n: 1, ticks: 1, ready: true, error: null, events: [`attached ${backend}`] };
    const picture = await look();
    expect(await state()).toEqual(same);

    // Twice, because the replacement has to be watched as well.
    for (let i = 0; i < 2; i++) {
      await page.evaluate(LOSE[backend]);
      if (GIVE_BACK[backend]) {
        // WebKit goes on showing the last picture of a WebGL context it took away.
        if (backend !== "webgl" || browserName !== "webkit")
          await expect.poll(look, "the picture is gone").not.toBe(picture);
        await page.evaluate(GIVE_BACK[backend]);
      }
      await expect.poll(look).toBe(picture);
      expect(await state()).toEqual(same); // the still picture, not a new tick
    }

    // And it is a working renderer, not only a repainted picture.
    await page.evaluate(() => window.test.driver.tick());
    await expect.poll(look).not.toBe(picture);
    expect((await state()).n).toBe(2);
  });
}
