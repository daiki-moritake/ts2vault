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
import { loadVm, VaultModule } from "./index.js";
import { renderDrawBuffer, setupCanvas } from "./canvas.js";

/**
 * @param {object} opts
 * @param {BufferSource|Response|Promise<Response>} opts.wasm  VM wasm source
 * @param {Uint8Array} opts.module    encrypted .b2v bytes
 * @param {number} opts.seed          compiler build seed
 * @param {Map<string,number>} [opts.globalIndex]  name->slot map
 * @param {Record<string,number>} [opts.initial]   initial slot values by name
 * @returns {{
 *   ready: boolean,
 *   error: Error|null,
 *   state: Record<string, number> | number[],
 *   tick: () => string,
 *   set: (name: string, v: number) => void,
 * }}
 */
export function useVault({ wasm, module, seed, globalIndex, initial }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(null);
  const [state, setState] = useState(globalIndex ? {} : []);
  const modRef = useRef(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const vm = await loadVm(wasm);
        if (!alive) return;
        const m = VaultModule.create(vm, module, seed, globalIndex);
        if (initial) {
          for (const [k, v] of Object.entries(initial)) m.set(k, v);
        }
        modRef.current = m;
        setState(readState(m, globalIndex));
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
    const result = m.tick();
    setState(readState(m, globalIndex));
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [globalIndex]);

  const set = useCallback(
    (name, v) => {
      const m = modRef.current;
      if (!m) return;
      m.set(name, v);
      setState(readState(m, globalIndex));
    },
    [globalIndex]
  );

  return { ready, error, state, tick, set };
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
 * @param {object} opts
 * @param {*} opts.wasm, opts.module, opts.seed, opts.globalIndex  as useVault
 * @param {number} opts.width, opts.height   logical canvas size (px)
 * @param {Record<string,number>} [opts.initial]  initial slot values
 * @param {boolean} [opts.loop=true]  run a rAF tick/render loop
 * @returns {{ ready, error, canvasRef, set, module }}
 */
export function useVaultCanvas({
  wasm,
  module,
  seed,
  globalIndex,
  width,
  height,
  initial,
  loop = true,
}) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(null);
  const canvasRef = useRef(null);
  const modRef = useRef(null);

  useEffect(() => {
    let alive = true;
    let raf = 0;

    (async () => {
      try {
        const vm = await loadVm(wasm);
        if (!alive || !canvasRef.current) return;
        const m = VaultModule.create(vm, module, seed, globalIndex);
        if (initial) for (const [k, v] of Object.entries(initial)) m.set(k, v);
        modRef.current = m;

        const ctx = setupCanvas(canvasRef.current, width, height);
        setReady(true);

        const frame = () => {
          if (!alive) return;
          const r = m.tick();
          if (r === "ok") renderDrawBuffer(ctx, m.drawCommands());
          if (loop) raf = requestAnimationFrame(frame);
        };
        frame();
      } catch (e) {
        if (alive) setError(e);
      }
    })();

    return () => {
      alive = false;
      if (raf) cancelAnimationFrame(raf);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [module, seed]);

  const set = useCallback((name, v) => {
    const m = modRef.current;
    if (m) m.set(name, v);
  }, []);

  return { ready, error, canvasRef, set, module: modRef };
}
