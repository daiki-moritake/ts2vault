// Finding the VM wasm for `--copy-wasm`, and proving that it opens the module it
// is copied for. The Vite plugin does the same for a Vite build (vm.js there; keep
// the two in step): a VM with another key, or from another version, loads nothing,
// and otherwise the first to notice would be a visitor.

import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The VM wasm files that may be there, best first. */
export function candidates(cwd = process.cwd()) {
  const found = [];
  // The copy inside an installed @ts2vault/vite. Look from the project first: the
  // compiler does not depend on the plugin, so a strict package manager (or a
  // global install of this CLI) does not let the compiler itself see it.
  for (const from of [join(cwd, "package.json"), fileURLToPath(import.meta.url)]) {
    try {
      const pkg = createRequire(from).resolve("@ts2vault/vite/package.json");
      found.push(resolve(dirname(pkg), "wasm/ts2vault_vm.wasm"));
    } catch {
      // not installed there
    }
  }
  // The crate build of the checkout this file is in, if it is in one.
  found.push(
    fileURLToPath(
      new URL(
        "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
        import.meta.url,
      ),
    ),
  );
  return [...new Set(found)].filter((p) => existsSync(p));
}

/** Whether the VM in the file `path` can load a compile() result. */
export function opens(path, { module, seed, nonce }) {
  let vm;
  try {
    vm = new WebAssembly.Module(readFileSync(path));
  } catch (e) {
    if (e instanceof WebAssembly.CompileError) return false; // not a wasm file
    throw e;
  }
  try {
    const { c, d, memory } = new WebAssembly.Instance(vm, {}).exports;
    const ptr = c(module.length);
    new Uint8Array(memory.buffer, ptr, module.length).set(module);
    return d(ptr, module.length, seed, nonce) !== 0;
  } catch {
    return false; // some other wasm: it needs imports, lacks our exports, or crashed
  }
}
