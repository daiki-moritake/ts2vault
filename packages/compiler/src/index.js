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
import { xorInPlace, keySchedule3, DEFAULT_KEY_B } from "./crypto.js";

/**
 * @param {string} source  ts2vault logic source
 * @param {{ seed?: number, layoutSeed?: number, flattenSeed?: number,
 *           keyB?: number, nonce?: number, flatten?: boolean,
 *           flattenChunk?: number }} [opts]
 *   `seed` drives at-rest encryption (this is `seedA`, which rides in the
 *   bundle); `layoutSeed` drives the per-build opcode permutation; `flattenSeed`
 *   drives control-flow flattening. All default to random per build and are
 *   independent. `keyB` is the split-key secret (`seedB`) that is *also embedded
 *   in the wasm VM*; the effective keystream seed is `keySchedule3(seed, keyB,
 *   nonce)`, so the bundle-side `seed` alone cannot decrypt a module. `keyB`
 *   MUST match the value baked into the VM (its build.rs `TS2VAULT_KEY_B`); it
 *   defaults to the shared `DEFAULT_KEY_B`. `nonce` is a per-session key
 *   rotation (M12): 0 (default) reproduces the plain split-key behavior; a
 *   nonzero value must equal the nonce the host passes to the VM at load, so a
 *   module encrypted for one session's nonce fails to load under another.
 *   `flatten` defaults to true. `flattenChunk` (M21) is the most statements
 *   the flattener merges into one block (an integer >= 1, default 3); smaller
 *   means more, shorter dispatcher arms (1 = one statement per block, the
 *   pre-M21 shape) at a higher step cost per tick.
 * @returns {{ module: Uint8Array, seed: number, layoutSeed: number,
 *            flattenSeed: number, keyB: number, nonce: number, globals: string[],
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
  const keyB = opts.keyB !== undefined ? opts.keyB >>> 0 : DEFAULT_KEY_B;
  const nonce = opts.nonce !== undefined ? opts.nonce >>> 0 : 0;

  // Control-flow flattening on by default: scrambles the program into a
  // dispatcher loop so the bytecode's structure isn't readable linearly.
  const instrs =
    opts.flatten === false
      ? generate(program)
      : flatten(program, flattenSeed, opts.flattenChunk !== undefined ? { chunk: opts.flattenChunk } : {});

  const asm = new Assembler(program.globals.length, layoutSeed);
  const plaintext = asm.assemble(instrs);
  const plaintextSize = plaintext.length;

  // Encrypt the *whole* module buffer (header included) so the magic bytes and
  // the layout_seed are not a plaintext tell. The effective key is the split-key
  // schedule of the bundle-side `seed` and the wasm-embedded `keyB`; the VM runs
  // the same schedule at load, so the bundle alone can't reconstruct the key.
  const module = plaintext.slice();
  xorInPlace(keySchedule3(seed, keyB, nonce), module);

  return {
    module,
    seed,
    layoutSeed,
    flattenSeed,
    keyB,
    nonce,
    globals: program.globals,
    globalIndex: program.globalIndex,
    plaintextSize,
  };
}

export { CompileError } from "./frontend-ts.js";
