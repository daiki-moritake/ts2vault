// Canvas 2D backend. The reference implementation and universal fallback.
//
// Interface shared by every backend:
//   resize(width, height, dpr)   set logical size + device-pixel backing
//   render(cmds)                 paint one VM draw-command buffer
//   destroy()                    release resources
//   readonly name
//
// Built on the shared geometry: a NUMBER is already expanded to rects, so this
// backend only fills rectangles — identical output to the GPU backends.

import { buildRects, cssRgba } from "./geometry.js";

export class Canvas2DBackend {
  name = "2d";

  /** @param {HTMLCanvasElement} canvas */
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    if (!this.ctx) throw new Error("ts2vault: 2d context unavailable");
    this.w = 0;
    this.h = 0;
  }

  resize(width, height, dpr = 1) {
    this.w = width;
    this.h = height;
    this.canvas.width = Math.floor(width * dpr);
    this.canvas.height = Math.floor(height * dpr);
    this.canvas.style.width = width + "px";
    this.canvas.style.height = height + "px";
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.ctx.imageSmoothingEnabled = false;
  }

  render(cmds) {
    const { clear, rects } = buildRects(cmds);
    const ctx = this.ctx;
    // A tick describes the whole picture (see geometry.js). A fill alone would leave the
    // last one visible under a translucent background, and all of it without clear().
    ctx.clearRect(0, 0, this.w, this.h);
    if (clear !== null) {
      ctx.fillStyle = cssRgba(clear);
      ctx.fillRect(0, 0, this.w, this.h);
    }
    for (const r of rects) {
      ctx.fillStyle = cssRgba(r.color);
      ctx.fillRect(r.x, r.y, r.w, r.h);
    }
  }

  destroy() {
    /* nothing to release for 2d */
  }
}
