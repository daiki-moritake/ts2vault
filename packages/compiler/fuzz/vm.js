// Runs a compiled module on the real wasm VM, for tests and tools that need the
// answer the shipped VM gives rather than a model of it.

import { readFileSync } from "node:fs";
import { compile } from "../src/index.js";
import { VaultModule } from "../../runtime/src/index.js";

const WASM = new URL(
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
  import.meta.url,
);

let wasmModule;

/** A fresh VM instance with nothing loaded: `{ exports, memory }`. */
export function newVm() {
  if (!wasmModule) {
    let bytes;
    try {
      bytes = readFileSync(WASM);
    } catch (e) {
      throw new Error("the VM wasm is missing; run `npm run build:vm` first", { cause: e });
    }
    wasmModule = new WebAssembly.Module(bytes);
  }
  const { exports } = new WebAssembly.Instance(wasmModule, {});
  return { exports, memory: exports.memory };
}

/** Load a compile() result into a VM (a fresh one by default). */
export function load(compiled, vm = newVm()) {
  return VaultModule.create(vm, compiled.module, compiled.seed, compiled.globalIndex);
}

/** The two code generators, each a set of compile() options. */
export const CODEGENS = [{ flatten: true }, { flatten: false }];

/**
 * Compile `src` with each code generator, set `state`, run one tick, and return
 * what each saw: `[{ trap, state }, ...]`, `state` being every slot by name.
 */
export function runTick(src, state = {}, opts = {}) {
  return CODEGENS.map((gen) => {
    const compiled = compile(src, { ...gen, ...opts });
    const m = load(compiled);
    for (const [name, v] of Object.entries(state)) m.set(name, v);
    const trap = m.tick();
    const slots = m.snapshot();
    return { trap, state: Object.fromEntries(compiled.globals.map((g, i) => [g, slots[i]])) };
  });
}
