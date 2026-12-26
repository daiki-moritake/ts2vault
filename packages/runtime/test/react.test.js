// The real React hooks against the real VM, mounted under jsdom the way apps
// mount them: inside StrictMode, more than once, twice on one page, with the
// lazy wasm source the Vite plugin emits. "One loop" is an exact statement here:
// the test owns requestAnimationFrame, so a second loop shows up as a second
// queued callback and as a second tick per frame.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compile } from "../../compiler/src/index.js";
import { withBrowser, logicOf, settle, WASM_BYTES } from "../test-support/dom.js";

const SCORE = `
  let answer: i32; let guess: i32; let score: i32; let divisor: i32; let quot: i32;
  export function tick(): void {
    score = answer === guess ? 100 : 0;
    quot = 10 / divisor;
  }
`;
const SCORE_INITIAL = { answer: 7, guess: 7, divisor: 1 };

const GAME = `
  let n: i32; let divisor: i32; let q: i32;
  export function tick(): void {
    n = n + 1;
    q = 100 / divisor;
    clear(0x000000ff);
    rect(n, 0, 4, 4, 0xffffffff);
  }
`;
const GAME_INITIAL = { divisor: 1 };

// react-dom reads navigator while it loads. Node.js has a global of that name only since 21,
// so without one in the test browser, everything below fails on Node.js 20 and nowhere else.
test("the test browser brings its own navigator", async () => {
  await withBrowser(({ window }) => assert.equal(globalThis.navigator, window.navigator));
});

// Imported once per process: React picks up the DOM when react-dom first loads.
let lib = null;
async function withReact(fn) {
  await withBrowser(async (env) => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    if (!lib) {
      const React = (await import("react")).default;
      const { createRoot } = await import("react-dom/client");
      lib = { React, createRoot, hooks: await import("../src/react.js") };
    }
    const { React, createRoot, hooks } = lib;
    const { act } = React;
    const h = React.createElement;
    const roots = [];
    // React runs effects when act() ends, so loading starts only then: wait for
    // it in a second act(), which also flushes the resulting state updates.
    const run = async (f) => {
      await act(async () => f());
      await act(() => settle());
    };
    const mount = async (element, { strict = false } = {}) => {
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      roots.push(root);
      const wrap = (el) => (strict ? h(React.StrictMode, null, el) : el);
      const render = (el) => run(() => root.render(wrap(el)));
      await render(element);
      return { host, render, unmount: () => act(async () => root.unmount()) };
    };
    try {
      await fn({ ...env, ...hooks, React, h, mount, run });
    } finally {
      for (const r of roots) await act(async () => r.unmount());
    }
  });
}

test("useVault becomes ready in StrictMode, after a remount and in two components at once", async () => {
  await withReact(async ({ h, mount, run, useVault, fetches }) => {
    const logic = logicOf(SCORE);
    const apis = {};
    const Grader = ({ id }) => {
      const v = (apis[id] = useVault(logic, { initial: SCORE_INITIAL }));
      return h("p", null, v.error ? `error: ${v.error.message}` : v.ready ? "ready" : "loading");
    };
    const both = h("div", null, h(Grader, { id: "a" }), h(Grader, { id: "b" }));

    const first = await mount(both, { strict: true });
    assert.equal(first.host.textContent, "readyready");
    await run(() => {
      apis.a.set("guess", 1);
      assert.equal(apis.a.tick(), "ok");
      assert.equal(apis.b.tick(), "ok");
    });
    assert.deepEqual([apis.a.state.score, apis.b.state.score], [0, 100], "separate VMs");

    await first.unmount();
    const second = await mount(both, { strict: true });
    assert.equal(second.host.textContent, "readyready");
    assert.equal(fetches.length, 1, "the wasm is downloaded once for all mounts");
  });
});

