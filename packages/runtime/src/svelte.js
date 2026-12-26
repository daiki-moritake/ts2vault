// Svelte binding for ts2vault.
//
// Svelte's reactive primitive is the "store contract" (an object with a
// `subscribe(fn)` that calls `fn` with the current value immediately and on
// every change, returning an unsubscribe). This binding implements that
// contract by hand, so it works across Svelte 3/4/5 WITHOUT importing `svelte`
// at all — there is no version-specific runes/store API in the dependency path.
// `svelte` is therefore an optional peer only in the sense that this entry point
// is meant for Svelte apps; nothing here imports it.
//
// Usage:
//   <script>
//     import { createVault, vaultCanvas } from "@ts2vault/runtime/svelte";
//     import logic from "./score.ts2?vault";
//     const vault = createVault(logic); // no secrets in `initial`: it is in the bundle
//     // $vault is { ready, error, trap, state, tick, set, recover, getStats }
//   </script>
//   <button on:click={() => { vault.set("guess", 42); vault.tick(); }}>grade</button>
//   <p>score: {$vault.state.score ?? 0}</p>
//
// For real-time canvas rendering, use the `vaultCanvas` action:
//   <canvas use:vaultCanvas={{ logic, width: 320, height: 180, initial }}></canvas>

import { loadVm } from "./index.js";
import { createCanvasDriver } from "./canvas-driver.js";
import { normalize, VaultController } from "./binding-shared.js";

// A minimal writable "store value": a readable store contract plus a setter.
function makeStore(initial) {
  let value = initial;
  const subs = new Set();
  return {
    subscribe(run) {
      subs.add(run);
      run(value);
      return () => subs.delete(run);
    },
    set(v) {
      value = v;
      for (const run of subs) run(value);
    },
    get() {
      return value;
    },
  };
}

/**
 * Create a Svelte store whose value is the vault's reactive view. Use it with
 * Svelte's `$` auto-subscription (`$vault.state`, `$vault.ready`, …). The
 * returned object is BOTH the store (it has `subscribe`) and carries the
 * imperative methods `tick`/`set`/`recover`/`getStats`, so you can call
 * `vault.set(...)` directly in an event handler.
 *
 * During server-side rendering the store stays at its initial, not-ready view:
 * the VM runs in the browser, so nothing is fetched on the server. In a web
 * worker it loads. (For a build that needs Vite's `worker: { format: "es" }`: in
 * the default format the URL of the wasm cannot be computed there, and `error`
 * says "document is not defined".)
 *
 * @param {object} logic  the @ts2vault/vite plugin's logic object, OR a legacy
 *   options object (module/seed/globalIndex/wasm + initial).
 * @param {{ initial?: Record<string,number>,
 *           onTrap?: (info: object) => void,
 *           onError?: (err: Error) => void }} [extra]
 *   `onError` is called if the module fails to load or a tick throws a JS error;
 *   the view's `error` is set as well.
 * @returns {{
 *   subscribe: (run: (v: object) => void) => (() => void),
 *   tick: () => string,
 *   set: (name: string, v: number) => void,
 *   recover: (initial?: Record<string,number>) => string,
 *   getStats: () => object,
 * }}
 */
