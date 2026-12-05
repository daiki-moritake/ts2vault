// Minimal Vite plugin for ts2vault.
//
// Lets the app `import logic from "./game.ts2?vault"` and get back:
//   { module: Uint8Array, seed: number, globalIndex: Map<string,number>,
//     globals: string[] }
// compiled + encrypted at build time. The .ts2 source never ships to the
// browser — only the encrypted bytes do. The per-build seed is baked in here;
// a real deployment would rotate it per build.
//
// This is the "developer writes TS-subset logic, tooling does Wasm/obfuscation
// /linear-memory wiring automatically" promise, in its smallest form.

import { readFile } from "node:fs/promises";
import { compile } from "../../packages/compiler/src/index.js";

const SUFFIX = "?vault";

export default function ts2vault() {
  return {
    name: "vite-plugin-ts2vault",
    enforce: "pre",

    async load(id) {
      if (!id.endsWith(SUFFIX)) return null;
      const file = id.slice(0, -SUFFIX.length);
      const source = await readFile(file, "utf8");

      // Build-time compile + encrypt. Random seed per build.
      const { module, seed, globals, globalIndex } = compile(source);

      // Serialize the encrypted bytes as a base64 string in the emitted JS.
      // The browser decodes to Uint8Array; the plaintext .ts2 is gone.
      const b64 = Buffer.from(module).toString("base64");
      const indexEntries = [...globalIndex.entries()];

      return `
const _b64 = "${b64}";
const _bin = typeof atob === "function"
  ? Uint8Array.from(atob(_b64), c => c.charCodeAt(0))
  : Uint8Array.from(Buffer.from(_b64, "base64"));
export const module = _bin;
export const seed = ${seed >>> 0};
export const globals = ${JSON.stringify(globals)};
export const globalIndex = new Map(${JSON.stringify(indexEntries)});
export default { module, seed, globals, globalIndex };
`;
    },
  };
}
