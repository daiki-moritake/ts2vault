// The Vue and Svelte bindings under the same conditions as the React ones (see
// react.test.js): mounted repeatedly and side by side, with the lazy wasm source
// the Vite plugin emits, against the real VM. Plus the shared canvas driver with
// a slow backend, the case none of the frameworks can force on its own.

import { test } from "node:test";
import assert from "node:assert/strict";
import { withBrowser, logicOf, settle, WASM_BYTES, freshUrl } from "../test-support/dom.js";
import { createCanvasDriver } from "../src/canvas-driver.js";
import { createVault, vaultCanvas } from "../src/svelte.js";

const GAME = `
  let n: i32; let divisor: i32; let q: i32;
  export function tick(): void {
    n = n + 1;
    q = 100 / divisor;
    clear(0x000000ff);
    rect(n, 0, 4, 4, 0xffffffff);
  }
`;
const initial = { divisor: 1 };
const frames = async (raf, n) => {
  for (let i = 0; i < n; i++) raf.frame();
  await settle(2);
};

// ---- Vue ---------------------------------------------------------------------

async function withVue(fn) {
  await withBrowser(async (env) => {
    const vue = await import("vue");
    const hooks = await import("../src/vue.js");
    const mount = async (setup) => {
      const app = vue.createApp({ setup });
      const host = document.body.appendChild(document.createElement("div"));
      app.mount(host);
      await settle();
      return { host, unmount: () => app.unmount() };
    };
    await fn({ ...env, ...hooks, vue, mount });
  });
}

test("Vue useVault: ready on every mount, and two components do not share state", async () => {
  await withVue(async ({ vue, mount, useVault, fetches }) => {
    const logic = logicOf(GAME);
    for (let round = 0; round < 2; round++) {
      const apis = [];
      const One = { setup: () => (apis.push(useVault(logic, { initial })), () => vue.h("i")) };
      const m = await mount(() => () => [vue.h(One), vue.h(One)]);
      const [a, b] = apis;
      assert.deepEqual([a.error.value, b.error.value], [null, null]);
      assert.deepEqual([a.ready.value, b.ready.value], [true, true]);
      a.tick();
      a.tick();
      b.tick();
      assert.deepEqual([a.state.value.n, b.state.value.n], [2, 1]);
      const { ticks, lastSteps, peakSteps, stepLimit } = a.getStats();
      assert.equal(ticks, 2);
      assert.ok(0 < lastSteps && lastSteps <= peakSteps && peakSteps < stepLimit);
      m.unmount();
    }
    assert.equal(fetches.length, 1);
  });
});

test("Vue useVault: unmounting while the wasm is loading ends there", async () => {
  await withVue(async ({ vue, useVault }) => {
    const errors = [];
    const logic = { ...logicOf(GAME), seed: 1 }; // cannot load
    let api;
    const app = vue.createApp({
      setup() {
        api = useVault(logic, { onError: (e) => errors.push(e) });
        return () => vue.h("i");
      },
    });
    app.mount(document.createElement("div"));
    app.unmount();
    await settle();
    assert.deepEqual([api.error.value, errors], [null, []]);
  });
});

test("Vue useVaultCanvas: one loop and one backend per mount, none after unmount", async () => {
  await withVue(async ({ vue, mount, useVaultCanvas, raf, canvas }) => {
    const logic = logicOf(GAME);
    for (let round = 1; round <= 3; round++) {
      let api;
      const m = await mount(() => {
        api = useVaultCanvas(logic, { width: 20, height: 10, initial, backend: "2d" });
        return () => vue.h("canvas", { ref: api.canvasRef });
      });
      assert.equal(api.error.value, null);
      assert.equal(raf.pending, 1);
      const before = api.getStats().ticks;
      await frames(raf, 5);
      assert.equal(api.getStats().ticks - before, 5);
      m.unmount();
      assert.equal(raf.pending, 0);
      assert.deepEqual([canvas.created, canvas.destroyed], [round, round]);
    }
  });
});

