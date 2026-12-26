// Canvas 2D backend. The reference implementation and universal fallback.
//
// Interface shared by every backend:
//   resize(width, height, dpr)   set logical size + device-pixel backing
//   render(cmds)                 paint one VM draw-command buffer
//   destroy()                    release resources
//   readonly name
//   readonly lost                a promise that resolves, with an Error, when the
//                                browser has taken the context away. The backend is of
//                                no use then: destroy it and create another. If the
//                                error has a promise `restored`, wait for that first.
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
    this.w = canvas.width;
    this.h = canvas.height;
  }

  resize(width, height, dpr = 1) {
    this.w = width;
    this.h = height;
    this.canvas.width = Math.floor(width * dpr);
    this.canvas.height = Math.floor(height * dpr);
    this.canvas.style.width = width + "px";
    this.canvas.style.height = height + "px";
    this.ctx.setTransform(this.canvas.width / width, 0, 0, this.canvas.height / height, 0, 0);
    this.ctx.imageSmoothingEnabled = false;
  }

  render(cmds) {
    const { ctx, canvas } = this;
    const sx = canvas.width / this.w;
    const sy = canvas.height / this.h;
    const { clear, rects } = buildRects(cmds, sx, sy);
    // The rects are in device pixels. What else the transform does stays as it is, for
    // callers of renderDrawBuffer() with a context of their own.
    ctx.save();
    ctx.scale(1 / sx, 1 / sy);
    // A tick describes the whole picture (see geometry.js). A fill alone would leave the
    // last one visible under a translucent background, and all of it without clear().
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (clear !== null) {
      ctx.fillStyle = cssRgba(clear);
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    for (const r of rects) {
      ctx.fillStyle = cssRgba(r.color);
      ctx.fillRect(r.x, r.y, r.w, r.h);
    }
    ctx.restore();
  }

  // The browser restores a 2d context by itself, but blank and without the transform
  // from resize(). Only asked for by callers that react, because setupCanvas() makes a
  // backend per call and never destroys it.
  get lost() {
    this._lost ??= new Promise((resolve) => {
      this._onRestored = () => resolve(new Error("ts2vault: the browser reset the 2d context"));
      this.canvas.addEventListener("contextrestored", this._onRestored);
    });
    return this._lost;
  }

  destroy() {
    if (this._onRestored) this.canvas.removeEventListener("contextrestored", this._onRestored);
  }
}
