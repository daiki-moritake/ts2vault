// React binding for ts2vault.
//
// React is kept as the thin view layer. It never sees game logic — only the
// state slots the VM exposes over linear memory. `useVault` loads a module and
// gives you a snapshot of state plus a `tick` that advances the VM and
// re-renders.
//
// This file imports React lazily via the caller's React (peer dependency) to
// avoid bundling a second copy.

import { useEffect, useRef, useState, useCallback } from "react";
import { loadVm } from "./index.js";
import { createCanvasDriver } from "./canvas-driver.js";
import { normalize, VaultController } from "./binding-shared.js";

// Both hooks accept the single `logic` object the @ts2vault/vite plugin emits
// (which carries module/seed/globalIndex/wasm together), with per-call extras
// (initial, width, height, loop) as an optional second argument:
//
//     import logic from "./game.ts2?vault";
//     const vm = useVault(logic, { initial });
//     const vm = useVaultCanvas(logic, { width, height, initial });
//
// The legacy single-object form `useVault({ wasm, module, seed, ... })` still
// works: `normalize` (from binding-shared) detects which shape it was given.
// `wasm` may be anything loadVm accepts. The VM handling itself (VaultController
// and the canvas driver) is shared with the Vue/Svelte bindings so all three
// behave identically.
//
// Everything a mount creates belongs to ONE run of its effect and is torn down
// by that run's cleanup. React may run an effect, clean it up and run it again
// (StrictMode does so on every development mount), and a run whose wasm arrives
// after its cleanup must not touch the state of the run that replaced it.

const NO_STATS = { ticks: 0, traps: 0, lastTrap: null, fps: 0 };

/**
 * @param {object} logic  the plugin's logic object (module/seed/globalIndex/
 *   wasm), OR a legacy options object with those plus initial.
 * @param {{ initial?: Record<string,number>,
 *           onTrap?: (info: object) => void,
 *           onError?: (err: Error) => void }} [extra]
 *   `onTrap` (M23) is called once when a tick traps, with the structured
 *   classification (`recoverable`, `kind`, `message`); `onError` is called if
 *   the module fails to load, or if a tick throws a JS error (not a VM trap).
 *   Both also set `error` instead of letting the exception escape.
 * @returns {{
 *   ready: boolean,
 *   error: Error|null,
 *   trap: string|null,
 *   state: Record<string, number> | number[],
 *   tick: () => string,
 *   set: (name: string, v: number) => void,
 *   recover: (initial?: Record<string,number>) => string,
 *   getStats: () => { ticks: number, traps: number, lastTrap: object|null, fps: number },
 * }}
 *   `trap` is null while the VM is healthy and the trap name (e.g.
 *   "step-limit", "div-by-zero") once a tick trapped — the VM does not advance
 *   after a trap. `recover(initial?)` rebuilds a fresh VM from the same module,
 *   reseeds slots (the given `initial`, else the hook's current `initial`),
 *   clears the trap and any error, and returns "ok" or a trap name. This lets an
 *   app show a message and offer "restart" instead of silently freezing. It takes
 *   effect at once, so `recover(); tick();` in one event handler works.
 *   `getStats()` returns cumulative observability counters without triggering a
 *   re-render.
 */