test("Vue useVaultCanvas: size and loop follow refs, a late canvas is picked up", async () => {
  await withVue(async ({ vue, mount, useVaultCanvas, raf, canvas }) => {
    const width = vue.ref(10);
    const props = vue.reactive({ paused: false });
    let api;
    const m = await mount(() => {
      api = useVaultCanvas(logicOf(GAME), {
        width,
        height: () => width.value * 2,
        loop: () => !props.paused,
        initial,
        backend: "2d",
      });
      // The gated pattern: no canvas until the logic is ready.
      return () => (api.ready.value ? vue.h("canvas", { ref: api.canvasRef }) : "loading");
    });
    const el = m.host.querySelector("canvas");
    assert.equal(api.backendName.value, "2d");
    assert.deepEqual([el.width, el.height], [10, 20]);

    width.value = 99;
    await vue.nextTick();
    assert.deepEqual([el.width, el.height], [99, 198]);
    assert.equal(canvas.log.at(-1), "paint");
    api.resize(30, 40);
    assert.deepEqual([el.width, el.height], [30, 40]);

    props.paused = true;
    await vue.nextTick();
    assert.equal(raf.pending, 0);
    assert.deepEqual([el.width, el.height], [30, 40], "pausing leaves the size alone");
    const before = api.getStats().ticks;
    assert.equal(api.tick(), "ok");
    assert.equal(api.getStats().ticks, before + 1);
    props.paused = false;
    await vue.nextTick();
    assert.equal(raf.pending, 1);
    assert.deepEqual([el.width, el.height], [30, 40]);
    width.value = 12;
    await vue.nextTick();
    assert.deepEqual([el.width, el.height], [12, 24], "a new configured size applies again");
    m.unmount();
  });
});

test("Vue: load failures reach onError, and `trap` never holds a non-trap", async () => {
  await withVue(async ({ vue, mount, useVault, useVaultCanvas, raf }) => {
    const errors = [];
    const onError = (e) => errors.push(e.message);
    const bad = { ...logicOf(GAME), seed: 1 };
    await mount(() => {
      useVault(bad, { onError });
      const c = useVaultCanvas(bad, { onError, width: 1, height: 1, backend: "2d" });
      return () => vue.h("canvas", { ref: c.canvasRef });
    });
    assert.equal(errors.length, 2);
    for (const e of errors) assert.match(e, /failed to load/);

    let api;
    await mount(() => {
      api = useVaultCanvas(logicOf(GAME), { width: 1, height: 1, initial, backend: "2d", onError });
      return () => vue.h("canvas", { ref: api.canvasRef });
    });
    const { Canvas2DBackend } = await import("../src/backends/canvas2d.js");
    const { render } = Canvas2DBackend.prototype;
    Canvas2DBackend.prototype.render = () => {
      throw new Error("draw failed");
    };
    try {
      await frames(raf, 1);
    } finally {
      Canvas2DBackend.prototype.render = render;
    }
    assert.equal(api.error.value.message, "draw failed");
    assert.equal(api.trap.value, null);
    assert.equal(errors.at(-1), "draw failed");
    api.recover();
    assert.equal(api.error.value, null);
    assert.equal(raf.pending, 1);
  });
});

// ---- Svelte ------------------------------------------------------------------

const viewOf = (vault) => {
  let v;
  vault.subscribe((x) => (v = x))();
  return v;
};

test("Svelte createVault: every store gets its own VM; load failures reach onError", async () => {
  await withBrowser(async ({ fetches }) => {
    const logic = logicOf(GAME);
    const a = createVault(logic, { initial });
    const b = createVault(logic, { initial });
    await settle();
    const c = createVault(logic, { initial });
    await settle();
    a.tick();
    a.tick();
    b.tick();
    assert.deepEqual(
      [a, b, c].map((v) => viewOf(v).state.n),
      [2, 1, 0],
    );
    assert.deepEqual(
      [a, b, c].map((v) => viewOf(v).error),
      [null, null, null],
    );
    assert.equal(fetches.length, 1);

    const errors = [];
    const bad = createVault({ ...logic, seed: 1 }, { onError: (e) => errors.push(e) });
    await settle();
    assert.equal(errors.length, 1);
    assert.equal(viewOf(bad).error, errors[0]);
  });
});

