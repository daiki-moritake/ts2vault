// Backend selection + fallback.
//
// All backends share one interface (resize / render / destroy / name) and the
// same geometry (geometry.js), so the picture is identical; only HOW it's
// painted differs. `createBackend` is async (WebGPU init is async) and picks
// the best available for `prefer`:
//
//   "auto"   (default): WebGPU, else WebGL2, else Canvas 2D.
//   "webgpu":           WebGPU, or throw if unavailable.
//   "webgl":            WebGL2, or throw if unavailable.
//   "2d":               Canvas 2D (the universal fallback).

import { Canvas2DBackend } from "./canvas2d.js";
import { WebGLBackend } from "./webgl.js";
import { WebGPUBackend } from "./webgpu.js";

export { DRAW, numberWidth, NUMBER_HEIGHT } from "./geometry.js";

/**
 * @param {HTMLCanvasElement} canvas
 * @param {{ prefer?: "auto"|"webgpu"|"webgl"|"2d" }} [opts]
 * @returns {Promise<{ resize, render, destroy, name }>}
 */
export async function createBackend(canvas, { prefer = "auto" } = {}) {
  if (prefer === "2d") return new Canvas2DBackend(canvas);
  if (prefer === "webgl") return new WebGLBackend(canvas); // throws if no webgl2
  if (prefer === "webgpu") return WebGPUBackend.create(canvas); // throws if none

  // auto: WebGPU -> WebGL -> 2D, falling back on any failure (unavailable,
  // context refused, adapter/device/shader error on an odd driver, ...).
  try {
    return await WebGPUBackend.create(canvas);
  } catch {
    /* fall through to WebGL */
  }
  try {
    return new WebGLBackend(canvas);
  } catch {
    return new Canvas2DBackend(canvas);
  }
}