export function useVault(logic, extra) {
  const {
    wasm,
    module,
    seed,
    globalIndex,
    srcMap,
    file,
    initial,
    nonce = 0,
    onTrap,
    onError,
  } = normalize(logic, extra);
  const [idle] = useState(() => ({
    ready: false,
    error: null,
    trap: null,
    state: globalIndex ? {} : [],
  }));
  const [view, setView] = useState(idle);
  const ctlRef = useRef(null);
  // Latest callbacks in a ref so changing them doesn't reload the module.
  const cbRef = useRef({ onTrap, onError });
  cbRef.current = { onTrap, onError };
  // Latest `initial` in a ref so recover() with no argument reseeds from the
  // CURRENT initial (not the one captured on first render), while still letting
  // a caller override per call via recover(init).
  const initialRef = useRef(initial);
  initialRef.current = initial;

  useEffect(() => {
    let alive = true;
    const fail = (error, patch) => {
      setView((v) => ({ ...v, ...patch, error }));
      cbRef.current.onError?.(error);
    };
    setView(idle);
    (async () => {
      try {
        const vm = await loadVm(wasm);
        if (!alive) return;
        const ctl = new VaultController(
          vm,
          { module, seed, globalIndex, nonce, srcMap, file, initial: initialRef.current },
          {
            onTrap: (info) => cbRef.current.onTrap?.(info),
            onError: (e) => fail(e),
            onTick: (c) => setView((v) => ({ ...v, trap: c.trap, state: c.snapshot() })),
          },
        );
        ctlRef.current = ctl;
        setView({ ready: true, error: null, trap: null, state: ctl.snapshot() });
      } catch (e) {
        if (alive) fail(e, { ready: false });
      }
    })();
    return () => {
      alive = false;
      ctlRef.current = null;
    };
    // Reload the VM when any input that changes the decrypted/parsed module or
    // its slot map changes: `module`, `seed`, `nonce` (all three feed the VM's
    // decrypt+load), and `globalIndex` (the name->slot map). The plugin emits
    // all four from one virtual module, so in practice they co-vary with
    // `module`; listing them makes that correct even for a hand-built legacy
    // options object that mutates one without the others. `wasm`, `srcMap` and `file`
    // are intentionally omitted: they travel with `module`, and a caller that
    // writes `wasm: () => url` inline must not reload on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [module, seed, nonce, globalIndex]);

  const tick = useCallback(() => (ctlRef.current ? ctlRef.current.tick() : "no-module"), []);

  const set = useCallback((name, v) => {
    const ctl = ctlRef.current;
    if (!ctl) return;
    ctl.set(name, v);
    setView((prev) => ({ ...prev, state: ctl.snapshot() }));
  }, []);

  const recover = useCallback((init) => {
    const ctl = ctlRef.current;
    if (!ctl) return "no-module";
    const r = ctl.recover(init ?? initialRef.current);
    setView((v) => ({ ...v, error: null }));
    return r;
  }, []);

  const getStats = useCallback(
    () => (ctlRef.current ? ctlRef.current.getStats() : { ...NO_STATS }),
    [],
  );

  return { ...view, tick, set, recover, getStats };
}

// A ref that works both ways: React calls it when the <canvas> appears or goes
// away (so the hook notices a canvas that is rendered later than the hook, or
// replaced), and `canvasRef.current` still holds the element for the app. An app
// that combines two refs often assigns `canvasRef.current` itself, as it would
// with a ref object, so assigning has to have the same effect as calling.
function makeCanvasRef(onChange) {
  let current = null;
  const ref = (el) => {
    current = el;
    onChange(el);
  };
  return Object.defineProperty(ref, "current", { get: () => current, set: ref, enumerable: true });
}

const NO_VIEW = { ready: false, error: null, trap: null, backendName: null };

/**
 * Canvas-driven variant: React is reduced to a container that mounts one
 * <canvas>. A requestAnimationFrame loop ticks the VM and paints its emitted
 * draw commands — so no game content (HP bars, numbers, state) ever exists as
 * DOM, and there are no per-frame React re-renders.
 *
 * Rendering goes through a pluggable backend (`backend` option): "auto"
 * (default) prefers WebGPU, then GPU-batched WebGL2, then Canvas 2D; "webgpu",
 * "webgl" or "2d" force one. All backends paint the same picture. The chosen
 * one is reported as `backendName`. A canvas keeps its first context type, so to
 * switch renderer render a new canvas along with it: `<canvas key={backend}
 * ref={canvasRef}>`. The logic keeps its state across the switch.
 *
 * On a trap the rAF loop STOPS (it does not keep hammering a dead VM every
 * frame) and `trap` is set to the trap name. `recover(initial?)` rebuilds a
 * fresh VM from the same module, reseeds slots, clears the trap and restarts
 * the loop — so an app can paint a "game over / restart" overlay and resume.
 *
 * `loop: false` pauses the loop and `loop: true` resumes it. While paused,
 * `tick()` advances and paints one step.
 *
 * `ready` becomes true once the first frame can be painted. If no <canvas> is
 * rendered yet it becomes true as soon as the logic is loaded, and painting
 * starts when the canvas appears.
 *
 * @param {object} logic  the plugin's logic object, OR a legacy options object.
 * @param {{ width?: number, height?: number,
 *           initial?: Record<string,number>, loop?: boolean,
 *           backend?: "auto"|"webgpu"|"webgl"|"2d",
 *           onTrap?: (info: object) => void,
 *           onError?: (err: Error) => void,
 *           onBackendFallback?: (info: { from: string, to: string, error: Error }) => void }} [extra]
 *   `width`/`height` default to the canvas element's own width/height.
 *   `onTrap`/`onError` mirror useVault's. `onBackendFallback` (M23) fires when
 *   the "auto" renderer path falls back (e.g. WebGPU unavailable -> WebGL).
 * @returns {{ ready, error, trap, canvasRef, tick, set, recover, backendName, module,
 *             getStats: () => { ticks, traps, lastTrap, fps } }}
 */
export function useVaultCanvas(logic, extra) {
  const {
    wasm,
    module,
    seed,
    globalIndex,
    srcMap,
    file,
    width,
    height,
    initial,
    loop = true,
    backend = "auto",
    nonce = 0,
    onTrap,
    onError,
    onBackendFallback,
  } = normalize(logic, extra);
  const [view, setView] = useState(NO_VIEW);
  const [canvas, setCanvas] = useState(null);
  const [canvasRef] = useState(() => makeCanvasRef(setCanvas));
  const driverRef = useRef(null);
  const modRef = useRef(null);
  const cbRef = useRef({ onTrap, onError, onBackendFallback });
  cbRef.current = { onTrap, onError, onBackendFallback };
  // Latest values in a ref: `initial` so recover() with no argument reseeds from
  // the CURRENT one, the others so a reloaded module starts with them.
  const nowRef = useRef({ initial, width, height, loop });
  nowRef.current = { initial, width, height, loop };

  useEffect(() => {
    setView(NO_VIEW);
    const driver = createCanvasDriver(
      { wasm, module, seed, globalIndex, nonce, srcMap, file, backend, ...nowRef.current },
      {
        change: (v) => {
          modRef.current = driver.module;
          setView(v);
        },
        trap: (info) => cbRef.current.onTrap?.(info),
        error: (e) => cbRef.current.onError?.(e),
        fallback: (info) => cbRef.current.onBackendFallback?.(info),
      },
    );
    driverRef.current = driver;
    return () => {
      driver.destroy();
      driverRef.current = null;
      modRef.current = null;
    };
    // Rebuild the VM when any input that changes the decrypted module
    // (`module`/`seed`/`nonce`) or its slot map (`globalIndex`) changes, and
    // nothing else: size and `loop` are applied in place by the effects below,
    // `initial` is recover()'s job, and `wasm`/`srcMap`/`file` travel with `module`.
    // `backend` is handled with the canvas, because it needs a new one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [module, seed, nonce, globalIndex]);

  // Attach the canvas. Runs after the effect above, so a rebuilt driver gets the
  // canvas too, and again whenever the element or the renderer changes.
  useEffect(() => {
    const driver = driverRef.current;
    driver?.attach(canvas, backend);
    return () => driver?.attach(null);
  }, [canvas, backend, module, seed, nonce, globalIndex]);

  // A pure resize or pause must not touch the VM's state.
  useEffect(() => {
    driverRef.current?.resize(width, height);
  }, [width, height]);
  useEffect(() => {
    driverRef.current?.setLoop(loop);
  }, [loop]);

  const tick = useCallback(() => (driverRef.current ? driverRef.current.tick() : "no-module"), []);
  const set = useCallback((name, v) => driverRef.current?.set(name, v), []);
  const recover = useCallback(
    (init) => driverRef.current?.recover(init ?? nowRef.current.initial) ?? "no-module",
    [],
  );
  const getStats = useCallback(
    () => (driverRef.current ? driverRef.current.getStats() : { ...NO_STATS }),
    [],
  );

  return { ...view, canvasRef, tick, set, recover, module: modRef, getStats };
}
