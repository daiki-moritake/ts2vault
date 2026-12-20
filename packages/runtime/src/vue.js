// Vue 3 binding for ts2vault (Composition API).
//
// Mirrors the React binding: Vue is the thin view layer and never sees game
// logic — only the state slots the VM exposes over linear memory. `useVault`
// loads a module and gives you a reactive `state` plus a `tick` you call;
// `useVaultCanvas` runs a requestAnimationFrame loop that ticks the VM and
// paints its draw commands to a <canvas>, with no per-frame reactive churn.
//
// `vue` is an OPTIONAL peer dependency: it is imported here, so this entry point
// is only pulled in by apps that import "@ts2vault/runtime/vue". The core logic
// lives in binding-shared.js (shared with the other framework bindings).

import { ref, shallowRef, onMounted, onUnmounted } from "vue";
import { loadVm } from "./index.js";
import { createBackend } from "./backends/index.js";
import { normalize, VaultController } from "./binding-shared.js";

/**
 * Load a logic module and expose its state as a reactive ref plus a `tick`.
 * Call `tick()` yourself (e.g. on an event or an interval) — this composable
 * does not loop. For real-time rendering use `useVaultCanvas`.
 *
 * @param {object} logic  the @ts2vault/vite plugin's logic object, OR a legacy
 *   options object (module/seed/globalIndex/wasm + initial).
 * @param {{ initial?: Record<string,number>,
 *           onTrap?: (info: object) => void,
 *           onError?: (err: Error) => void }} [extra]
 * @returns {{
 *   ready: import('vue').Ref<boolean>,
 *   error: import('vue').Ref<Error|null>,
 *   trap: import('vue').Ref<string|null>,
 *   state: import('vue').Ref<Record<string, number> | number[]>,
 *   tick: () => string,
 *   set: (name: string, v: number) => void,
 *   recover: (initial?: Record<string,number>) => string,
 *   getStats: () => { ticks: number, traps: number, lastTrap: object|null, fps: number },
 * }}
 */
export function useVault(logic, extra) {
  const opts = normalize(logic, extra);
  const ready = ref(false);
  const error = ref(null);
  const trap = ref(null);
  const state = shallowRef(opts.globalIndex ? {} : []);
  let ctl = null;

  const sync = () => {
    if (ctl) {
      state.value = ctl.snapshot();
      trap.value = ctl.trap;
    }
  };

  onMounted(async () => {
    try {
      const vm = await loadVm(opts.wasm);
      ctl = new VaultController(vm, opts, {
        onTrap: (info) => opts.onTrap?.(info),
        onError: (e) => {
          error.value = e;
          opts.onError?.(e);
        },
        onTick: sync,
      });
      sync();
      ready.value = true;
    } catch (e) {
      error.value = e;
    }
  });

  const tick = () => (ctl ? ctl.tick() : "no-module");
  const set = (name, v) => {
    if (ctl) {
      ctl.set(name, v);
      sync();
    }
  };
  const recover = (init) => {
    if (!ctl) return "no-module";
    const r = ctl.recover(init);
    sync();
    return r;
  };
  const getStats = () => (ctl ? ctl.getStats() : { ticks: 0, traps: 0, lastTrap: null, fps: 0 });

  return { ready, error, trap, state, tick, set, recover, getStats };
}

/**
 * Canvas-driven variant: bind the returned `canvasRef` to a <canvas> via
 * `ref="..."` (template ref). A requestAnimationFrame loop ticks the VM and
 * paints its draw commands through a pluggable backend ("auto" | "webgpu" |
 * "webgl" | "2d"). On a trap the loop stops and `trap` is set; `recover()`
 * rebuilds and restarts it.
 *
 * @param {object} logic  the plugin's logic object, OR a legacy options object.
 * @param {{ width?: number, height?: number,
 *           initial?: Record<string,number>, loop?: boolean,
 *           backend?: "auto"|"webgpu"|"webgl"|"2d",
 *           onTrap?: (info: object) => void, onError?: (err: Error) => void,
 *           onBackendFallback?: (info: { from: string, to: string, error: Error }) => void }} [extra]
 * @returns {{ ready, error, trap, backendName, canvasRef, set, recover, getStats }}
 */
export function useVaultCanvas(logic, extra) {
  const opts = normalize(logic, extra);
  const { width, height, loop = true, backend = "auto" } = opts;
  const ready = ref(false);
  const error = ref(null);
  const trap = ref(null);
  const backendName = ref(null);
  const canvasRef = ref(null);

  let ctl = null;
  let be = null;
  let alive = false;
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
      error.value = e;
      opts.onError?.(e);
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
      trap.value = r;
    }
  };

  onMounted(async () => {
    alive = true;
    try {
      const vm = await loadVm(opts.wasm);
      if (!alive || !canvasRef.value) return;
      ctl = new VaultController(vm, opts, {
        onTrap: (info) => opts.onTrap?.(info),
        onError: (e) => {
          error.value = e;
          opts.onError?.(e);
        },
      });
      be = await createBackend(canvasRef.value, {
        prefer: backend,
        onFallback: (info) => opts.onBackendFallback?.(info),
      });
      if (!alive) {
        be.destroy();
        be = null;
        return;
      }
      const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
      be.resize(width, height, dpr);
      backendName.value = be.name;
      ready.value = true;
      frame();
    } catch (e) {
      if (alive) error.value = e;
    }
  });

  onUnmounted(() => {
    alive = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (be) {
      be.destroy();
      be = null;
    }
  });

  const set = (name, v) => {
    if (ctl) ctl.set(name, v);
  };
  const recover = (init) => {
    if (!ctl) return "no-module";
    ctl.recover(init);
    fps.last = 0;
    fps.ema = 0;
    trap.value = null;
    if (alive && !raf && loop) frame();
    return "ok";
  };
  const getStats = () => (ctl ? ctl.getStats() : { ticks: 0, traps: 0, lastTrap: null, fps: 0 });

  return { ready, error, trap, backendName, canvasRef, set, recover, getStats };
}
