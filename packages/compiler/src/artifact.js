// Portable artifact (de)serialization — the bundler-agnostic bridge.
//
// `compile()` returns a `module` (Uint8Array) and a `globalIndex` (Map), neither
// of which survives JSON. The Vite plugin already turns a compile result into a
// loadable ES module at build time; this does the same thing as plain data so
// ANY toolchain (Next.js/webpack, esbuild, a plain <script>, a server) can carry
// the compiled logic as a `.vault.json` file and reconstruct it at runtime.
//
// This is the ONE source of truth for the on-disk shape, shared by the CLI
// (bin/ts2vault.js) and any consumer. It is pure data-shuffling: it NEVER
// re-compiles, re-encrypts, or changes a single emitted byte — the `module`
// bytes round-trip bit-for-bit through base64.

// The on-disk format version. Bumped only if this JSON SHAPE changes — it is
// independent of the bytecode wire VERSION (which travels inside `module` and is
// also recorded as `bytecodeVersion` for diagnostics).
export const ARTIFACT_FORMAT = 1;

// base64 for a Uint8Array, in Node or the browser. Mirrors the dual-env decode
// the Vite plugin emits (vite-plugin/src/index.js), kept in lockstep here.
function bytesToBase64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function base64ToBytes(b64) {
  if (typeof Buffer !== "undefined") return Uint8Array.from(Buffer.from(b64, "base64"));
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/**
 * Turn a `compile()` result into a JSON-safe, portable artifact object.
 *
 * `wasmPath` is where a consumer finds the VM wasm, relative to the artifact.
 * Pass `null` if the wasm is not deployed next to it: the field is then left out,
 * because a path that cannot be fetched is worse than none.
 *
 * The secret split-key half (`keyB`) is deliberately NOT serialized: it lives in
 * the VM wasm, not in the shippable bundle, and writing it to a plaintext JSON
 * next to the module would undo the split-key design.
 *
 * An artifact is made to be served to visitors, so it holds what loading the module
 * takes, and `bytecodeVersion`, which says which VM the module needs. Two more
 * things are added only if asked for. Neither is needed to run the module, and both
 * help whoever takes it apart:
 *   `srcMap: true`       the table from code offsets to `.ts2` lines. It lists only
 *                        code that came from the source, never the decoys.
 *   `diagnostics: true`  the other build seeds, the protection report and the size of
 *                        the module before encryption. From `flattenSeed` one can
 *                        compute which dispatcher arms are decoys and the order of
 *                        the real ones.
 */
export function serializeArtifact(
  result,
  { wasmPath = "ts2vault_vm.wasm", srcMap = false, diagnostics = false } = {},
) {
  const artifact = {
    format: ARTIFACT_FORMAT,
    module: bytesToBase64(result.module),
    seed: result.seed >>> 0,
    nonce: (result.nonce || 0) >>> 0,
    globals: result.globals,
    globalIndex: [...result.globalIndex.entries()],
    srcMap: (srcMap && result.srcMap) || [],
    ...(wasmPath === null ? {} : { wasm: wasmPath }),
    bytecodeVersion: result.report?.bytecodeVersion,
  };
  if (diagnostics) {
    artifact.plaintextSize = result.plaintextSize;
    artifact.build = {
      layoutSeed: (result.layoutSeed || 0) >>> 0,
      flattenSeed: (result.flattenSeed || 0) >>> 0,
      hashSeed: (result.hashSeed || 0) >>> 0,
    };
    artifact.report = result.report;
  }
  return artifact;
}

/**
 * Reconstruct the runtime "logic object" from a parsed artifact: `module` back to
 * a Uint8Array and `globalIndex` back to a Map. The returned object is drop-in
 * for `VaultModule.create(vm, o.module, o.seed, o.globalIndex, o.nonce, o.srcMap)`,
 * for the 2nd argument of `VaultController`, and for the framework bindings
 * (`useVault(deserializeArtifact(json))`).
 *
 * `wasm` is left as the artifact's relative path string, or undefined if it has
 * none. The runtime's `loadVm()` and the bindings fetch it relative to the PAGE,
 * which is only right if the page and the wasm share a folder; otherwise replace
 * it: `{ ...logic, wasm: "/ts2vault_vm.wasm" }`.
 * Deserialization itself does no I/O, so it works identically in Node and the
 * browser.
 *
 * In browser code import this from `@ts2vault/compiler/artifact`: the package's
 * main entry also loads the compiler and TypeScript.
 */
export function deserializeArtifact(json) {
  const o = typeof json === "string" ? JSON.parse(json) : json;
  if (o == null || typeof o !== "object") {
    throw new Error("ts2vault: not a valid artifact (expected an object)");
  }
  if (o.format !== ARTIFACT_FORMAT) {
    throw new Error(
      `ts2vault: unsupported artifact format ${o.format} (this build reads ${ARTIFACT_FORMAT})`,
    );
  }
  return {
    module: base64ToBytes(o.module),
    seed: o.seed >>> 0,
    nonce: (o.nonce || 0) >>> 0,
    globals: o.globals,
    globalIndex: new Map(o.globalIndex),
    srcMap: o.srcMap || [],
    wasm: o.wasm,
  };
}
