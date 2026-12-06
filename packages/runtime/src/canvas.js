// Backwards-compatible shim. The canvas driver was split into pluggable
// backends under ./backends (Canvas 2D + WebGL, same picture). This module
// keeps the old entry points working for any code that imported them directly:
//   - renderDrawBuffer(ctx, cmds): paint via the Canvas 2D backend
//   - setupCanvas(canvas, w, h): size a canvas and return a 2D context
//   - DRAW / numberWidth / NUMBER_HEIGHT: unchanged, from geometry.js
//
// New code should use `useVaultCanvas` (which selects a backend) or
// `createBackend` from ./backends directly.

import { Canvas2DBackend } from "./backends/canvas2d.js";
export { DRAW, numberWidth, NUMBER_HEIGHT } from "./backends/geometry.js";

/** Paint a draw-command buffer to a 2D context (via the Canvas 2D backend). */
export function renderDrawBuffer(ctx, cmds) {
  // Wrap the existing context's canvas in the backend and render. The backend
  // reads the context from the canvas, so an already-set transform is honored.
  const be = Object.create(Canvas2DBackend.prototype);
  be.canvas = ctx.canvas;
  be.ctx = ctx;
  const t = ctx.getTransform();
  be.w = ctx.canvas.width / (t.a || 1);
  be.h = ctx.canvas.height / (t.d || 1);
  be.render(cmds);
}

/** Size a canvas for its devicePixelRatio and return a ready 2D context. */
export function setupCanvas(canvas, width, height) {
  const be = new Canvas2DBackend(canvas);
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  be.resize(width, height, dpr);
  return be.ctx;
}
