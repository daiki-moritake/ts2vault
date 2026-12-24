import { defineConfig } from "vite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The playground compiles user-typed `.ts2` IN THE BROWSER (unlike the demos,
// which compile at build time via the Vite plugin). So it imports the compiler
// and runtime as source and fetches the VM wasm at runtime. Two wiring needs:
//
//  1. Alias @ts2vault/compiler and @ts2vault/runtime to their source (no root
//     npm workspace here, same as the demos).
//  2. Serve the VM wasm (built by `npm run build:vm`, two levels up at the repo
//     root) at a stable URL the app can fetch. A tiny middleware/emit plugin
//     does this for both `vite dev` and `vite build` without a public/ copy.
const WASM_URL = new URL(
  "../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
  import.meta.url,
);
const WASM_SERVED_PATH = "/ts2vault_vm.wasm";

function serveVmWasm() {
  let bytes;
  const load = () => {
    if (!bytes) {
      try {
        bytes = readFileSync(fileURLToPath(WASM_URL));
      } catch {
        throw new Error(
          "ts2vault playground: VM wasm not found. Build it first:\n  npm run build:vm",
        );
      }
    }
    return bytes;
  };
  return {
    name: "ts2vault-serve-vm-wasm",
    configureServer(server) {
      server.middlewares.use(WASM_SERVED_PATH, (_req, res) => {
        const b = load();
        res.setHeader("Content-Type", "application/wasm");
        res.end(b);
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "ts2vault_vm.wasm",
        source: load(),
      });
    },
  };
}

export default defineConfig({
  // Served from "/" in dev and preview. For a sub-path deploy (GitHub Pages
  // serves a project site at /<repo>/), set PLAYGROUND_BASE at build time, e.g.
  // `PLAYGROUND_BASE=/ts2vault/ vite build`. The app fetches the VM wasm via
  // import.meta.env.BASE_URL so it follows this automatically.
  base: process.env.PLAYGROUND_BASE || "/",
  plugins: [serveVmWasm()],
  server: { port: 5180 },
  // The compiler bundles `typescript` (~1MB gzipped) because it runs the real
  // compiler in the browser. That is inherent to a live playground and unrelated
  // to the published library size, so the 500 kB chunk warning is just noise.
  build: { chunkSizeWarningLimit: 4096 },
  resolve: {
    alias: [
      {
        find: "@ts2vault/runtime/canvas",
        replacement: new URL("../../packages/runtime/src/canvas.js", import.meta.url).pathname,
      },
      {
        find: "@ts2vault/runtime",
        replacement: new URL("../../packages/runtime/src/index.js", import.meta.url).pathname,
      },
      {
        find: "@ts2vault/compiler",
        replacement: new URL("../../packages/compiler/src/index.js", import.meta.url).pathname,
      },
    ],
  },
});
