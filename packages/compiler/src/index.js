// ts2vault compiler — public API.
//
//   compile(source, { seed }) -> { module: Uint8Array, seed, globals, info }
//
// `module` is the *encrypted* .b2v byte buffer ready to ship to the VM via the
// runtime's `d(ptr, len, seed)` boundary call. `globals` is the ordered list of
// state slot names so the runtime/app can map names <-> indices (names never
// cross the wasm boundary; they stay on the JS build/app side only).

import {
  compileSource,
  CompileError,
  framePosition,
  isStackOverflow,
  TOO_DEEP,
} from "./frontend-ts.js";
import { generate } from "./codegen.js";
import { flatten } from "./flatten.js";
import { Assembler, CodeTooLarge, DEFAULT_SPLIT_DEPTH, MAX_CODE_BYTES } from "./assembler.js";
import { stackNeed, codeByFunction, STACK_CAP, STACK_RESERVE } from "./limits.js";
import { xorInPlace, keySchedule3, DEFAULT_KEY_B } from "./crypto.js";
import { VERSION } from "./opcodes.js";
import { resolveProfile, DEFAULT_PROFILE } from "./profiles.js";

/**
 * @param {string} source  ts2vault logic source
 * @param {{ seed?: number, layoutSeed?: number, flattenSeed?: number,
 *           hashSeed?: number, keyB?: number, nonce?: number,
 *           profile?: "none"|"light"|"balanced"|"max", flatten?: boolean,
 *           flattenChunk?: number, weave?: boolean, weaveRate?: number,
 *           splitDepth?: number, fuse?: boolean, fuseRate?: number,
 *           srcMap?: boolean }} [opts]
 *   `profile` (M83, default "balanced") is a named protection-STRENGTH preset
 *   that expands to the obfuscation dials below: "none" (encryption + opcode
 *   permutation only — no flatten/weave/fuse/split), "light" (flatten on, sparse
 *   weave/fuse, shallow split — cheap, for hot code), "balanced" (the historical
 *   default; a build naming no profile is byte-identical to one from before
 *   profiles existed), "max" (heavy flatten/weave/fuse/split — for a rarely-run
 *   sensitive core). Any individual dial passed explicitly WINS over the profile,
 *   so the per-dial API below is unchanged. It is a strength dial on the one VM,
 *   not a different VM or cipher (see docs/security.md §10).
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
 *   higher size and per-tick step cost. `splitDepth` (M44-D,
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
 *   the per-op fuse probability. Both rates hold for code that runs once per tick;
 *   in loops, repeatedly called functions and big modules they are lower (see
 *   LOOP_WEAVE_DIVISOR and DENSE_CODE_BYTES in assembler.js). For a lighter module
 *   pass lower rates. `srcMap: false` (M36)
 *   leaves the returned `srcMap` table empty; the module bytes do not change.
 * @returns {{ module: Uint8Array, seed: number, layoutSeed: number,
 *            flattenSeed: number, hashSeed: number, keyB: number, nonce: number,
 *            globals: string[], globalIndex: Map<string,number>,
 *            plaintextSize: number, srcMap: object[], report: object }}
 * @throws {CompileError} for source outside the subset, or over a fixed limit
 *   (code size, operand stack; see limits.js)
 */
