// ts2vault compiler — public API.
//
//   compile(source, { seed }) -> { module: Uint8Array, seed, globals, info }
//
// `module` is the *encrypted* .b2v byte buffer ready to ship to the VM via the
// runtime's `d(ptr, len, seed)` boundary call. `globals` is the ordered list of
// state slot names so the runtime/app can map names <-> indices (names never
// cross the wasm boundary; they stay on the JS build/app side only).

import { compileSource } from "./frontend-ts.js";
import { generate } from "./codegen.js";
import { flatten } from "./flatten.js";
import { Assembler } from "./assembler.js";
import { xorInPlace } from "./crypto.js";

/**
 * @param {string} source  ts2vault logic source
 * @param {{ seed?: number, layoutSeed?: number, flattenSeed?: number,
 *           flatten?: boolean }} [opts]
 *   `seed` drives at-rest encryption; `layoutSeed` drives the per-build opcode
 *   permutation; `flattenSeed` drives control-flow flattening (block ids +
 *   layout scramble). All default to random per build and are independent.
 *   `flatten` defaults to true; pass false to emit straight-line bytecode
 *   (useful for debugging/inspection).
 * @returns {{ module: Uint8Array, seed: number, layoutSeed: number,
 *            flattenSeed: number, globals: string[],
 *            globalIndex: Map<string,number>, plaintextSize: number }}
 */
export function compile(source, opts = {}) {
  const program = compileSource(source);

  const rand = () => (Math.random() * 0xffffffff) >>> 0;
  const seed = opts.seed !== undefined ? opts.seed >>> 0 : rand();
  const layoutSeed =
    opts.layoutSeed !== undefined ? opts.layoutSeed >>> 0 : rand();
  const flattenSeed =
    opts.flattenSeed !== undefined ? opts.flattenSeed >>> 0 : rand();

  // Control-flow flattening on by default: scrambles the program into a
  // dispatcher loop so the bytecode's structure isn't readable linearly.
  const instrs =
    opts.flatten === false ? generate(program) : flatten(program, flattenSeed);

  const asm = new Assembler(program.globals.length, layoutSeed);
  const plaintext = asm.assemble(instrs);
  const plaintextSize = plaintext.length;

  // Encrypt the *whole* module buffer (header included) so the magic bytes and
  // the layout_seed are not a plaintext tell. The VM decrypts before parsing.
  const module = plaintext.slice();
  xorInPlace(seed, module);

  return {
    module,
    seed,
    layoutSeed,
    flattenSeed,
    globals: program.globals,
    globalIndex: program.globalIndex,
    plaintextSize,
  };
}

export { CompileError } from "./frontend-ts.js";
