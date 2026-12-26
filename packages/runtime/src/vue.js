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
// lives in binding-shared.js and canvas-driver.js (shared with the other
// framework bindings).

import { ref, shallowRef, unref, watch, onMounted, onUnmounted } from "vue";
import { loadVm } from "./index.js";
import { createCanvasDriver } from "./canvas-driver.js";
import { normalize, VaultController } from "./binding-shared.js";

const NO_STATS = { ticks: 0, traps: 0, lastTrap: null, fps: 0 };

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
 *   `onError` is called if the module fails to load or a tick throws a JS error;
 *   `error` is set as well.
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
  let alive = false;
  let ctl = null;

  const sync = () => {
    if (ctl) {
      state.value = ctl.snapshot();
      trap.value = ctl.trap;
    }
  };
  const fail = (e) => {
    error.value = e;
    opts.onError?.(e);
  };

  onMounted(async () => {
    alive = true;
    try {
      const vm = await loadVm(opts.wasm);
      if (!alive) return;
      ctl = new VaultController(vm, opts, {
        onTrap: (info) => opts.onTrap?.(info),
        onError: fail,
        onTick: sync,
      });
      sync();
      ready.value = true;
    } catch (e) {
      if (alive) fail(e);
    }
  });
  onUnmounted(() => {
    alive = false;
    ctl = null;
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
    error.value = null;
    sync();
    return r;
  };
  const getStats = () => (ctl ? ctl.getStats() : { ...NO_STATS });

  return { ready, error, trap, state, tick, set, recover, getStats };
}

/**
 * Canvas-driven variant: bind the returned `canvasRef` to a <canvas> via
 * `ref="..."` (template ref). A requestAnimationFrame loop ticks the VM and
 * paints its draw commands through a pluggable backend ("auto" | "webgpu" |
 * "webgl" | "2d"). On a trap the loop stops and `trap` is set; `recover()`
 * rebuilds and restarts it.
 *
 * `width`, `height` and `loop` may be refs or getters (or `extra` may be a
 * reactive object); changing them resizes or pauses in place, without resetting
 * the logic. `resize(width, height)` does the same by hand, and holds until
 * `width` or `height` changes. While `loop` is false, `tick()` advances and paints
 * one step. `backend` is read once, when the component mounts.
 *
 * `ready` becomes true once the first frame can be painted, or, if no <canvas>
 * is rendered yet, as soon as the logic is loaded.
 *
 * @param {object} logic  the plugin's logic object, OR a legacy options object.
 * @param {{ width?: any, height?: any,
 *           initial?: Record<string,number>, loop?: any,
 *           backend?: "auto"|"webgpu"|"webgl"|"2d",
 *           onTrap?: (info: object) => void, onError?: (err: Error) => void,
 *           onBackendFallback?: (info: { from: string, to: string, error: Error }) => void }} [extra]
 *   `width`/`height` default to the canvas element's own width/height.
 * @returns {{ ready, error, trap, backendName, canvasRef, tick, set, recover, resize, getStats }}
 */
export function useVaultCanvas(logic, extra) {
  const ready = ref(false);
  const error = ref(null);
  const trap = ref(null);
  const backendName = ref(null);
  const canvasRef = shallowRef(null);
  let driver = null;

  const read = (v) => (typeof v === "function" ? v() : unref(v));
  // Read again on every use, so that refs, getters and reactive props are both
  // current and tracked by the watchers below.
  const live = {
    width: () => read(normalize(logic, extra).width),
    height: () => read(normalize(logic, extra).height),
    loop: () => read(normalize(logic, extra).loop) ?? true,
  };

  onMounted(() => {
    const opts = normalize(logic, extra);
    driver = createCanvasDriver(
      { ...opts, width: live.width(), height: live.height(), loop: live.loop() },
      {
        change: (v) => {
          ready.value = v.ready;
          error.value = v.error;
          trap.value = v.trap;
          backendName.value = v.backendName;
        },
        trap: (info) => opts.onTrap?.(info),
        error: (e) => opts.onError?.(e),
        fallback: (info) => opts.onBackendFallback?.(info),
      },
    );
    driver.attach(canvasRef.value);
  });
  // The canvas may be rendered later than the component, or be replaced (v-if).
  watch(canvasRef, (el) => driver?.attach(el), { flush: "post" });
  // Apart, so that pausing does not undo a resize() made by hand.
  watch([live.width, live.height], ([width, height]) => driver?.resize(width, height));
  watch(live.loop, (loop) => driver?.setLoop(loop));
  onUnmounted(() => {
    driver?.destroy();
    driver = null;
  });

  const tick = () => (driver ? driver.tick() : "no-module");
  const set = (name, v) => driver?.set(name, v);
  const recover = (init) => (driver ? driver.recover(init) : "no-module");
  const resize = (width, height) => driver?.resize(width, height);
  const getStats = () => (driver ? driver.getStats() : { ...NO_STATS });

  return { ready, error, trap, backendName, canvasRef, tick, set, recover, resize, getStats };
}
