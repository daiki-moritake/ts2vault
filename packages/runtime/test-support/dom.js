// A small browser for the binding tests: jsdom, plus the two things jsdom does
// not have and the canvas bindings depend on.
//
//   - requestAnimationFrame is a queue the test advances by hand, so "how many
//     loops are running" is an exact count, not a rate measured against a clock.
//   - canvas contexts follow the real rule that a canvas keeps its first context
//     type, and record what was done to them.
//
// Lives outside test/ because `node --test` would run it as a test file.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { compile } from "../../compiler/src/index.js";
import { Canvas2DBackend } from "../src/backends/canvas2d.js";

const WASM_PATH = fileURLToPath(
  new URL(
    "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
    import.meta.url,
  ),
);
export const WASM_BYTES = new Uint8Array(await readFile(WASM_PATH));

let urls = 0;
/** A wasm URL no other test has loaded (loadVm() remembers URLs). */
export const freshUrl = () => `https://app.test/assets/vm-${++urls}.wasm`;

/**
 * Compile a .ts2 source into a logic object. The default `wasm` is what the Vite
 * plugin emits: a function returning a URL.
 */
export function logicOf(source, wasm) {
  const url = freshUrl();
  return { ...compile(source, { srcMap: false }), wasm: wasm ?? (() => url) };
}

// WebAssembly work runs on other threads, so how long it takes depends on what
// else the machine is doing. Count it instead of guessing a delay.
let inFlight = 0;
for (const name of ["compile", "compileStreaming", "instantiate", "instantiateStreaming"]) {
  const original = WebAssembly[name];
  WebAssembly[name] = async (...args) => {
    inFlight++;
    try {
      return await original(...args);
    } finally {
      inFlight--;
    }
  };
}

/** Wait until loading is done and promises and framework schedulers are idle. */
export async function settle(turns = 5) {
  for (let quiet = 0; quiet < turns; quiet = inFlight ? 0 : quiet + 1) {
    await new Promise((r) => setTimeout(r, 1));
  }
}

// One document for the whole process: React and Vue keep hold of the first one
// they see.
let browser = null;
async function openBrowser() {
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://app.test/game/level-1",
  });
  const contexts = new WeakMap();
  browser = { window, canvas: null };
  window.HTMLCanvasElement.prototype.getContext = function (type) {
    const own = contexts.get(this);
    if (own) return own.type === type ? own.ctx : null;
    if (type === "webgpu") return null;
    const ctx = type === "2d" ? context2d(browser.canvas) : contextWebgl(browser.canvas);
    contexts.set(this, { type, ctx });
    return ctx;
  };
}

/**
 * Run `fn` with browser globals in place.
 * @param {(env: { window: any, raf: { pending: number, frame: () => void },
 *   canvas: { created: number, destroyed: number, log: string[] },
 *   fetches: string[], respond: { with: (url: string) => any } }) => any} fn
 */
export async function withBrowser(fn) {
  if (!browser) await openBrowser();
  const { window } = browser;

  const queue = new Map();
  let nextId = 1;
  const raf = {
    get pending() {
      return queue.size;
    },
    frame() {
      const due = [...queue.values()];
      queue.clear();
      for (const cb of due) cb(performance.now());
    },
  };

  const canvas = (browser.canvas = { created: 0, destroyed: 0, log: [] });
  const { resize, destroy } = Canvas2DBackend.prototype;
  Canvas2DBackend.prototype.resize = function (...a) {
    if (!this.counted) canvas.created++;
    this.counted = true;
    canvas.log.push("resize");
    return resize.apply(this, a);
  };
  Canvas2DBackend.prototype.destroy = function () {
    canvas.destroyed++;
    return destroy.call(this);
  };

  const fetches = [];
  const respond = {
    with: () => new Response(WASM_BYTES, { headers: { "content-type": "application/wasm" } }),
  };

  const saved = new Map();
  const assign = (k, v) => {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  };
  assign("window", window);
  assign("document", window.document);
  for (const k of [
    "navigator", // react-dom reads it, and Node.js 20 has none of its own
    "SVGElement",
    "HTMLElement",
    "HTMLIFrameElement",
    "Element",
    "Node",
    "Event",
    "MutationObserver",
  ]) {
    assign(k, window[k]);
  }
  assign("requestAnimationFrame", (cb) => {
    queue.set(nextId, cb);
    return nextId++;
  });
  assign("cancelAnimationFrame", (id) => queue.delete(id));
  assign("fetch", async (url) => {
    fetches.push(String(url));
    return respond.with(String(url));
  });
  try {
    return await fn({ window, raf, canvas, fetches, respond });
  } finally {
    Object.assign(Canvas2DBackend.prototype, { resize, destroy });
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
    window.document.body.replaceChildren();
  }
}

function context2d({ log }) {
  return {
    setTransform() {},
    save() {},
    scale() {},
    restore() {},
    clearRect() {},
    fillRect() {
      log.push("paint");
    },
  };
}

// Enough of WebGL2 for WebGLBackend: every call succeeds and returns something.
function contextWebgl({ log }) {
  return new Proxy(
    {},
    {
      get: (_, name) => {
        if (/^[A-Z_0-9]+$/.test(String(name))) return 1;
        return () => {
          if (name === "drawArraysInstanced") log.push("paint");
          if (name === "isContextLost") return false;
          return {};
        };
      },
    },
  );
}
