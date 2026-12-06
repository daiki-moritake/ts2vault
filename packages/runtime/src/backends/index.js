// Backend selection + fallback.
//
// All backends share one interface (resize / render / destroy / name) and the
// same geometry (geometry.js), so the picture is identical; only HOW it's
// painted differs. `createBackend` picks the best available for `prefer`:
//
//   "auto"  (default): try WebGL2, fall back to Canvas 2D.
//   "webgl":           WebGL2, or throw if unavailable.
//   "2d":              Canvas 2D (the universal fallback).
//
// (A "webgpu" backend is a future addition; "auto" will prefer it when it
// lands. WebGL already gives GPU-batched rendering.)

import { Canvas2DBackend } from "./canvas2d.js";
import { WebGLBackend } from "./webgl.js";

export { DRAW, numberWidth, NUMBER_HEIGHT } from "./geometry.js";

/**
 * @param {HTMLCanvasElement} canvas
 * @param {{ prefer?: "auto"|"webgl"|"2d" }} [opts]
 * @returns {{ resize, render, destroy, name }}
 */
export function createBackend(canvas, { prefer = "auto" } = {}) {
  if (prefer === "2d") return new Canvas2DBackend(canvas);
  if (prefer === "webgl") return new WebGLBackend(canvas); // throws if no webgl2

  // auto: prefer WebGL, fall back to 2D on any failure (no webgl2, context
  // creation refused, shader compile error on an odd driver, ...).
  try {
    return new WebGLBackend(canvas);
  } catch {
    return new Canvas2DBackend(canvas);
  }
}
