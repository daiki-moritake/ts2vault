// Choosing the VM wasm a build ships, and proving in Node that it can open what
// the build encrypts.
//
// The key is split: one half is compiled into the wasm (build.rs, from
// TS2VAULT_KEY_B), the other side of it is what the compiler encrypts with. If
// the two differ, or the wasm is from a version with another bytecode format,
// every module fails to load, but only in the visitor's browser. The check loads
// a module into the very bytes that will be shipped, so it covers both.

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, DEFAULT_KEY_B } from "./compiler.js";

// Where the crate build writes the VM wasm. The obfuscated Docker build writes
// back to the SAME path, so "obfuscated" and the plain crate build share it.
const CRATE_WASM = "crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm";

// The plain VM wasm SHIPPED inside this package (copied from the crate build at
// pack time; see scripts/copy-wasm.mjs). Resolved relative to THIS file, so an
// installed `@ts2vault/vite` finds its VM regardless of the app's cwd — the
// default `wasm: "plain"` works out of the box with no crate checkout (M24).
const BUNDLED_WASM = fileURLToPath(new URL("../wasm/ts2vault_vm.wasm", import.meta.url));

// The crate build of the checkout this file is in, if it is in one. An app in
// the monorepo (examples/my-app) has its own root, so looking relative to the
// app alone does not find it.
const checkoutWasm = fileURLToPath(new URL(`../../../${CRATE_WASM}`, import.meta.url));

/** The files to consider, best first. An explicit path is the only candidate. */
function candidates({ wasm, wasmPath, root }) {
  if (wasmPath) return [resolve(root, wasmPath)];
  const crate = [...new Set([resolve(root, CRATE_WASM), checkoutWasm])];
  if (wasm === "plain") return [BUNDLED_WASM, ...crate];
  if (wasm === "obfuscated") return crate;
  return [resolve(root, wasm)];
}

/** Whether `vm` (a compiled WebAssembly.Module) can load a compile() result. */
export function opens(vm, { module, seed, nonce }) {
  const { c, d, memory } = new WebAssembly.Instance(vm, {}).exports;
  const ptr = c(module.length);
  new Uint8Array(memory.buffer, ptr, module.length).set(module);
  try {
    return d(ptr, module.length, seed, nonce) !== 0;
  } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) return false; // the loader crashed
    throw e;
  }
}

const PROBE = "let a: i32;\nexport function tick(): void { a = a + 1; }";
const opensWithKey = (vm, keyB) => opens(vm, compile(PROBE, { keyB, srcMap: false }));

function explainMissing({ wasm, wasmPath }, paths) {
  const how =
    wasmPath || (wasm !== "plain" && wasm !== "obfuscated")
      ? 'Point { wasmPath } / { wasm: "<path>" } at an existing .wasm.'
      : wasm === "obfuscated"
        ? "Run the obfuscated build first (see tools/README.md: docker run ... build-obfuscated.sh)."
        : "An installed @ts2vault/vite ships this wasm; if you see this in the monorepo, build the VM with `npm run build:vm` from the repo root.";
  return (
    `VM wasm not found at:\n${paths.map((p) => `    ${p}\n`).join("")}` +
    `  (wasm mode: "${wasm}"). ${how}\n` +
    `  Or set { wasmPath } / { wasm: "<path>" } to point at an existing .wasm.`
  );
}

// The plain and the obfuscated build write to the same path, so sending somebody
// who ships the obfuscated VM to build:vm would swap it for a plain one, and this
// check would then accept that.
const OBFUSCATED_NOTE =
  "\n  Do not use `npm run build:vm` for this: it puts a plain, unobfuscated VM at the same path,\n" +
  "  and this plugin cannot tell the two apart.";
// build-obfuscated.sh ends with the runtime tests, which encrypt with the default.
const OBFUSCATED_KEY_NOTE =
  "\n  The tests at the end of that build only know the public default key, so they fail with any\n" +
  "  other one. The VM has been written by then.";

