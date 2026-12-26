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
import { VERSION } from "./opcodes.js";

/**
 * @param {string} source  ts2vault logic source
 * @param {{ seed?: number, layoutSeed?: number, flattenSeed?: number,
 *           hashSeed?: number, keyB?: number, nonce?: number, flatten?: boolean,
 *           flattenChunk?: number, weave?: boolean, weaveRate?: number,
 *           splitDepth?: number, fuse?: boolean, fuseRate?: number }} [opts]
 *   `seed` drives at-rest encryption (this is `seedA`, which rides in the
 *   bundle); `layoutSeed` drives the per-build opcode permutation; `flattenSeed`
 *   drives control-flow flattening; `hashSeed` (M43-B) keys the hash() finalizer
 *   so the same secret hashes to a different i32 per build (breaking cross-build
 *   analysis reuse — NOT a brute-force defense; see hash.js). All default to
 *   random per build and are independent. `hashSeed: 0` disables hash keying
 *   (the original unkeyed triple32). `keyB` is the split-key secret (`seedB`) that is *also embedded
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
 *   pre-M21 shape) at a higher step cost per tick. `weave` (M33) defaults to
 *   true: it threads inert, net-zero dummy-op snippets through the stream so a
 *   disassembly no longer reads as all-live code. `weaveRate` (in (0,1), default
 *   DEFAULT_WEAVE_RATE) tunes how often; higher means more obfuscation at a
 *   higher per-tick step cost (multiplied inside hot loops). `splitDepth` (M44-D,
 *   §4-4) is how many times a split constant addend may itself be re-split (an
 *   integer >= 0, default DEFAULT_SPLIT_DEPTH): 0 reproduces M30's single-level
 *   split, higher turns a split constant into a deeper arithmetic tree whose
 *   leaves — the only pool entries — carry no obvious relation to the constant,
 *   at a modest size/step cost. `fuse` (M45, handler semantic merging / Loki
 *   core 2) defaults to TRUE (since M45-E): each poolable pure binary op
 *   (ADD/SUB/MUL/BAND/BOR/BXOR/SHL/SHR) is rewritten into an opaque-keyed FUSE
 *   superoperator so a static 1:1 opcode→semantics read no longer holds (docs/
 *   design/handler-semantic-merging.md). The rewrite is SMT-proven (M45-D). Pass
 *   `fuse: false` to disable. `fuseRate` (in (0,1), default DEFAULT_FUSE_RATE) is
 *   the per-op fuse probability outside loops; inside a loop body it is divided by
 *   FUSE_LOOP_DIVISOR, because each FUSE adds an opaque-key run that costs once per
 *   iteration (the same hot-loop limiting weave does).
 * @returns {{ module: Uint8Array, seed: number, layoutSeed: number,
 *            flattenSeed: number, hashSeed: number, keyB: number, nonce: number,
 *            globals: string[], globalIndex: Map<string,number>,
 *            plaintextSize: number }}
 */
export function compile(source, opts = {}) {
  const rand = () => (Math.random() * 0xffffffff) >>> 0;

  // M43-B: per-build finalizer key for hash(). Like the other seeds it is random
  // per build (so each build's hash() constants differ, breaking cross-build
  // analysis reuse), and like them it is overridable for reproducible builds.
  // `hashSeed: 0` explicitly disables keying (the original unkeyed triple32).
  // It must be chosen BEFORE compileSource, because the frontend folds
  // `hash("literal")` and unrolls `hash(buf, N)` with this key during compile.
  const hashSeed = opts.hashSeed !== undefined ? opts.hashSeed >>> 0 : rand();

  // M36: source-position tagging is on by default; `srcMap: false` turns it off
  // (the no-marker path, used by the byte-identical tests). It only affects the
  // returned `srcMap` table, never the module bytes.
  const program = compileSource(source, { srcMap: opts.srcMap !== false, hashSeed });

  const seed = opts.seed !== undefined ? opts.seed >>> 0 : rand();
  const layoutSeed = opts.layoutSeed !== undefined ? opts.layoutSeed >>> 0 : rand();
  const flattenSeed = opts.flattenSeed !== undefined ? opts.flattenSeed >>> 0 : rand();
  const keyB = opts.keyB !== undefined ? opts.keyB >>> 0 : DEFAULT_KEY_B;
  const nonce = opts.nonce !== undefined ? opts.nonce >>> 0 : 0;

  // Control-flow flattening on by default: scrambles the program into a
  // dispatcher loop so the bytecode's structure isn't readable linearly.
  const instrs =
    opts.flatten === false
      ? generate(program)
      : flatten(
          program,
          flattenSeed,
          opts.flattenChunk !== undefined ? { chunk: opts.flattenChunk } : {},
        );

  const asmOpts = {};
  if (opts.weave !== undefined) asmOpts.weave = opts.weave;
  if (opts.weaveRate !== undefined) asmOpts.weaveRate = opts.weaveRate;
  if (opts.splitDepth !== undefined) asmOpts.splitDepth = opts.splitDepth;
  if (opts.fuse !== undefined) asmOpts.fuse = opts.fuse;
  if (opts.fuseRate !== undefined) asmOpts.fuseRate = opts.fuseRate;
  const asm = new Assembler(program.globals.length, layoutSeed, asmOpts);
  const plaintext = asm.assemble(instrs);
  const plaintextSize = plaintext.length;

  // M54: protection report. The assembler counted what each obfuscation pass did
  // (a side channel; never in the module bytes). compile() adds the facts it owns
  // — flattening (decided here) and the split-key at-rest encryption — so a build
  // tool can show "what protection was applied" with the dynamic-tracing caveat.
  const report = {
    ...asm.report,
    flattenEnabled: opts.flatten !== false,
    encryption: "split-key (seedA in bundle + seedB in wasm)",
    bytecodeVersion: VERSION,
  };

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
    hashSeed,
    keyB,
    nonce,
    globals: program.globals,
    globalIndex: program.globalIndex,
    plaintextSize,
    // M36: pc->{line,col} table for runtime trap reporting. JS-side only (never
    // encrypted into `module`). Empty when srcMap is disabled.
    srcMap: asm.srcMap || [],
    // M54: obfuscation statistics ("protection report"). A side channel for build
    // tooling; never part of `module`. See the Assembler.report fields.
    report,
  };
}

export { CompileError } from "./frontend-ts.js";

// Portable-artifact (de)serialization — the bundler-agnostic bridge used by the
// `ts2vault compile` CLI and by any consumer that carries compiled logic as a
// `.vault.json` instead of going through the Vite plugin. Pure data-shuffling;
// never re-compiles or changes an emitted byte.
export { serializeArtifact, deserializeArtifact, ARTIFACT_FORMAT } from "./artifact.js";

// The current bytecode wire-format VERSION, re-exported so a consumer (e.g. the
// playground's Bytecode pane) can display it without hardcoding a number that
// goes stale when a new opcode bumps it. See src/opcodes.js. (Imported at the top
// for compile()'s report; re-exported here as part of the public API.)
export { VERSION };