test("useVault: a promise of one Response survives StrictMode and a remount too", async () => {
  await withReact(async ({ h, mount, useVault }) => {
    const wasm = Promise.resolve(
      new Response(WASM_BYTES, { headers: { "content-type": "application/wasm" } }),
    );
    const logic = logicOf(SCORE, wasm);
    const C = () => h("p", null, String(useVault(logic).error ?? "fine"));
    for (let i = 0; i < 2; i++) {
      const m = await mount(h(C), { strict: true });
      assert.equal(m.host.textContent, "fine", `mount ${i + 1}`);
      await m.unmount();
    }
  });
});

test("useVault: recover() then tick(), and two ticks after a trap, act on current state", async () => {
  await withReact(async ({ h, mount, run, useVault }) => {
    const logic = logicOf(SCORE);
    const traps = [];
    let api;
    const C = () => {
      api = useVault(logic, { initial: SCORE_INITIAL, onTrap: (i) => traps.push(i.name) });
      return h("p", null, `${api.trap} ${api.state.score}`);
    };
    const { host } = await mount(h(C));

    await run(() => {
      api.set("divisor", 0);
      assert.equal(api.tick(), "div-by-zero");
      assert.equal(api.tick(), "div-by-zero");
    });
    assert.deepEqual(traps, ["div-by-zero"], "a trapped VM is not run again");
    assert.equal(host.textContent, "div-by-zero 0");

    await run(() => {
      // One event handler, as a Retry button would do it.
      assert.equal(api.recover({ ...SCORE_INITIAL, divisor: 2 }), "ok");
      assert.equal(api.tick(), "ok");
    });
    assert.equal(host.textContent, "null 100");
  });
});

test("useVault: a load failure reaches onError, and a later good module clears it", async () => {
  await withReact(async ({ h, mount, useVault }) => {
    const good = logicOf(SCORE);
    const bad = { ...good, module: good.module.slice(), seed: good.seed ^ 1 };
    const errors = [];
    const C = ({ logic }) => {
      const v = useVault(logic, { initial: SCORE_INITIAL, onError: (e) => errors.push(e) });
      return h("p", null, `${v.ready} ${v.error && "failed"}`);
    };
    const m = await mount(h(C, { logic: bad }));
    assert.equal(m.host.textContent, "false failed");
    assert.equal(errors.length, 1);
    await m.render(h(C, { logic: good }));
    assert.equal(m.host.textContent, "true null");
    await m.render(h(C, { logic: bad }));
    assert.equal(m.host.textContent, "false failed", "a failed reload is not still ready");
  });
});

// A component around useVaultCanvas that publishes the hook's result.
function gameOf({ h, useVaultCanvas }, logic, api, base = {}) {
  return function Game(props) {
    const { keyed, ...extra } = { width: 20, height: 10, initial: GAME_INITIAL, ...base, ...props };
    const v = (api.current = useVaultCanvas(logic, { backend: "2d", ...extra }));
    return h("canvas", { ref: v.canvasRef, key: keyed ? extra.backend : "c" });
  };
}

for (const [name, wasm] of [
  ["the plugin's lazy source", undefined],
  ["bytes", WASM_BYTES],
]) {
  test(`useVaultCanvas in StrictMode runs one loop on one backend (${name})`, async () => {
    await withReact(async (t) => {
      const { h, mount, run, raf, canvas } = t;
      const api = {};
      const Game = gameOf(t, logicOf(GAME, wasm), api);

      for (let round = 1; round <= 3; round++) {
        const m = await mount(h(Game), { strict: true });
        assert.equal(api.current.error, null);
        assert.equal(api.current.ready, true);
        assert.equal(canvas.created - canvas.destroyed, 1, "one live backend");
        assert.equal(raf.pending, 1, "one loop");
        const before = api.current.getStats().ticks;
        for (let i = 0; i < 10; i++) await run(raf.frame);
        assert.equal(api.current.getStats().ticks - before, 10, "one tick per frame");
        assert.equal(raf.pending, 1);

        await m.unmount();
        assert.equal(raf.pending, 0, "nothing is scheduled after unmount");
        assert.equal(canvas.created, canvas.destroyed, "every backend is destroyed");
        assert.equal(canvas.created, round, "and no mount created more than one");
      }
    });
  });
}

