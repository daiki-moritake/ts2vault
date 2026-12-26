// Which renderer createBackend() picks when it is left to choose.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createBackend } from "../src/backends/index.js";

/** A browser whose only WebGPU adapter is `adapter`, and a canvas without WebGL. */
function browserWith(t, adapter) {
  const navigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => {
    if (navigator) Object.defineProperty(globalThis, "navigator", navigator);
    else delete globalThis.navigator;
  });
  const gpu = { requestAdapter: async () => adapter, getPreferredCanvasFormat: () => "rgba8unorm" };
  Object.defineProperty(globalThis, "navigator", { value: { gpu }, configurable: true });
  const asked = [];
  const getContext = (kind) => (asked.push(kind), kind === "2d" ? {} : null);
  return { canvas: { getContext }, asked };
}
const requestDevice = async () => ({ lost: new Promise(() => {}), destroy() {} });

const SOFTWARE = {
  "in the adapter's info": { info: { isFallbackAdapter: true }, requestDevice },
  "on the adapter, in an older browser": { isFallbackAdapter: true, requestDevice },
};
for (const [where, adapter] of Object.entries(SOFTWARE)) {
  test(`"auto" passes over a software WebGPU adapter, marked ${where}`, async (t) => {
    const { canvas, asked } = browserWith(t, adapter);
    const falls = [];
    const { name } = await createBackend(canvas, { onFallback: (fall) => falls.push(fall) });
    assert.equal(name, "2d");
    // A canvas keeps its first context type, so WebGPU must not have touched it.
    assert.ok(!asked.includes("webgpu"), `asked for ${asked}`);
    assert.deepEqual(
      falls.map(({ from, to }) => [from, to]),
      [
        ["webgpu", "webgl"],
        ["webgl", "2d"],
      ],
    );
    assert.match(falls[0].error.message, /only a software adapter/);
  });

  test(`an app that asks for WebGPU gets a software adapter, marked ${where}`, async (t) => {
    const { canvas, asked } = browserWith(t, adapter);
    await assert.rejects(createBackend(canvas, { prefer: "webgpu" }), /context unavailable/);
    assert.deepEqual(asked, ["webgpu"]);
  });
}

test('"auto" takes WebGPU where a GPU provides it', async (t) => {
  for (const adapter of [
    { info: { isFallbackAdapter: false }, requestDevice },
    { info: {}, requestDevice },
    { requestDevice },
  ]) {
    const { canvas, asked } = browserWith(t, adapter);
    await createBackend(canvas);
    assert.equal(asked[0], "webgpu");
  }
});