export function compile(source, opts = {}) {
  // Per-build seeds want unpredictability (they are the independence-of-builds
  // guarantee), so draw from a CSPRNG when one is available, over the full u32
  // range. Math.random() (not a CSPRNG) is only the fallback for a host without
  // Web Crypto. Explicitly-passed seeds below bypass this, so reproducible and
  // test builds are unaffected.
  const rand = () => {
    const webcrypto = globalThis.crypto;
    if (webcrypto && typeof webcrypto.getRandomValues === "function") {
      const a = new Uint32Array(1);
      webcrypto.getRandomValues(a);
      return a[0] >>> 0;
    }
    return (Math.random() * 0x100000000) >>> 0;
  };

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

  // M83: resolve the protection profile into the concrete obfuscation dials.
  // `profile` (default "balanced") picks a baseline; any dial passed explicitly
  // (flatten/weave/weaveRate/fuse/fuseRate/splitDepth) still wins over it, so the
  // old per-dial API keeps working unchanged. "balanced" reproduces the historical
  // defaults exactly, so a build that names no profile is byte-identical to before.
  const shape = resolveProfile(opts.profile, {
    flatten: opts.flatten,
    weave: opts.weave,
    weaveRate: opts.weaveRate,
    fuse: opts.fuse,
    fuseRate: opts.fuseRate,
    splitDepth: opts.splitDepth,
  });
  const asm = new Assembler(program.globals.length, layoutSeed, {
    weave: shape.weave,
    weaveRate: shape.weaveRate,
    splitDepth: shape.splitDepth,
    fuse: shape.fuse,
    fuseRate: shape.fuseRate,
  });
  let plaintext;
  try {
    const linear = generate(program);
    checkStack(program, linear, asm.splitDepth);
    // Control-flow flattening on by default: scrambles the program into a
    // dispatcher loop so the bytecode's structure isn't readable linearly.
    // `shape.flatten` comes from the resolved profile (an explicit `flatten`
    // option still overrides it, via resolveProfile above).
    const instrs = !shape.flatten
      ? linear
      : flatten(
          program,
          flattenSeed,
          opts.flattenChunk !== undefined ? { chunk: opts.flattenChunk } : {},
        );
    plaintext = asm.assemble(instrs);
  } catch (e) {
    if (e instanceof CodeTooLarge || isStackOverflow(e)) throw oversize(e, source);
    throw e;
  }
  const plaintextSize = plaintext.length;

  // M54: protection report. The assembler counted what each obfuscation pass did
  // (a side channel; never in the module bytes). compile() adds the facts it owns
  // — the resolved profile, flattening (decided here) and the split-key at-rest
  // encryption — so a build tool can show "what protection was applied" with the
  // dynamic-tracing caveat. `profile` is the name as resolved (default when none
  // was named); an explicit dial override can still make the shape differ from the
  // named profile's baseline, which is why the per-pass counts are also reported.
  const report = {
    ...asm.report,
    profile: opts.profile === undefined ? DEFAULT_PROFILE : opts.profile,
    flattenEnabled: shape.flatten,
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

// Refuse a program that cannot fit the VM's operand stack: it would build, load,
// and then trap with stack-overflow on the tick that takes its deepest path.
function checkStack(program, linear, splitDepth) {
  const { slots, path } = stackNeed(linear);
  // A deeper constant split pushes one more value per level.
  const reserve = STACK_RESERVE + Math.max(0, splitDepth - DEFAULT_SPLIT_DEPTH);
  if (slots + reserve <= STACK_CAP) return;
  const calls = path.length > 1 ? ` along ${path.map((f) => `${f}()`).join(" -> ")}` : "";
  throw new CompileError(
    `\`tick()\` needs ${slots} operand-stack slots at its deepest point${calls} (locals, arguments and intermediate values); at most ${STACK_CAP - reserve} are available — use fewer locals, or keep the values in a state array`,
    program.positionOf(path[path.length - 1]),
  );
}

// Turn "the code does not fit" into an error that says where the code comes
// from. Only reached on failure, so it may compile the source once more to get
// the source positions a build with `srcMap: false` left out.
function oversize(e, source) {
  const program = compileSource(source);
  const functions = codeByFunction(program);
  const [largest] = functions;
  const { src } = largest.statement;
  const at = src && framePosition(source, src.line, src.col);
  if (isStackOverflow(e)) return new CompileError(TOO_DEEP, at);
  const total = functions.reduce((sum, f) => sum + f.bytes, 0);
  const share = (bytes) => `${Math.round((100 * bytes) / total)}% of the code`;
  // One dominant statement (a big table, a switch, a hash) is the thing to
  // change; otherwise it is the function as a whole.
  const one = at && largest.statement.bytes * 4 >= total;
  const where = one
    ? `the statement at line ${src.line}, in ${largest.name}() (${share(largest.statement.bytes)})`
    : `${largest.name}() (${share(largest.bytes)})`;
  return new CompileError(
    `code too large for u16 jump targets: ${e.bytes} bytes, and a module holds at most ${MAX_CODE_BYTES}. The largest part is ${where}. Every case of a switch, element of a const array that is iterated or read with a runtime index, and element of a hash() costs code; the total also moves by up to about 10% with the random seeds of each build`,
    one ? at : program.positionOf(largest.name),
  );
}

export { CompileError };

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

// M83: protection profiles — named strength presets for compile()'s `profile`
// option, and the resolver that expands a name (+ explicit dial overrides) into
// the concrete dials. Re-exported so a build tool (the Vite plugin, the CLI) can
// list the profile names and resolve them the same way compile() does.
export { PROFILES, PROFILE_NAMES, DEFAULT_PROFILE, resolveProfile } from "./profiles.js";
