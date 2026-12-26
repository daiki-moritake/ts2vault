// WebGPU backend: GPU-batched rectangle rendering, the modern sibling of the
// WebGL backend. Same approach — a unit quad instanced per rectangle, all rects
// drawn in one call — expressed with WGSL shaders, GPUBuffers, and a render
// pipeline. Falls back to WebGL/2D (see index.js) when WebGPU is unavailable.
//
// WebGPU initialization is ASYNCHRONOUS (requestAdapter / requestDevice), so
// this backend is built via the static async `create(canvas)` factory rather
// than a plain constructor. Once created, it exposes the same synchronous
// interface as the other backends: resize / render / destroy / name.

import { buildRects, unpackColor } from "./geometry.js";

const WGSL = `
struct Uniforms { viewport: vec2f };
@group(0) @binding(0) var<uniform> u: Uniforms;

struct VSOut {
  @builtin(position) pos: vec4f,
  @location(0) color: vec4f,
};

@vertex
fn vs(
  @location(0) corner: vec2f,   // unit quad corner in [0,1]
  @location(1) rect: vec4f,     // per-instance x,y,w,h (device px)
  @location(2) color: vec4f,    // per-instance rgba in [0,1]
) -> VSOut {
  let px = rect.xy + corner * rect.zw;          // pixel position
  let ndc = (px / u.viewport) * 2.0 - 1.0;      // -> clip space
  var out: VSOut;
  out.pos = vec4f(ndc.x, -ndc.y, 0.0, 1.0);     // flip y (pixels are y-down)
  out.color = color;
  return out;
}

@fragment
fn fs(@location(0) color: vec4f) -> @location(0) vec4f {
  return color;
}`;

export class WebGPUBackend {
  name = "webgpu";

  // Use WebGPUBackend.create(canvas); the constructor only stores the canvas.
  constructor(canvas) {
    this.canvas = canvas;
    this.w = 0;
    this.h = 0;
    this.capacity = 0;
    this.dpr = 1;
  }

  /**
   * Async factory. Resolves to a ready backend, or throws if WebGPU is
   * unavailable / no adapter — so the caller can fall back.
   * @param {HTMLCanvasElement} canvas
   * @param {{ software?: boolean }} [opts]
   *   `software: false` also refuses an adapter that runs on the CPU. Chromium on
   *   Linux offers one that draws, but whose canvas stays empty without any error.
   */
  static async create(canvas, { software = true } = {}) {
    if (typeof navigator === "undefined" || !navigator.gpu) {
      throw new Error("ts2vault: WebGPU unavailable");
    }
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("ts2vault: no WebGPU adapter");
    // Older browsers have the flag on the adapter itself.
    if (!software && (adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter)) {
      throw new Error("ts2vault: WebGPU has only a software adapter here");
    }
    const device = await adapter.requestDevice();

    const be = new WebGPUBackend(canvas);
    be.device = device;
    be.lost = device.lost.then(
      ({ message }) => new Error(`ts2vault: the browser took the WebGPU device away. ${message}`),
    );
    be.format = navigator.gpu.getPreferredCanvasFormat();
    be.ctx = canvas.getContext("webgpu");
    if (!be.ctx) {
      // The canvas already has another context type. No backend will own the
      // device, so release it here.
      if (typeof device.destroy === "function") device.destroy();
      throw new Error("ts2vault: webgpu context unavailable");
    }
    be._initPipeline();
    return be;
  }

  _initPipeline() {
    const device = this.device;
    const module = device.createShaderModule({ code: WGSL });

    // Unit quad (triangle-strip): (0,0)(1,0)(0,1)(1,1).
    this.quad = device.createBuffer({
      size: 8 * 4,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.quad, 0, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]));

    this.uniform = device.createBuffer({
      size: 16, // vec2f + padding
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.pipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: {
        module,
        entryPoint: "vs",
        buffers: [
          // quad corners (per-vertex)
          {
            arrayStride: 2 * 4,
            stepMode: "vertex",
            attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
          },
          // per-instance rect + color (8 floats, interleaved)
          {
            arrayStride: 8 * 4,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 1, offset: 0, format: "float32x4" },
              { shaderLocation: 2, offset: 4 * 4, format: "float32x4" },
            ],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: "fs",
        targets: [
          {
            format: this.format,
            blend: {
              color: {
                srcFactor: "src-alpha",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
              alpha: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
            },
          },
        ],
      },
      primitive: { topology: "triangle-strip" },
    });

    this.bindGroup = device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.uniform } }],
    });
  }

  resize(width, height, dpr = 1) {
    this.w = width;
    this.h = height;
    this.dpr = dpr;
    this.canvas.width = Math.floor(width * dpr);
    this.canvas.height = Math.floor(height * dpr);
    this.canvas.style.width = width + "px";
    this.canvas.style.height = height + "px";
    this.ctx.configure({
      device: this.device,
      format: this.format,
      alphaMode: "premultiplied",
    });
    const viewport = new Float32Array([this.canvas.width, this.canvas.height]);
    this.device.queue.writeBuffer(this.uniform, 0, viewport);
  }

  _ensureCapacity(count) {
    if (count <= this.capacity) return;
    let cap = this.capacity || 256;
    while (cap < count) cap *= 2;
    this.capacity = cap;
    this.scratch = new Float32Array(cap * 8);
    if (this.inst) this.inst.destroy();
    this.inst = this.device.createBuffer({
      size: cap * 8 * 4,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
  }

  render(cmds) {
    const { canvas } = this;
    const { clear, rects } = buildRects(cmds, canvas.width / this.w, canvas.height / this.h);
    const device = this.device;

    const bg = clear !== null ? unpackColor(clear) : { r: 0, g: 0, b: 0, a: 0 };
    const view = this.ctx.getCurrentTexture().createView();
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view,
          clearValue: { r: bg.r * bg.a, g: bg.g * bg.a, b: bg.b * bg.a, a: bg.a }, // premultiplied
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });

    const n = rects.length;
    if (n > 0) {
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
      device.queue.writeBuffer(this.inst, 0, s, 0, n * 8);

      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, this.bindGroup);
      pass.setVertexBuffer(0, this.quad);
      pass.setVertexBuffer(1, this.inst);
      pass.draw(4, n);
    }

    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  destroy() {
    if (this.inst) this.inst.destroy();
    if (this.quad) this.quad.destroy();
    if (this.uniform) this.uniform.destroy();
    // Unconfigure the canvas context so it releases its swap-chain textures and
    // stops being bound to the (about-to-be-destroyed) device.
    if (this.ctx && typeof this.ctx.unconfigure === "function") {
      this.ctx.unconfigure();
    }
    // Destroy the device. It is NOT shared: create() requests a fresh adapter
    // and device per backend instance (there is no module-level cache), so this
    // instance owns its device outright. Leaving it to GC leaked a whole
    // GPUDevice on every unmount/HMR cycle. Guarded + nulled so a double
    // destroy() (e.g. an async init that resolved after unmount) is a no-op.
    if (this.device && typeof this.device.destroy === "function") {
      this.device.destroy();
    }
    this.device = null;
  }
}