test("useVaultCanvas: two components on one logic object, each with its own loop and VM", async () => {
  await withReact(async (t) => {
    const { h, mount, run, raf, canvas } = t;
    const logic = logicOf(GAME);
    const a = {};
    const b = {};
    const A = gameOf(t, logic, a);
    const B = gameOf(t, logic, b, { loop: false });
    await mount(h("div", null, h(A), h(B)), { strict: true });
    assert.equal(canvas.created - canvas.destroyed, 2);
    assert.equal(raf.pending, 1, "only the one with loop: true is scheduled");
    for (let i = 0; i < 5; i++) await run(raf.frame);
    assert.equal(a.current.getStats().ticks, 6);
    assert.equal(b.current.getStats().ticks, 1);
    assert.deepEqual(
      [a.current.module.current.get("n"), b.current.module.current.get("n")],
      [6, 1],
    );
  });
});

test("useVaultCanvas: loop pauses and resumes, and recover() restarts after a trap", async () => {
  await withReact(async (t) => {
    const { h, mount, run, raf } = t;
    const api = {};
    const traps = [];
    const Game = gameOf(t, logicOf(GAME), api, { onTrap: (i) => traps.push(i.name) });
    const m = await mount(h(Game));
    const ticks = () => api.current.getStats().ticks;

    await m.render(h(Game, { loop: false }));
    const paused = ticks();
    await run(raf.frame);
    assert.equal(ticks(), paused);
    await run(() => assert.equal(api.current.tick(), "ok"));
    assert.equal(ticks(), paused + 1, "tick() advances by hand while paused");

    await m.render(h(Game, { loop: true }));
    await run(raf.frame);
    await run(raf.frame);
    assert.equal(ticks(), paused + 3, "resumed, still one loop");

    await run(() => {
      api.current.set("divisor", 0);
      raf.frame();
    });
    assert.equal(api.current.trap, "div-by-zero");
    assert.deepEqual(traps, ["div-by-zero"]);
    assert.equal(raf.pending, 0);
    await run(() => assert.equal(api.current.recover(), "ok"));
    assert.equal(api.current.trap, null);
    assert.equal(raf.pending, 1);
    await run(raf.frame);
    assert.equal(ticks(), paused + 4);
  });
});

// The other bindings pass the whole logic object on; these hooks take it apart.
test("both hooks show the .ts2 file in the frame of a trap", async () => {
  await withReact(async (t) => {
    const { h, mount, run, useVault } = t;
    const frames = [];
    const opts = { initial: {}, onTrap: (i) => frames.push(i.frame) }; // divisor stays 0
    const located = (source, file) => ({ ...logicOf(source), ...compile(source), file });

    const api = {};
    await mount(h(gameOf(t, located(GAME, "src/game.ts2"), api, opts)));
    const score = located(SCORE, "src/score.ts2");
    const Score = () => ((api.current = useVault(score, opts)), null);
    await mount(h(Score));
    await run(() => api.current.tick());
    assert.deepEqual(
      frames.map((f) => /at (.*:\d+):\d+$/.exec(f)?.[1]),
      ["src/game.ts2:5", "src/score.ts2:5"],
    );
  });
});

