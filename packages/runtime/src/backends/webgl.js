// WebGL2 backend: GPU-batched rectangle rendering.
//
// Every RECT (and every lit font cell of a NUMBER — see geometry.js) becomes a
// per-instance record (x, y, w, h, rgba). All of them are uploaded once per
// frame and drawn with a SINGLE instanced draw call, instead of one fillRect
// per rectangle. This scales to thousands of sprites/particles at 60fps where
// the 2D path's per-call driver overhead would stall.
//
// It also deepens the obfuscation: the screen is produced by a vertex buffer +
// shaders rather than by readable fillRect(x,y,w,h) calls, so a DevTools canvas
// capture no longer narrates "drawing the HP bar".
//
// Same interface as Canvas2DBackend: resize / render / destroy / name. A unit
// quad in [0,1]^2 is scaled+translated per instance; a projection uniform maps
// device pixels to clip space (y-down to match 2D).

import { buildRects, unpackColor } from "./geometry.js";

const VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner;   // unit quad corner in [0,1]
layout(location = 1) in vec4 aRect;      // per-instance x,y,w,h (device px)
layout(location = 2) in vec4 aColor;     // per-instance rgba in [0,1]
uniform vec2 uViewport;                  // canvas width,height
out vec4 vColor;
void main() {
  vec2 px = aRect.xy + aCorner * aRect.zw;      // pixel position
  vec2 ndc = (px / uViewport) * 2.0 - 1.0;      // -> clip space
  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);  // flip y (pixels are y-down)
  vColor = aColor;
}`;

const FRAG = `#version 300 es
precision highp float;
in vec4 vColor;
out vec4 outColor;
void main() { outColor = vColor; }`;

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error("ts2vault webgl shader: " + log);
  }
  return sh;
}

/** The error for a lost context. Its `restored` resolves when the browser gives it back. */
function lossOf(canvas) {
  const error = new Error("ts2vault: the browser took the WebGL context away");
  error.restored = new Promise((resolve) => {
    canvas.addEventListener("webglcontextrestored", resolve, { once: true });
  });
  return error;
}

// Without this the browser never gives the context back.
const askForItBack = (event) => event.preventDefault();

export class WebGLBackend {
  name = "webgl";

  /** @param {HTMLCanvasElement} canvas */
  constructor(canvas) {
    const gl = canvas.getContext("webgl2", {
      antialias: false,
      premultipliedAlpha: true,
      // Keep the drawing buffer after compositing so the canvas can be read
      // back (toDataURL / drawImage into a 2D canvas / screenshots) at any time.
      // The cost is negligible for this one-draw-call-per-frame driver, and it
      // makes frame capture and pixel-level e2e checks reliable.
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error("ts2vault: webgl2 unavailable");
    this.canvas = canvas;
    this.gl = gl;
    this.w = 0;
    this.h = 0;
    this.capacity = 0; // instance buffer capacity (rects)
    try {
      this._initGL();
    } catch (e) {
      if (!gl.isContextLost()) throw e;
      // Lost before we could listen. The event may still be on its way.
      canvas.addEventListener("webglcontextlost", askForItBack, { once: true });
      throw lossOf(canvas);
    }
    this.lost = new Promise((resolve) => {
      this._onLost = (event) => {
        askForItBack(event);
        resolve(lossOf(canvas));
      };
    });
    canvas.addEventListener("webglcontextlost", this._onLost);
  }

  _initGL() {
    const gl = this.gl;
    if (gl.isContextLost()) throw new Error("ts2vault: webgl context lost");
    const vs = compile(gl, gl.VERTEX_SHADER, VERT);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error("ts2vault webgl link: " + gl.getProgramInfoLog(prog));
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    this.prog = prog;
    this.uViewport = gl.getUniformLocation(prog, "uViewport");

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    // Unit quad (two triangles) as a triangle strip: (0,0)(1,0)(0,1)(1,1).
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // Per-instance buffer: [x,y,w,h, r,g,b,a] = 8 floats/instance. Interleaved.
    this.inst = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
    const stride = 8 * 4;
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 4 * 4);
    gl.vertexAttribDivisor(2, 1);

    gl.bindVertexArray(null);

    gl.enable(gl.BLEND);
    // Alpha apart from color: SRC_ALPHA would square it, and an opaque canvas would
    // become see-through under a translucent rect.
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  resize(width, height, dpr = 1) {
    this.w = width;
    this.h = height;
    this.canvas.width = Math.floor(width * dpr);
    this.canvas.height = Math.floor(height * dpr);
    this.canvas.style.width = width + "px";
    this.canvas.style.height = height + "px";
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
  }

  // Grow the instance buffer to hold at least `count` rects.
  _ensureCapacity(count) {
    if (count <= this.capacity) return;
    const gl = this.gl;
    let cap = this.capacity || 256;
    while (cap < count) cap *= 2;
    this.capacity = cap;
    this.scratch = new Float32Array(cap * 8);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
    gl.bufferData(gl.ARRAY_BUFFER, this.scratch.byteLength, gl.DYNAMIC_DRAW);
  }

  render(cmds) {
    const gl = this.gl;
    const { width, height } = this.canvas;
    const { clear, rects } = buildRects(cmds, width / this.w, height / this.h);

    if (clear !== null) {
      const c = unpackColor(clear);
      gl.clearColor(c.r * c.a, c.g * c.a, c.b * c.a, c.a); // premultiplied
    } else {
      gl.clearColor(0, 0, 0, 0);
    }
    gl.clear(gl.COLOR_BUFFER_BIT);

    const n = rects.length;
    if (n === 0) return;

    this._ensureCapacity(n);
    const s = this.scratch;
    for (let i = 0; i < n; i++) {
      const r = rects[i];
      const c = unpackColor(r.color);
      const o = i * 8;
      s[o] = r.x;
      s[o + 1] = r.y;
      s[o + 2] = r.w;
      s[o + 3] = r.h;
      s[o + 4] = c.r;
      s[o + 5] = c.g;
      s[o + 6] = c.b;
      s[o + 7] = c.a;
    }

    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, s.subarray(0, n * 8));
    gl.uniform2f(this.uViewport, width, height);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    gl.bindVertexArray(null);
  }

  destroy() {
    this.canvas.removeEventListener("webglcontextlost", this._onLost);
    const gl = this.gl;
    gl.deleteBuffer(this.quad);
    gl.deleteBuffer(this.inst);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.prog);
  }
}
