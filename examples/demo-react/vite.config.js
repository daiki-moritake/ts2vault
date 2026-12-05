import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import ts2vault from "./vite-plugin-ts2vault.js";

export default defineConfig({
  plugins: [ts2vault(), react()],
  server: { port: 5178 },
  // allow importing the runtime package and the wasm from outside the demo dir
  resolve: {
    // Order matters: Vite matches aliases by prefix, so the more specific
    // "/react" entry must come first.
    alias: [
      {
        find: "@ts2vault/runtime/react",
        replacement: new URL(
          "../../packages/runtime/src/react.js",
          import.meta.url
        ).pathname,
      },
      {
        find: "@ts2vault/runtime",
        replacement: new URL(
          "../../packages/runtime/src/index.js",
          import.meta.url
        ).pathname,
      },
    ],
  },
  assetsInclude: ["**/*.wasm"],
});