test("useVaultCanvas: a still picture stays painted, also after a resize", async () => {
  await withReact(async (t) => {
    const { h, mount, canvas } = t;
    const api = {};
    const Game = gameOf(t, logicOf(GAME), api, { loop: false });
    const m = await mount(h(Game));
    // A resize clears a canvas, so whatever comes last must be a paint.
    assert.equal(canvas.log.filter((x) => x === "resize").length, 1, "no redundant resize");
    assert.equal(canvas.log.at(-1), "paint");
    await m.render(h(Game, { width: 99 }));
    assert.equal(m.host.querySelector("canvas").width, 99);
    assert.equal(canvas.log.filter((x) => x === "resize").length, 2);
    assert.equal(canvas.log.at(-1), "paint");
    assert.equal(api.current.getStats().ticks, 1, "repainted without advancing the logic");
  });
});

test("useVaultCanvas: without width/height the canvas keeps the size of its markup", async () => {
  await withReact(async ({ h, mount, useVaultCanvas }) => {
    const logic = logicOf(GAME, WASM_BYTES);
    let api;
    const C = () => {
      api = useVaultCanvas(logic, { initial: GAME_INITIAL, backend: "2d" });
      return h("canvas", { ref: api.canvasRef, width: 64, height: 48 });
    };
    const { host } = await mount(h(C), { strict: true });
    // The size also survives if nothing ever paints, so make sure something did.
    assert.deepEqual([api.error, api.backendName], [null, "2d"]);
    const el = host.querySelector("canvas");
    assert.deepEqual([el.width, el.height], [64, 48]);
  });
});

test("useVaultCanvas: without width/height a later change of the markup's size is followed", async () => {
  await withReact(async ({ h, mount, window, canvas, useVaultCanvas }) => {
    const { devicePixelRatio } = window;
    window.devicePixelRatio = 2;
    try {
      const logic = logicOf(GAME);
      let api;
      const C = ({ width, fixed }) => {
        const options = { initial: GAME_INITIAL, backend: "2d", loop: false, width: fixed };
        api = useVaultCanvas(logic, options);
        return h("canvas", { ref: api.canvasRef, width, height: 48 });
      };
      const m = await mount(h(C, { width: 64 }), { strict: true });
      const el = m.host.querySelector("canvas");
      const size = () => [el.width, el.height, el.style.width, el.style.height];
      assert.deepEqual(size(), [128, 96, "64px", "48px"]);

      // The second one equals the current device-pixel width: the value stays the
      // same, but the write clears the canvas and resets its transform.
      for (const width of [100, 200, 64]) {
        canvas.log.length = 0;
        await m.render(h(C, { width }));
        assert.deepEqual(size(), [2 * width, 96, `${width}px`, "48px"]);
        assert.deepEqual([...new Set(canvas.log)], ["resize", "paint"], "scaled and repainted");
      }
      assert.equal(api.getStats().ticks, 1, "without advancing the logic");

      // An explicit size wins over the markup, and stays in force when that changes.
      await m.render(h(C, { width: 64, fixed: 30 }));
      await m.render(h(C, { width: 77, fixed: 30 }));
      assert.deepEqual(size(), [60, 96, "30px", "48px"]);
      assert.equal(canvas.log.at(-1), "paint");
    } finally {
      window.devicePixelRatio = devicePixelRatio;
    }
  });
});

test("useVaultCanvas: canvasRef can be combined with another ref by assigning or by calling it", async () => {
  await withReact(async ({ h, mount, raf, canvas, useVaultCanvas }) => {
    const logic = logicOf(GAME, WASM_BYTES);
    const ways = {
      assign: (ref, el) => (ref.current = el),
      call: (ref, el) => ref(el),
    };
    for (const [name, give] of Object.entries(ways)) {
      const mine = { current: null };
      let api;
      let renders = 0;
      const C = () => {
        renders++;
        api = useVaultCanvas(logic, {
          width: 20,
          height: 10,
          initial: GAME_INITIAL,
          backend: "2d",
        });
        // Inline, so React clears and sets it again whenever this renders.
        const both = (el) => {
          give(api.canvasRef, el);
          mine.current = el;
        };
        return h("canvas", { ref: both });
      };
      const m = await mount(h(C), { strict: true });
      const el = m.host.querySelector("canvas");
      assert.deepEqual([api.error, api.ready, api.backendName], [null, true, "2d"], name);
      assert.deepEqual([el.width, el.height], [20, 10]);
      assert.ok(api.canvasRef.current === el && mine.current === el, "both hold the element");
      assert.equal(raf.pending, 1);
      const { created } = canvas;
      const before = renders;
      await m.render(h(C, { again: true }));
      assert.equal(canvas.created, created, "a render does not start the renderer again");
      assert.ok(renders - before <= 4, `${renders - before} renders`);
      await m.unmount();
      assert.equal(raf.pending, 0);
      assert.equal(canvas.created, canvas.destroyed);
    }
  });
});

