// When a lost renderer cannot be replaced: how often the driver tries, what the app
// is told, and how it goes on from there. (e2e/context-loss.spec.js has real losses.)

import { test } from "node:test";
import assert from "node:assert/strict";
import { withBrowser, logicOf, settle } from "../test-support/dom.js";
import { createCanvasDriver } from "../src/canvas-driver.js";

const GAME = "let n: i32;\nexport function tick(): void { n = n + 1; clear(n); }\n";

/**
 * A driver on renderers the test controls, and a clock it moves by hand.
 * `broken` is what the next createBackend() calls throw.
 */
async function withRenderers(t, { backend = "webgl" } = {}, fn) {
  await withBrowser(async ({ window, raf }) => {
    const made = [];
    const asked = [];
    const events = [];
    const broken = [];
    const create = async (canvas, { prefer }) => {
      asked.push(prefer);
      if (broken.length) throw broken.shift();
      let lose;
      const renderer = {
        name: "webgl",
        painted: 0,
        destroyed: 0,
        lost: new Promise((resolve) => (lose = resolve)),
        resize() {},
        render: () => void renderer.painted++,
        destroy: () => void renderer.destroyed++,
      };
      made.push(Object.assign(renderer, { lose }));
      return renderer;
    };
    const on = {
      attached: (name) => events.push(`attached ${name}`),
      error: (e) => events.push(e),
      change: (view) => (env.view = view),
    };
    const env = { made, asked, events, broken, window, raf, view: null };
    env.driver = createCanvasDriver({ ...logicOf(GAME), width: 1, height: 1, backend }, on, create);
    env.driver.attach(document.createElement("canvas"));
    await settle();
    // Only now, because loading a module takes real time.
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const idle = async () => {
      for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    };
    env.wait = async (ms) => {
      await idle(); // for what has just happened to set its timers
      t.mock.timers.tick(ms);
      await idle();
    };
    try {
      await fn(env);
    } finally {
      env.driver.destroy();
      t.mock.timers.reset();
    }
  });
}

test("a lost renderer is replaced once, by the same kind, and the loop goes on", async (t) => {
  await withRenderers(
    t,
    { backend: "auto" },
    async ({ driver, made, asked, events, raf, wait }) => {
      raf.frame();
      const { ticks } = driver.getStats();
      made[0].lose(new Error("lost"));
      await wait(0);
      assert.equal(made.length, 2);
      assert.deepEqual([made[0].destroyed, made[1].destroyed], [1, 0]);
      // "auto" might now choose a kind that this canvas would refuse.
      assert.deepEqual(asked, ["auto", "webgl"]);
      assert.equal(made[1].painted, 1, "the last picture, before any tick");
      assert.equal(driver.getStats().ticks, ticks);
      assert.equal(raf.pending, 1);
      raf.frame();
      assert.equal(driver.getStats().ticks, ticks + 1);
      assert.deepEqual(events, ["attached webgl"], "neither an error nor a second start");
    },
  );
});

test("a renderer that cannot be replaced is given up after four attempts", async (t) => {
  await withRenderers(t, {}, async (env) => {
    const { driver, made, asked, broken, events, raf, wait } = env;
    const last = new Error("no adapter");
    broken.push(new Error("a"), new Error("b"), new Error("c"), last);
    made[0].lose(new Error("lost"));
    for (let i = 0; i < 4; i++) await wait(5000);
    assert.equal(asked.length, 1 + 4);
    const [, error, ...more] = events;
    assert.deepEqual(more, []);
    assert.match(error.message, /"webgl" renderer was lost and could not .* in 4 attempts/);
    assert.equal(error.cause, last);
    assert.equal(env.view.error, error);
    assert.equal(env.view.ready, false);
    assert.equal(raf.pending, 0);
    await wait(120_000);
    assert.equal(asked.length, 5, "and that is the end of it");

    // Until the app asks for it.
    assert.equal(driver.recover(), "ok");
    await wait(0);
    assert.equal(env.view.error, null);
    assert.equal(env.view.ready, true);
    assert.equal(raf.pending, 1);
  });
});

test("a renderer lost again and again is given up, but not one lost now and then", async (t) => {
  await withRenderers(t, {}, async ({ made, events, wait }) => {
    for (let i = 0; i < 10; i++) {
      made.at(-1).lose(new Error("lost"));
      await wait(60_000);
    }
    assert.equal(made.length, 11);
    assert.equal(events.length, 1);

    // A GPU that crashes on this very picture looks like this.
    for (let i = 0; i < 10; i++) {
      made.at(-1).lose(new Error("lost"));
      await wait(4000);
    }
    assert.equal(made.length, 11 + 4);
    assert.equal(events.length, 2);
    assert.match(events[1].message, /renderer was lost/);
  });
});

test("while the browser keeps a context, the app is told once, and it may still return", async (t) => {
  await withRenderers(t, {}, async (env) => {
    const { made, asked, events, window, wait } = env;
    let giveBack;
    const loss = new Error("lost");
    loss.restored = new Promise((resolve) => (giveBack = resolve));
    let hidden = true;
    Object.defineProperty(window.document, "hidden", { configurable: true, get: () => hidden });
    t.after(() => delete window.document.hidden);

    made[0].lose(loss);
    await wait(0);
    for (let i = 0; i < 60; i++) await wait(1000);
    assert.equal(asked.length, 1, "nothing to build on yet");
    assert.equal(events.length, 1, "a page in the background is not worth an error");
    hidden = false;
    for (let i = 0; i < 60; i++) await wait(1000);
    assert.equal(events.length, 2);
    assert.match(events[1].message, /taken the "webgl" context away and not given it back/);
    assert.equal(events[1].cause, loss);

    giveBack();
    await wait(0);
    assert.equal(made.length, 2);
    assert.equal(env.view.error, null);
    assert.equal(env.view.ready, true);
    assert.equal(events.length, 2);
  });
});

test("nothing is built for a canvas that is gone", async (t) => {
  await withRenderers(t, {}, async ({ driver, made, asked, events, wait }) => {
    let giveBack;
    const loss = new Error("lost");
    loss.restored = new Promise((resolve) => (giveBack = resolve));
    made[0].lose(loss);
    await wait(0);
    driver.destroy();
    giveBack();
    await wait(60_000);
    assert.equal(asked.length, 1);
    assert.equal(events.length, 1);
  });
});