test("Svelte createVault on a server stays empty and requests nothing", async () => {
  const requested = [];
  const { fetch } = globalThis;
  globalThis.fetch = async (url) => (requested.push(url), new Response("", { status: 404 }));
  const errors = [];
  try {
    const logic = logicOf(GAME, () => (requested.push("source"), freshUrl()));
    const vault = createVault(logic, { onError: (e) => errors.push(e) });
    await settle();
    assert.deepEqual(viewOf(vault), { ready: false, error: null, trap: null, state: {} });
    assert.equal(vault.tick(), "no-module");
    assert.deepEqual([requested, errors], [[], []]);
  } finally {
    globalThis.fetch = fetch;
  }
});

test("Svelte createVault loads in a web worker, which has a location but no window", async () => {
  const own = (k) => Object.getOwnPropertyDescriptor(globalThis, k);
  const saved = { fetch: own("fetch"), location: own("location") };
  const requested = [];
  const define = (k, value) =>
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  define("location", { href: "https://app.test/assets/worker.js" });
  define("fetch", async (url) => {
    requested.push(url);
    return new Response(WASM_BYTES, { headers: { "content-type": "application/wasm" } });
  });
  try {
    assert.equal(typeof window, "undefined");
    const vault = createVault(
      logicOf(GAME, () => "vm-in-worker.wasm"),
      { initial },
    );
    await settle();
    assert.deepEqual([viewOf(vault).ready, viewOf(vault).error], [true, null]);
    assert.equal(vault.tick(), "ok");
    assert.deepEqual(requested, ["https://app.test/assets/vm-in-worker.wasm"]);
  } finally {
    for (const [k, d] of Object.entries(saved)) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  }
});

test("Svelte vaultCanvas: remounts, updates in place, and reports a trap once", async () => {
  await withBrowser(async ({ raf, canvas }) => {
    const logic = logicOf(GAME);
    for (let round = 1; round <= 3; round++) {
      const el = document.createElement("canvas");
      let handle;
      const traps = [];
      const params = {
        logic,
        width: 10,
        height: 10,
        initial,
        backend: "2d",
        onReady: (h) => (handle = h),
        onTrap: (i) => traps.push(i.name),
      };
      const action = vaultCanvas(el, params);
      await settle();
      assert.equal(raf.pending, 1);
      await frames(raf, 4);
      assert.equal(handle.getStats().ticks, 5);

      action.update({ ...params, width: 99 });
      assert.equal(el.width, 99);
      handle.resize(50, 10);
      assert.equal(el.width, 50);
      action.update({ ...params, width: 99, loop: false });
      assert.equal(raf.pending, 0);
      assert.equal(el.width, 50, "pausing leaves the size alone");
      assert.equal(handle.tick(), "ok");
      assert.equal(handle.getStats().ticks, 6, "an update does not restart the logic");
      action.update(params);
      assert.equal(raf.pending, 1);
      assert.equal(el.width, 10, "a new configured size applies again");
      // An app may also change the object it passed and pass that again.
      params.height = 33;
      action.update(params);
      assert.equal(el.height, 33);

      handle.set("divisor", 0);
      await frames(raf, 1);
      assert.deepEqual(traps, ["div-by-zero"]);
      handle.recover();
      assert.equal(raf.pending, 1);

      // New logic (a hot update) starts over on the same canvas.
      const old = handle;
      action.update({ ...params, logic: logicOf(GAME) });
      await settle();
      assert.notEqual(handle, old);
      assert.equal(raf.pending, 1);

      action.destroy();
      assert.equal(raf.pending, 0);
      assert.deepEqual([canvas.created, canvas.destroyed], [2 * round, 2 * round]);
    }
  });
});

