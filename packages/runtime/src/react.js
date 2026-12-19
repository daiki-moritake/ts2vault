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
import { loadVm, VaultModule, classifyTrap } from "./index.js";
import { createBackend } from "./backends/index.js";

// Both hooks accept the single `logic` object the @ts2vault/vite plugin emits
// (which carries module/seed/globalIndex/wasm together), with per-call extras
// (initial, width, height, loop) as an optional second argument:
//
//     import logic from "./game.ts2?vault";
//     const vm = useVault(logic, { initial });
//     const vm = useVaultCanvas(logic, { width, height, initial });
//
// The legacy single-object form `useVault({ wasm, module, seed, ... })` still
// works: `normalize` detects which shape it was given. `wasm` may be a fetch
// Response/Promise (what the plugin emits) or raw bytes — loadVm handles both.
function normalize(logicOrOpts, extra) {
  const o = logicOrOpts || {};
  // Legacy call style: everything in one object, no separate `extra`.
  if (extra === undefined && ("initial" in o || "width" in o || "loop" in o)) {
    return o;
  }
  return { ...o, ...(extra || {}) };
}

/**
 * @param {object} logic  the plugin's logic object (module/seed/globalIndex/
 *   wasm), OR a legacy options object with those plus initial.
 * @param {{ initial?: Record<string,number>,
 *           onTrap?: (info: ReturnType<typeof classifyTrap>) => void,
 *           onError?: (err: Error) => void }} [extra]
 *   `onTrap` (M23) is called once when a tick traps, with the structured
 *   classification (`recoverable`, `kind`, `message`); `onError` is called if a
 *   tick throws a JS error (not a VM trap) — the hook then stops and sets
 *   `error` instead of letting the exception escape.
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
 *   reseeds slots (the given `initial`, else the hook's original `initial`),
 *   clears the trap, and returns "ok" or a trap name. This lets an app show a
 *   message and offer "restart" instead of silently freezing. `getStats()`
 *   returns cumulative observability counters without triggering a re-render.
 */
export function useVault(logic, extra) {
  const { wasm, module, seed, globalIndex, initial, nonce = 0, onTrap, onError } = normalize(logic, extra);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(null);
  const [trap, setTrap] = useState(null);
  const [state, setState] = useState(globalIndex ? {} : []);
  const vmRef = useRef(null); // loaded wasm instance (reused across recover)
  const modRef = useRef(null);
  // Observability counters live in refs so reading them never re-renders (M23).
  const statsRef = useRef({ ticks: 0, traps: 0, lastTrap: null });
  // Latest callbacks in a ref so changing them doesn't rebuild tick/loop.
  const cbRef = useRef({ onTrap, onError });
  cbRef.current = { onTrap, onError };
  const getStats = useCallback(
    () => ({ ticks: statsRef.current.ticks, traps: statsRef.current.traps, lastTrap: statsRef.current.lastTrap, fps: 0 }),
    []
  );

  // (Re)create the VaultModule from the already-loaded wasm, applying initial
  // slot values. Re-calling create() reruns the VM's `d()` entry, which rebuilds
  // the VM with zeroed state — so this is a clean reset, no wasm re-instantiate.
  // `nonce` is the per-session key rotation (M12); it must match the nonce the
  // module was encrypted with (0 by default).
  const instantiate = useCallback(
    (init) => {
      const m = VaultModule.create(vmRef.current, module, seed, globalIndex, nonce);
      if (init) for (const [k, v] of Object.entries(init)) m.set(k, v);
      modRef.current = m;
      setState(readState(m, globalIndex));
      return m;
    },
    [module, seed, globalIndex, nonce]
  );

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const vm = await loadVm(wasm);
        if (!alive) return;
        vmRef.current = vm;
        instantiate(initial);
        setTrap(null);
        setReady(true);
      } catch (e) {
        if (alive) setError(e);
      }
    })();
    return () => {
      alive = false;
    };
    // module identity drives reload; seed/globalIndex travel with it
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [module, seed]);

  const tick = useCallback(() => {
    const m = modRef.current;
    if (!m) return "no-module";
    // A trapped VM stays trapped until recover(): don't advance a dead VM.
    if (trap) return trap;
    let result;
    try {
      result = m.tick();
    } catch (e) {
      // A thrown JS error is not a VM trap (e.g. detached memory): surface it
      // and stop rather than letting it escape into the caller's render.
      setError(e);
      cbRef.current.onError?.(e);
      return "error";
    }
    setState(readState(m, globalIndex));
    const s = statsRef.current;
    if (result === "ok") {
      s.ticks++;
    } else {
      s.traps++;
      s.lastTrap = classifyTrap(result);
      setTrap(result);
      cbRef.current.onTrap?.(s.lastTrap);
    }
    return result;
    // deps are complete: globalIndex and trap are the only reactive values read;
    // everything else (setters, refs, imported helpers) is stable.
  }, [globalIndex, trap]);

  const set = useCallback(
    (name, v) => {
      const m = modRef.current;
      if (!m) return;
      m.set(name, v);
      setState(readState(m, globalIndex));
    },
    [globalIndex]
  );

  const recover = useCallback(
    (init) => {
      if (!vmRef.current) return "no-module";
      const m = instantiate(init ?? initial);
      statsRef.current.lastTrap = null;
      setTrap(null);
      return m ? "ok" : "no-module";
    },
    // `initial` is captured once; callers can override per-call.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [instantiate]
  );

  return { ready, error, trap, state, tick, set, recover, getStats };
}

