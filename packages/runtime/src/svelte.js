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
//     const vault = createVault(logic, { initial: { answer: 42 } });
//     // $vault is { ready, error, trap, state, tick, set, recover, getStats }
//   </script>
//   <button on:click={() => { vault.set("guess", 42); vault.tick(); }}>grade</button>
//   <p>score: {$vault.state.score ?? 0}</p>
//
// For real-time canvas rendering, use the `vaultCanvas` action:
//   <canvas use:vaultCanvas={{ logic, width: 320, height: 180, initial }}></canvas>

import { loadVm } from "./index.js";
import { createBackend } from "./backends/index.js";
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
 * @param {object} logic  the @ts2vault/vite plugin's logic object, OR a legacy
 *   options object (module/seed/globalIndex/wasm + initial).
 * @param {{ initial?: Record<string,number>,
 *           onTrap?: (info: object) => void,
 *           onError?: (err: Error) => void }} [extra]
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

  loadVm(opts.wasm)
    .then((vm) => {
      ctl = new VaultController(vm, opts, {
        onTrap: (info) => opts.onTrap?.(info),
        onError: (e) => {
          view.error = e;
          opts.onError?.(e);
          push();
        },
        onTick: push,
      });
      view.ready = true;
      push();
    })
    .catch((e) => {
      view.error = e;
      push();
    });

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
 * `onReady({ set, recover, getStats, backendName })`, `onTrap`, `onError`, and
 * `onBackendFallback`, since a Svelte action can't return reactive values.
 *
 * @param {HTMLCanvasElement} node
 * @param {object} params  { logic, width?, height?, initial?, loop?, backend?,
 *   onReady?, onTrap?, onError?, onBackendFallback? }
 * @returns {{ destroy: () => void }}
 */
export function vaultCanvas(node, params) {
  const opts = normalize(params.logic, params);
  const { width, height, loop = true, backend = "auto" } = opts;

  let ctl = null;
  let be = null;
  let alive = true;
  let raf = 0;
  const fps = { last: 0, ema: 0 };

  const frame = () => {
    if (!alive || !ctl || !be) return;
    let r;
    try {
      r = ctl.tick();
      if (r === "ok") be.render(ctl.drawCommands());
    } catch (e) {
      raf = 0;
      params.onError?.(e);
      return;
    }
    if (r === "ok") {
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (fps.last) {
        const dt = now - fps.last;
        if (dt > 0) {
          const inst = 1000 / dt;
          fps.ema = fps.ema ? fps.ema * 0.9 + inst * 0.1 : inst;
          ctl.stats.fps = Math.round(fps.ema);
        }
      }
      fps.last = now;
      if (loop) raf = requestAnimationFrame(frame);
    } else {
      raf = 0;
      params.onTrap?.(ctl.stats.lastTrap);
    }
  };

  (async () => {
    try {
      const vm = await loadVm(opts.wasm);
      if (!alive) return;
      ctl = new VaultController(vm, opts, {
        onTrap: (info) => params.onTrap?.(info),
        onError: (e) => params.onError?.(e),
      });
      be = await createBackend(node, {
        prefer: backend,
        onFallback: (info) => params.onBackendFallback?.(info),
      });
      if (!alive) {
        be.destroy();
        be = null;
        return;
      }
      const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
      be.resize(width, height, dpr);
      params.onReady?.({
        backendName: be.name,
        set: (name, v) => ctl && ctl.set(name, v),
        recover: (init) => {
          if (!ctl) return "no-module";
          ctl.recover(init);
          fps.last = 0;
          fps.ema = 0;
          if (alive && !raf && loop) frame();
          return "ok";
        },
        getStats: () => (ctl ? ctl.getStats() : { ticks: 0, traps: 0, lastTrap: null, fps: 0 }),
      });
      frame();
    } catch (e) {
      if (alive) params.onError?.(e);
    }
  })();

  return {
    destroy() {
      alive = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      if (be) {
        be.destroy();
        be = null;
      }
    },
  };
}