// Packing refuses a VM that does not open modules with the default key. So if the one in
// this package does not, and the package was installed, the compiler that was installed
// with it is of another version.
const VERSIONS_NOTE =
  "\n  If you installed the packages: @ts2vault/vite, @ts2vault/compiler and @ts2vault/runtime have to\n" +
  "  be the same version. This shows which ones you have:\n" +
  "    npm ls @ts2vault/vite @ts2vault/compiler @ts2vault/runtime";

// Name the likely cause for each file. Says where the key came from, never what
// it is.
function explainRejected({ wasm }, rejected, keyB, keySource) {
  const usesDefault = keyB === DEFAULT_KEY_B;
  const verdict = ({ vm }) => {
    if (usesDefault) return "built with a custom TS2VAULT_KEY_B, or by another ts2vault version";
    if (opensWithKey(vm, DEFAULT_KEY_B)) return "built with the public default key";
    return "built with a different key, or by another ts2vault version";
  };
  const files = rejected.map((r) => `    ${r.path}\n      ${verdict(r)}\n`).join("");
  const obfuscated = wasm === "obfuscated";
  const otherVersion = rejected.some(
    ({ path, vm }) => path === BUNDLED_WASM && !opensWithKey(vm, DEFAULT_KEY_B),
  );
  // After an update the checkout is still at the version before, and a VM from there fails again.
  const checkout = rejected.every(({ vm }) => opensWithKey(vm, DEFAULT_KEY_B))
    ? "the ts2vault checkout"
    : "a ts2vault checkout of the same version as this plugin,\n ";
  const fix = usesDefault
    ? "set TS2VAULT_KEY_B here to the value the VM was built with, or rebuild the VM\n" +
      `  (${obfuscated ? "the obfuscated build, see tools/README.md" : "npm run build:vm"}) ` +
      "from the same ts2vault version as this plugin."
    : `rebuild the VM in ${checkout} with the SAME value in the environment\n` +
      (obfuscated
        ? "  (the obfuscated build, see tools/README.md: docker run -e TS2VAULT_KEY_B ...)."
        : "  (TS2VAULT_KEY_B=... npm run build:vm).") +
      " If this app\n  does not use that checkout, also point { wasmPath } at the result:\n" +
      `  ${CRATE_WASM}`;
  return (
    "key mismatch or stale VM: the VM wasm cannot open the modules this build produces, so the\n" +
    `  app could not start. The build encrypts with ${keySource}, but the VM was\n${files}` +
    `  Fix: ${fix}` +
    (otherVersion ? VERSIONS_NOTE : "") +
    (obfuscated ? OBFUSCATED_NOTE + (usesDefault ? "" : OBFUSCATED_KEY_NOTE) : "")
  );
}

/**
 * Pick the wasm to ship and check that it opens modules encrypted with `keyB`.
 *
 * With `wasm: "plain"` there can be two files: the copy bundled in this package
 * and the crate build. After the VM was rebuilt with a private key only the
 * second one matches, so take the first that works rather than the first that
 * exists. There is no guessing in that: a wasm that fails the check could not
 * run the app at all. An explicit path is never replaced by another file.
 *
 * @param {{ wasm: string, wasmPath?: string, root: string }} where
 * @param {{ keyB: number, keySource: string, notice: (msg: string) => void }} key
 * @returns {Promise<{ path: string, bytes: Uint8Array, vm: WebAssembly.Module }>}
 */
export async function selectVm(where, { keyB, keySource, notice }) {
  const paths = candidates(where);
  const found = paths.filter((p) => existsSync(p));
  if (found.length === 0) throw new Error(explainMissing(where, paths));

  const rejected = [];
  for (const path of found) {
    const bytes = await readFile(path);
    let vm;
    let works;
    try {
      vm = new WebAssembly.Module(bytes);
      works = opensWithKey(vm, keyB);
    } catch (e) {
      throw new Error(`${path} is not a ts2vault VM wasm: ${e.message}`, { cause: e });
    }
    if (works) {
      if (rejected.length) {
        notice(
          `using the VM wasm at ${path}: the one at ${rejected[0].path} does not accept this ` +
            "build's key (or is from another version).",
        );
      }
      return { path, bytes, vm };
    }
    rejected.push({ path, vm });
  }
  throw new Error(explainRejected(where, rejected, keyB, keySource));
}
