// Backend selection + fallback.
//
// All backends share one interface (resize / render / destroy / name) and the
// same geometry (geometry.js), so the picture is identical; only HOW it's
// painted differs. `createBackend` is async (WebGPU init is async) and picks
// the best available for `prefer`:
//
//   "auto"   (default): WebGPU on a real GPU, else WebGL2, else Canvas 2D.
//   "webgpu":           WebGPU, or throw if unavailable.
//   "webgl":            WebGL2, or throw if unavailable.
//   "2d":               Canvas 2D (the universal fallback).

import { Canvas2DBackend } from "./canvas2d.js";
import { WebGLBackend } from "./webgl.js";
import { WebGPUBackend } from "./webgpu.js";

export { DRAW, numberWidth, NUMBER_HEIGHT } from "./geometry.js";

/**
 * @param {HTMLCanvasElement} canvas
 * @param {{ prefer?: "auto"|"webgpu"|"webgl"|"2d",
 *           onFallback?: (info: { from: string, to: string, error: Error }) => void }} [opts]
 *   `onFallback` (M23) is called for each step the "auto" path falls back
 *   (e.g. WebGPU unavailable -> WebGL), so a host can log/measure which renderer
 *   actually took over and why. It is never called for a forced backend.
 * @returns {Promise<{ resize, render, destroy, name }>}
 */
export async function createBackend(canvas, { prefer = "auto", onFallback } = {}) {
  if (prefer === "2d") return new Canvas2DBackend(canvas);
  if (prefer === "webgl") return new WebGLBackend(canvas); // throws if no webgl2
  if (prefer === "webgpu") return WebGPUBackend.create(canvas); // throws if none

  // auto: WebGPU -> WebGL -> 2D, falling back on any failure (unavailable,
  // context refused, adapter/device/shader error on an odd driver, ...).
  const report = (from, to, error) => {
    if (typeof onFallback === "function") {
      try {
        onFallback({ from, to, error });
      } catch {
        /* a host logger must not break rendering */
      }
    }
  };
  try {
    return await WebGPUBackend.create(canvas, { software: false });
  } catch (e1) {
    report("webgpu", "webgl", e1);
  }
  try {
    return new WebGLBackend(canvas);
  } catch (e2) {
    // The canvas has a WebGL context, only a lost one, so it cannot get a 2d context.
    if (e2.restored) throw e2;
    report("webgl", "2d", e2);
    return new Canvas2DBackend(canvas);
  }
}