function readState(m, globalIndex) {
  const snap = m.snapshot();
  if (!globalIndex) return snap;
  const obj = {};
  for (const [name, idx] of globalIndex) obj[name] = snap[idx];
  return obj;
}

/**
 * Canvas-driven variant: React is reduced to a container that mounts one
 * <canvas>. A requestAnimationFrame loop ticks the VM and paints its emitted
 * draw commands — so no game content (HP bars, numbers, state) ever exists as
 * DOM, and there are no per-frame React re-renders.
 *
 * Rendering goes through a pluggable backend (`backend` option): "auto"
 * (default) prefers WebGPU, then GPU-batched WebGL2, then Canvas 2D; "webgpu",
 * "webgl" or "2d" force one. All backends paint the same picture. The chosen
 * one is reported as `backendName`.
 *
 * On a trap the rAF loop STOPS (it does not keep hammering a dead VM every
 * frame) and `trap` is set to the trap name. `recover(initial?)` rebuilds a
 * fresh VM from the same module, reseeds slots, clears the trap and restarts
 * the loop — so an app can paint a "game over / restart" overlay and resume.
 *
 * @param {object} logic  the plugin's logic object, OR a legacy options object.
 * @param {{ width?: number, height?: number,
 *           initial?: Record<string,number>, loop?: boolean,
 *           backend?: "auto"|"webgpu"|"webgl"|"2d",
 *           onTrap?: (info: ReturnType<typeof classifyTrap>) => void,
 *           onError?: (err: Error) => void,
 *           onBackendFallback?: (info: { from: string, to: string, error: Error }) => void }} [extra]
 *   `onTrap`/`onError` mirror useVault's. `onBackendFallback` (M23) fires when
 *   the "auto" renderer path falls back (e.g. WebGPU unavailable -> WebGL).
 * @returns {{ ready, error, trap, canvasRef, set, recover, backendName, module,
 *             getStats: () => { ticks, traps, lastTrap, fps } }}
 */