test("Svelte vaultCanvas: after a failed draw only recover() starts the loop again", async () => {
  await withBrowser(async ({ raf }) => {
    const { Canvas2DBackend } = await import("../src/backends/canvas2d.js");
    const { render } = Canvas2DBackend.prototype;
    const errors = [];
    let handle;
    const params = {
      logic: logicOf(GAME),
      width: 10,
      height: 10,
      initial,
      backend: "2d",
      onReady: (h) => (handle = h),
      onError: (e) => errors.push(e.message),
    };
    const action = vaultCanvas(document.createElement("canvas"), params);
    await settle();
    Canvas2DBackend.prototype.render = () => {
      throw new Error("draw failed");
    };
    try {
      await frames(raf, 1);
      assert.deepEqual(errors, ["draw failed"]);
      const { ticks } = handle.getStats();
      for (const change of [{}, { onTrap() {} }, { loop: false }, { loop: true }]) {
        action.update({ ...params, ...change });
        assert.equal(raf.pending, 0);
        await frames(raf, 1);
      }
      assert.deepEqual(errors, ["draw failed"], "reported once");
      assert.equal(handle.getStats().ticks, ticks);
    } finally {
      Canvas2DBackend.prototype.render = render;
    }
    assert.equal(handle.recover(), "ok");
    assert.equal(raf.pending, 1);
    action.destroy();
  });
});

test("Svelte vaultCanvas: without onError a failure is logged, and a thrown error is no trap", async (t) => {
  await withBrowser(async ({ raf }) => {
    const logged = t.mock.method(console, "error", () => {});
    const logic = logicOf(GAME);
    const base = { logic, width: 1, height: 1, initial, backend: "2d" };
    vaultCanvas(document.createElement("canvas"), { ...base, logic: { ...logic, seed: 1 } });
    await settle();
    assert.equal(logged.mock.callCount(), 1);
    assert.match(String(logged.mock.calls[0].arguments[0]), /failed to load/);

    // A JS error inside tick() (here: the VM's memory is gone) is an error, not
    // a trap; onTrap must not be called, least of all with null.
    const vm = await WebAssembly.instantiate(await WebAssembly.compile(WASM_BYTES), {});
    const { f: _, ...rest } = vm.exports;
    const traps = [];
    const errors = [];
    const broken = t.mock.method(WebAssembly, "instantiate", async () => ({
      exports: {
        ...rest,
        f() {
          throw new Error("vm gone");
        },
      },
    }));
    const action = vaultCanvas(document.createElement("canvas"), {
      ...base,
      onTrap: (i) => traps.push(i),
      onError: (e) => errors.push(e.message),
    });
    await settle();
    broken.mock.restore();
    assert.deepEqual([traps, errors], [[], ["vm gone"]]);
    assert.equal(raf.pending, 0);
    action.destroy();
  });
});

// ---- The shared driver -------------------------------------------------------

test("driver: a slow backend of a torn-down mount never overlaps its successor", async () => {
  await withBrowser(async ({ raf }) => {
    const el = document.createElement("canvas");
    const events = [];
    let id = 0;
    const slow = async () => {
      const me = ++id;
      events.push(`create ${me}`);
      await settle(5);
      return {
        name: "slow",
        resize() {},
        render() {},
        destroy: () => events.push(`destroy ${me}`),
      };
    };
    const start = () => {
      const d = createCanvasDriver({ ...logicOf(GAME), initial, width: 1, height: 1 }, {}, slow);
      d.attach(el);
      return d;
    };
    const first = start();
    for (let i = 0; i < 100 && events.length === 0; i++) await settle(1);
    first.destroy(); // while its backend is still being created
    const second = start();
    await settle(30);
    assert.deepEqual(events, ["create 1", "destroy 1", "create 2"]);
    assert.equal(raf.pending, 1);
    second.destroy();
    assert.deepEqual(events.at(-1), "destroy 2");
    assert.equal(raf.pending, 0);
  });
});

test("driver: recover() called from onReady does not start a second loop", async () => {
  await withBrowser(async ({ raf }) => {
    const el = document.createElement("canvas");
    const action = vaultCanvas(el, {
      logic: logicOf(GAME),
      width: 1,
      height: 1,
      backend: "2d",
      onReady: (h) => h.recover(initial),
    });
    await settle();
    assert.equal(raf.pending, 1);
    action.destroy();
  });
});
