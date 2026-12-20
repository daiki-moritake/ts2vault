import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// Imported by relative path: the config file is evaluated by Node, so Vite's
// `resolve.alias` (below) does not apply to this import. In a published app you
// would `import ts2vault from "@ts2vault/vite"` after `npm i -D @ts2vault/vite`.
import ts2vault from "../../packages/vite-plugin/src/index.js";

export default defineConfig({
  // The ts2vault plugin compiles + encrypts `./game.ts2?vault` and ships the VM
  // wasm automatically; the app no longer fetches the wasm or threads the seed.
  // `root` is this demo dir, so point the plugin at the crate's wasm build,
  // which lives two levels up at the repo root.
  plugins: [
    ts2vault({
      wasm: "plain",
      wasmPath: "../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
      // This is a demo, not a release: the built-in default keyB is fine here.
      // A real app would set TS2VAULT_KEY_B (for both this plugin and the wasm
      // build) instead and omit this flag — see M39 / README security notes.
      allowDefaultKeyB: true,
    }),
    react(),
  ],
  server: { port: 5178 },
  resolve: {
    // No root npm workspace, so alias the ts2vault packages to their source.
    // Order matters: the more specific "/react" entry must come first.
    alias: [
      {
        find: "@ts2vault/runtime/react",
        replacement: new URL("../../packages/runtime/src/react.js", import.meta.url).pathname,
      },
      {
        find: "@ts2vault/runtime",
        replacement: new URL("../../packages/runtime/src/index.js", import.meta.url).pathname,
      },
    ],
  },
});