export function createVault(logic, extra) {
  const opts = normalize(logic, extra);
  let ctl = null;

  const view = {
    ready: false,
    error: null,
    trap: null,
    state: opts.globalIndex ? {} : [],
  };
  const store = makeStore({ ...view });

  const push = () => {
    if (ctl) {
      view.state = ctl.snapshot();
      view.trap = ctl.trap;
    }
    store.set({ ...view });
  };

  const fail = (e) => {
    view.error = e;
    opts.onError?.(e);
    push();
  };

  // A Svelte component's script also runs on the server. There a source that
  // still has to be fetched has no address to be relative to, and the result would
  // be thrown away with the request. (Not a test for `window`: a web worker has
  // none, but it has a location and can load the VM.)
  const { wasm } = opts;
  const wouldFetch = typeof wasm === "function" || typeof wasm === "string" || wasm instanceof URL;
  const inBrowser = typeof document !== "undefined" || typeof location !== "undefined";
  if (inBrowser || !wouldFetch) {
    loadVm(wasm)
      .then((vm) => {
        ctl = new VaultController(vm, opts, {
          onTrap: (info) => opts.onTrap?.(info),
          onError: fail,
          onTick: push,
        });
        view.ready = true;
        push();
      })
      .catch(fail);
  }

  return {
    subscribe: store.subscribe,
    tick: () => (ctl ? ctl.tick() : "no-module"),
    set: (name, v) => {
      if (ctl) {
        ctl.set(name, v);
        push();
      }
    },
    recover: (init) => {
      if (!ctl) return "no-module";
      const r = ctl.recover(init);
      view.error = null;
      push();
      return r;
    },
    getStats: () => (ctl ? ctl.getStats() : { ticks: 0, traps: 0, lastTrap: null, fps: 0 }),
  };
}

/**
 * Svelte action for a real-time canvas. Apply to a <canvas>:
 *
 *   <canvas use:vaultCanvas={{ logic, width, height, initial, onTrap }}></canvas>
 *
 * A requestAnimationFrame loop ticks the VM and paints its draw commands through
 * a pluggable backend ("auto" | "webgpu" | "webgl" | "2d"). The action cleans up
 * the loop and backend on destroy. The params object may also carry callbacks
 * `onReady({ set, tick, recover, resize, getStats, backendName })`, `onTrap`,
 * `onError`, and `onBackendFallback`, since a Svelte action can't return reactive
 * values. Without an `onError`, errors go to console.error.
 *
 * When the params change, `width`, `height`, `loop` and the callbacks are applied
 * in place, without resetting the logic. A size set with `resize()` holds until
 * `width` or `height` changes. A different `logic` starts over (and
 * calls `onReady` again). A different `backend` needs a new <canvas>, because a
 * canvas keeps its first context type: wrap it in `{#key backend}`.
 *
 * @param {HTMLCanvasElement} node
 * @param {object} params  { logic, width?, height?, initial?, loop?, backend?,
 *   onReady?, onTrap?, onError?, onBackendFallback? }
 *   `width`/`height` default to the canvas element's own width/height.
 * @returns {{ update: (params: object) => void, destroy: () => void }}
 */
export function vaultCanvas(node, params) {
  let driver = null;
  // What the driver was last told. Kept apart from `params`, because an app that
  // changes its params object in place passes the same object to update().
  let applied = null;

  const start = () => {
    const opts = normalize(params.logic, params);
    applied = { module: opts.module, width: opts.width, height: opts.height };
    const mine = createCanvasDriver(opts, {
      attached: (backendName) =>
        params.onReady?.({
          backendName,
          tick: mine.tick,
          set: mine.set,
          recover: mine.recover,
          resize: mine.resize,
          getStats: mine.getStats,
        }),
      trap: (info) => params.onTrap?.(info),
      error: (e) => {
        // An action has nowhere to show an error, so an unhandled one must at
        // least not vanish behind an empty canvas.
        if (params.onError) params.onError(e);
        else console.error(e);
      },
      fallback: (info) => params.onBackendFallback?.(info),
    });
    driver = mine;
    driver.attach(node);
  };
  start();

  return {
    update(next) {
      params = next;
      const opts = normalize(params.logic, params);
      const { module, width, height, loop = true, backend = "auto" } = opts;
      if (module !== applied.module) {
        driver.destroy();
        start();
        return;
      }
      if (width !== applied.width || height !== applied.height) {
        applied = { module, width, height };
        driver.resize(width, height);
      }
      driver.setLoop(loop);
      driver.attach(node, backend);
    },
    destroy() {
      driver.destroy();
    },
  };
}