test("useVaultCanvas: a canvas rendered only once ready is picked up", async () => {
  await withReact(async ({ h, mount, raf, canvas, useVaultCanvas }) => {
    const logic = logicOf(GAME);
    let api;
    const C = () => {
      api = useVaultCanvas(logic, { width: 20, height: 10, initial: GAME_INITIAL, backend: "2d" });
      if (!api.ready) return h("p", null, "loading");
      return h("canvas", { ref: api.canvasRef });
    };
    const { host } = await mount(h(C), { strict: true });
    assert.equal(host.textContent, "");
    assert.equal(api.canvasRef.current, host.querySelector("canvas"));
    assert.equal(api.backendName, "2d");
    assert.equal(raf.pending, 1);
    assert.equal(canvas.created - canvas.destroyed, 1);
  });
});

test("useVaultCanvas: recover() after a renderer failure brings a canvas gated on ready back", async () => {
  await withReact(async ({ h, mount, run, raf, window, useVaultCanvas }) => {
    const { prototype } = window.HTMLCanvasElement;
    const { getContext } = prototype;
    const logic = logicOf(GAME);
    let api;
    const C = () => {
      api = useVaultCanvas(logic, { width: 20, height: 10, initial: GAME_INITIAL, backend: "2d" });
      if (!api.ready) return h("p", null, api.error ? "failed" : "loading");
      return h("canvas", { ref: api.canvasRef });
    };
    prototype.getContext = () => null;
    let m;
    try {
      m = await mount(h(C));
    } finally {
      prototype.getContext = getContext;
    }
    assert.equal(m.host.textContent, "failed");
    assert.match(api.error.message, /2d context unavailable/);

    await run(() => assert.equal(api.recover(), "ok"));
    assert.ok(m.host.querySelector("canvas"), "the app is asked to render a canvas again");
    assert.deepEqual([api.ready, api.error, api.backendName], [true, null, "2d"]);
    assert.equal(raf.pending, 1);
  });
});

test("useVaultCanvas: switching backend works with a new canvas and explains itself without", async () => {
  await withReact(async (t) => {
    const { h, mount, run, raf } = t;
    const logic = logicOf(GAME);
    const api = {};
    const Game = gameOf(t, logic, api);

    const keyed = await mount(h(Game, { keyed: true, backend: "webgl" }));
    assert.equal(api.current.backendName, "webgl");
    await run(raf.frame);
    await keyed.render(h(Game, { keyed: true, backend: "2d" }));
    assert.equal(api.current.error, null);
    assert.equal(api.current.backendName, "2d");
    assert.equal(api.current.module.current.get("n"), 2, "the logic keeps its state");
    assert.equal(raf.pending, 1);
    await keyed.unmount();

    const errors = [];
    const onError = (e) => errors.push(e);
    const same = await mount(h(Game, { backend: "webgl", onError }));
    await same.render(h(Game, { backend: "2d", onError }));
    assert.match(
      api.current.error.message,
      /already used with the "webgl" renderer.*key=\{backend\}/s,
    );
    assert.deepEqual(errors, [api.current.error]);
    assert.equal(api.current.ready, false);
    assert.equal(api.current.backendName, null);
    assert.equal(raf.pending, 0);
  });
});