export function useVaultCanvas(logic, extra) {
  const {
    wasm,
    module,
    seed,
    globalIndex,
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
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(null);
  const [trap, setTrap] = useState(null);
  const [backendName, setBackendName] = useState(null);
  const canvasRef = useRef(null);
  const modRef = useRef(null);
  const vmRef = useRef(null);
  const backendRef = useRef(null);
  const aliveRef = useRef(false);
  const rafRef = useRef(0);
  const loopRef = useRef(loop);
  loopRef.current = loop;
  // Observability (M23): counters + an fps estimate kept in refs so the rAF
  // loop never triggers a React re-render (the whole point of the canvas hook).
  // `getStats()` pulls a snapshot on demand.
  const statsRef = useRef({ ticks: 0, traps: 0, lastTrap: null, fps: 0 });
  const fpsRef = useRef({ last: 0, ema: 0 });
  const cbRef = useRef({ onTrap, onError, onBackendFallback });
  cbRef.current = { onTrap, onError, onBackendFallback };
  const getStats = useCallback(
    () => ({ ...statsRef.current }),
    []
  );

  // The rAF frame. Stored in a ref so recover() can restart it without the
  // effect re-running. Stops (and records) on the first trap.
  const frameRef = useRef(null);
  frameRef.current = () => {
    if (!aliveRef.current) return;
    const m = modRef.current;
    const be = backendRef.current;
    if (!m || !be) return;
    let r;
    try {
      r = m.tick();
      if (r === "ok") be.render(m.drawCommands());
    } catch (e) {
      // A thrown JS error (detached memory, a backend draw failure) is not a VM
      // trap: stop the loop and surface it rather than crashing every frame.
      rafRef.current = 0;
      setError(e);
      cbRef.current.onError?.(e);
      return;
    }
    const s = statsRef.current;
    if (r === "ok") {
      s.ticks++;
      // fps: exponential moving average of 1000/Δt between painted frames.
      const now = (typeof performance !== "undefined" ? performance.now() : Date.now());
      const f = fpsRef.current;
      if (f.last) {
        const dt = now - f.last;
        if (dt > 0) {
          const inst = 1000 / dt;
          f.ema = f.ema ? f.ema * 0.9 + inst * 0.1 : inst;
          s.fps = Math.round(f.ema);
        }
      }
      f.last = now;
      if (loopRef.current) rafRef.current = requestAnimationFrame(frameRef.current);
    } else {
      // Trapped: stop the loop and surface it. Paint whatever the last good
      // frame produced (leave the canvas as-is) and wait for recover().
      rafRef.current = 0;
      s.traps++;
      s.lastTrap = classifyTrap(r);
      setTrap(r);
      cbRef.current.onTrap?.(s.lastTrap);
    }
  };

  const instantiate = useCallback(
    (init) => {
      const m = VaultModule.create(vmRef.current, module, seed, globalIndex, nonce);
      if (init) for (const [k, v] of Object.entries(init)) m.set(k, v);
      modRef.current = m;
      return m;
    },
    [module, seed, globalIndex, nonce]
  );

  useEffect(() => {
    aliveRef.current = true;
    (async () => {
      try {
        const vm = await loadVm(wasm);
        if (!aliveRef.current || !canvasRef.current) return;
        vmRef.current = vm;
        instantiate(initial);
        const be = await createBackend(canvasRef.current, {
          prefer: backend,
          onFallback: (info) => cbRef.current.onBackendFallback?.(info),
        });
        // The async backend init (WebGPU) can resolve after unmount; bail.
        if (!aliveRef.current) {
          be.destroy();
          return;
        }
        const dpr =
          (typeof window !== "undefined" && window.devicePixelRatio) || 1;
        be.resize(width, height, dpr);
        backendRef.current = be;
        setBackendName(be.name);
        setTrap(null);
        setReady(true);
        frameRef.current();
      } catch (e) {
        if (aliveRef.current) setError(e);
      }
    })();

    return () => {
      aliveRef.current = false;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      if (backendRef.current) {
        backendRef.current.destroy();
        backendRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [module, seed]);

  const set = useCallback((name, v) => {
    const m = modRef.current;
    if (m) m.set(name, v);
  }, []);

  const recover = useCallback(
    (init) => {
      if (!vmRef.current) return "no-module";
      instantiate(init ?? initial);
      statsRef.current.lastTrap = null;
      fpsRef.current = { last: 0, ema: 0 };
      setTrap(null);
      // Restart the loop if it isn't already running.
      if (aliveRef.current && !rafRef.current && loopRef.current) {
        frameRef.current();
      }
      return "ok";
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [instantiate]
  );

  return { ready, error, trap, backendName, canvasRef, set, recover, module: modRef, getStats };
}
