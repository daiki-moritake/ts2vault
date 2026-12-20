import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
// Imported by relative path: the config file is evaluated by Node, so Vite's
// `resolve.alias` (below) does not apply to this import. In a published app you
// would `import ts2vault from "@ts2vault/vite"` after installing the package.
import ts2vault from "../../packages/vite-plugin/src/index.js";

export default defineConfig({
  plugins: [
    ts2vault({
      wasm: "plain",
      wasmPath: "../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
      // Demo only; a real app sets TS2VAULT_KEY_B and omits this (see README).
      allowDefaultKeyB: true,
    }),
    vue(),
  ],
  server: { port: 5179 },
  resolve: {
    // No root npm workspace, so alias the ts2vault packages to their source.
    // Order matters: the more specific "/vue" entry must come first.
    alias: [
      {
        find: "@ts2vault/runtime/vue",
        replacement: new URL("../../packages/runtime/src/vue.js", import.meta.url).pathname,
      },
      {
        find: "@ts2vault/runtime",
        replacement: new URL("../../packages/runtime/src/index.js", import.meta.url).pathname,
      },
    ],
  },
});
