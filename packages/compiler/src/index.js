// ts2vault compiler — public API.
//
//   compile(source, { seed }) -> { module: Uint8Array, seed, globals, info }
//
// `module` is the *encrypted* .b2v byte buffer ready to ship to the VM via the
// runtime's `d(ptr, len, seed)` boundary call. `globals` is the ordered list of
// state slot names so the runtime/app can map names <-> indices (names never
// cross the wasm boundary; they stay on the JS build/app side only).

import { compileSource } from "./frontend.js";
import { generate } from "./codegen.js";
import { Assembler } from "./assembler.js";
import { xorInPlace } from "./crypto.js";

/**
 * @param {string} source  ts2vault logic source
 * @param {{ seed?: number }} [opts]
 * @returns {{ module: Uint8Array, seed: number, globals: string[],
 *            globalIndex: Map<string,number>, plaintextSize: number }}
 */
export function compile(source, opts = {}) {
  const program = compileSource(source);
  const instrs = generate(program);

  const asm = new Assembler(program.globals.length);
  const plaintext = asm.assemble(instrs);
  const plaintextSize = plaintext.length;

  // Seed: caller-provided (reproducible builds) or random per build.
  const seed =
    opts.seed !== undefined ? opts.seed >>> 0 : (Math.random() * 0xffffffff) >>> 0;

  // Encrypt the *whole* module buffer (header included) so the magic bytes are
  // not a plaintext tell. The VM decrypts the whole buffer before parsing.
  const module = plaintext.slice();
  xorInPlace(seed, module);

  return {
    module,
    seed,
    globals: program.globals,
    globalIndex: program.globalIndex,
    plaintextSize,
  };
}

export { CompileError } from "./frontend.js";
