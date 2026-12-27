// Type declarations for @ts2vault/compiler (the package's `.` entry point).
//
// The compiler is authored in hand-written JS (src/*.js); these declarations
// are hand-written to match its public API exactly. They are NOT generated.
// Keep them in sync with src/index.js when the public surface changes.
//
// This types ONLY the public boundary (`compile` + `CompileError`); the AST,
// IR, codegen, flattener and assembler are internal and intentionally not
// exported.

/**
 * A named protection-STRENGTH preset (M83): a bundle of the obfuscation dials,
 * from least to most. It is a strength dial on the one VM, NOT a different VM or
 * cipher (see docs/security.md §10).
 *
 * - `none` — encryption + per-build opcode permutation only; no flattening,
 *   weaving, fusion or constant splitting. Smallest and fastest.
 * - `light` — flattening on, sparse weave/fuse, shallow split. For hot code.
 * - `balanced` — the historical default. A build that names no profile is
 *   byte-identical to one from before profiles existed.
 * - `max` — heavy flatten/weave/fuse/split. For a rarely-run sensitive core.
 */
export type ProtectionProfile = "none" | "light" | "balanced" | "max";

/** Options for {@link compile}. All fields are optional. */
export interface CompileOptions {
  /**
   * Protection-strength preset (M83); default `"balanced"`. Expands to the
   * obfuscation dials below. Any individual dial passed explicitly WINS over the
   * profile, so you can start from `"max"` and still lower one rate. See
   * {@link ProtectionProfile}.
   */
  profile?: ProtectionProfile;
  /**
   * At-rest encryption seed (this is `seedA`, which rides in the bundle).
   * Unsigned 32-bit; defaults to a random value per build.
   */
  seed?: number;
  /** Per-build opcode-permutation seed. Unsigned 32-bit; random by default. */
  layoutSeed?: number;
  /** Control-flow-flattening seed. Unsigned 32-bit; random by default. */
  flattenSeed?: number;
  /**
   * Per-build key of the `hash()` finalizer (M43-B): the same secret hashes to a
   * different i32 in every build. Unsigned 32-bit; random by default. `0`
   * disables keying. A reproducible build must pin it along with the other three
   * seeds. It is not a defense against brute force (docs/design/hash-reduction.md).
   */
  hashSeed?: number;
  /**
   * Split-key secret (`seedB`) that is ALSO embedded in the wasm VM. The
   * effective keystream seed is `keySchedule3(seed, keyB, nonce)`, so the
   * bundle-side `seed` alone cannot decrypt a module. MUST match the value
   * baked into the VM (its build.rs `TS2VAULT_KEY_B`). Defaults to the shared
   * `DEFAULT_KEY_B`.
   */
  keyB?: number;
  /**
   * Per-session key rotation (M12). `0` (default) reproduces the plain
   * split-key behavior; a nonzero value must equal the nonce the host passes to
   * the VM at load, so a module encrypted for one session's nonce fails to load
   * under another.
   */
  nonce?: number;
  /**
   * Control-flow flattening. `true` (default) scrambles the program into a
   * dispatcher loop; `false` emits straight-line bytecode (useful for
   * debugging).
   */
  flatten?: boolean;
  /**
   * The most statements the flattener merges into one block (M21). An integer
   * `>= 1`, default `3`. Smaller means more, shorter dispatcher arms (`1` = one
   * statement per block, the pre-M21 shape) at a higher step cost per tick.
   */
  flattenChunk?: number;
  /**
   * Dummy-op weaving (M33): thread inert instruction snippets through the code.
   * Default `true`.
   */
  weave?: boolean;
  /**
   * Probability of a snippet before any one instruction, in `(0, 1)`. Default
   * `1/16`. Higher costs more bytes and more steps per tick.
   *
   * This is the rate for code that runs once per tick. In a loop, or in a function
   * that a loop calls, it is divided by 8; in a function called n times, by n (at
   * most 8). A module of more than about 32 KB of code gets less outside loops too,
   * so that a big program still fits.
   */
  weaveRate?: number;
  /**
   * How many times a split constant addend may itself be split (M44-D). An
   * integer `>= 0`, default `2`. Higher costs code size and steps.
   */
  splitDepth?: number;
  /**
   * Handler merging (M45): rewrite pure binary ops into opaque-keyed `FUSE`
   * superoperators. Default `true`.
   */
  fuse?: boolean;
  /**
   * Probability of fusing an eligible op, in `(0, 1)`. Default `1/2`. It is lowered
   * for loops, repeated calls and big modules as {@link weaveRate} is.
   */
  fuseRate?: number;
  /**
   * Build the {@link CompileResult.srcMap} table. Default `true`; `false` leaves
   * it empty. It never affects the module bytes.
   */
  srcMap?: boolean;
}

/**
 * One entry of the pc-to-source table: the code from byte offset `pc` up to the
 * next entry comes from this 1-based `.ts2` line and column.
 */
export interface SourceMapEntry {
  pc: number;
  line: number;
  col: number;
}

/** The result of {@link compile}. */
export interface CompileResult {
  /**
   * The ENCRYPTED `.b2v` byte buffer, ready to ship to the VM via the runtime's
   * `d(ptr, len, seed, nonce)` boundary call.
   */
  module: Uint8Array;
  /** The at-rest encryption seed used (echoed, resolved from opts or random). */
  seed: number;
  /** The opcode-permutation seed used. */
  layoutSeed: number;
  /** The control-flow-flattening seed used. */
  flattenSeed: number;
  /** The `hash()` finalizer key used (`0` when keying is off). */
  hashSeed: number;
  /** The split-key secret used (the resolved `keyB`). */
  keyB: number;
  /** The per-session nonce used (`0` when no rotation). */
  nonce: number;
  /**
   * Ordered list of state-slot names, so the runtime/app can map names to
   * indices. Names never cross the wasm boundary; they stay on the JS side.
   */
  globals: string[];
  /** Name -> slot-index map (the same information as {@link globals}). */
  globalIndex: Map<string, number>;
  /** Size in bytes of the plaintext module before encryption. */
  plaintextSize: number;
  /**
   * Trap position table (M36): pass it to the runtime's `VaultModule.create` as
   * the last argument to have traps reported as `.ts2` lines. Positions only, no
   * source text, and not part of `module`. Empty with `srcMap: false`.
   */
  srcMap: SourceMapEntry[];
  /**
   * A protection report (M54): a tally of the obfuscation actually applied to
   * this module. Always present and computed as a pure side channel — it is
   * derived from the compile and does NOT influence the emitted bytes. It counts
   * what was applied. That is not a measure of how hard the result is to break,
   * and it asserts no de-obfuscation cost in time or money.
   */
  report: ProtectionReport;
}

/** The obfuscation tally returned on {@link CompileResult.report} (M54). */
export interface ProtectionReport {
  /**
   * The protection profile this module was built with (M83): the name as
   * resolved, i.e. the default `"balanced"` when the caller named none.
   * Explicit per-dial overrides are reflected in the individual `*Enabled`
   * flags and counts below, not in this name.
   */
  profile: ProtectionProfile;
  /**
   * VM instructions the source compiled to, counted BEFORE the assembler's
   * obfuscation passes add theirs. With flattening on it includes the dispatcher
   * and its decoy arms.
   */
  realOps: number;
  /** FUSE superoperators emitted. */
  fuseEmitted: number;
  /** MBA (mixed boolean-arithmetic) rewrites applied. */
  mbaRewrites: number;
  /** Constants that were split into a compute tree. */
  constsSplit: number;
  /** Leaf constants produced by splitting. */
  splitLeaves: number;
  /** Dummy-op decoy snippets woven in. */
  weaveSnippets: number;
  /** Final constant-pool size. */
  poolSize: number;
  /** Immediates left in the clear (should be 0 — all are masked/split). */
  plaintextImmediates: number;
  flattenEnabled: boolean;
  fuseEnabled: boolean;
  weaveEnabled: boolean;
  splitDepth: number;
  layoutSeed: number;
  /** Size of the code region. A module holds at most 65,535 bytes of code. */
  codeBytes: number;
  encryption: string;
  bytecodeVersion: number;
}

/**
 * Compile ts2vault logic source into encrypted bytecode.
 *
 * @param source  ts2vault logic source (a strict TypeScript subset; see
 *   docs/language.md).
 * @param opts    see {@link CompileOptions}.
 * @throws {CompileError} if the source is outside the supported subset, or does
 *   not fit a limit of the VM (code size, state slots, operand stack).
 */
export function compile(source: string, opts?: CompileOptions): CompileResult;

/**
 * Thrown by {@link compile} for source outside the supported subset. `message`
 * is the full decorated string; the raw fields below give the parts separately.
 */
export class CompileError extends Error {
  constructor(msg: string, pos?: { line?: number; column?: number; frame?: string });
  name: "CompileError";
  /** The message without the location/frame decoration. */
  reason: string;
  /** 1-based source line, when known. */
  line?: number;
  /** 1-based source column, when known. */
  column?: number;
  /** A rendered source-frame excerpt, when known. */
  frame?: string;
}

/**
 * The current bytecode wire-format VERSION a {@link compile} result targets.
 * Re-exported so a consumer can display it without hardcoding a number that
 * goes stale when a new opcode bumps it.
 */
export const VERSION: number;

/** The concrete dial set a {@link ProtectionProfile} expands to (M83). */
export interface ProfileShape {
  flatten: boolean;
  weave: boolean;
  weaveRate: number;
  fuse: boolean;
  fuseRate: number;
  splitDepth: number;
}

/**
 * The named protection profiles (M83), from least to most protection: a map
 * from each {@link ProtectionProfile} name to the dial set it expands to.
 */
export const PROFILES: Record<ProtectionProfile, ProfileShape>;

/** The profile {@link compile} uses when none is named (`"balanced"`). */
export const DEFAULT_PROFILE: ProtectionProfile;

/** The profile names, in order (the keys of {@link PROFILES}). */
export const PROFILE_NAMES: ProtectionProfile[];

/**
 * Resolve a profile name plus explicit dial overrides into the concrete
 * {@link ProfileShape} {@link compile} uses — the same resolution compile() does
 * internally. The profile sets the baseline; any dial present in `overrides`
 * (i.e. not `undefined`) WINS over it.
 * @throws if `name` is given but is not a known profile.
 */
export function resolveProfile(
  name: ProtectionProfile | undefined,
  overrides?: Partial<ProfileShape>,
): ProfileShape;

/**
 * The on-disk format version of a {@link PortableArtifact}. Independent of the
 * bytecode wire {@link VERSION} (which lives inside the module bytes).
 */
export const ARTIFACT_FORMAT: number;

/**
 * A JSON-safe, bundler-agnostic representation of a {@link CompileResult} — the
 * shape written by the `ts2vault compile` CLI and read by {@link deserializeArtifact}.
 * The `module` bytes are base64 and `globalIndex` is an entries array so the whole
 * thing survives `JSON.stringify`. The secret split-key half (`keyB`) is NOT included.
 */
export interface PortableArtifact {
  format: number;
  module: string;
  seed: number;
  nonce: number;
  globals: string[];
  globalIndex: Array<[string, number]>;
  /** Empty unless serialized with `srcMap: true`. */
  srcMap: SourceMapEntry[];
  /** Where the VM wasm is, relative to the artifact. Absent if it was not copied there. */
  wasm?: string;
  /** The bytecode format of the module, i.e. which VM can run it. */
  bytecodeVersion?: number;
  /** Only with `diagnostics: true`, like the two below. */
  plaintextSize?: number;
  build?: { layoutSeed: number; flattenSeed: number; hashSeed: number };
  report?: ProtectionReport;
}

/**
 * The runtime "logic object" {@link deserializeArtifact} returns — drop-in for
 * `VaultModule.create(vm, o.module, o.seed, o.globalIndex, o.nonce, o.srcMap)` and
 * for the 2nd argument of the runtime's VaultController / framework bindings.
 */
export interface ArtifactLogic {
  module: Uint8Array;
  seed: number;
  nonce: number;
  globals: string[];
  globalIndex: Map<string, number>;
  srcMap: SourceMapEntry[];
  /** The artifact's `wasm`, if it has one; `ts2vault compile --copy-wasm` writes it. */
  wasm?: string;
}

/**
 * Serialize a {@link compile} result to a JSON-safe {@link PortableArtifact}.
 * Pure data-shuffling — never re-compiles or changes an emitted byte.
 *
 * An artifact is meant to be served, so what only helps to take the module apart
 * is left out unless asked for:
 * @param opts.wasmPath where a consumer finds the VM wasm, relative to the artifact.
 *   Default `"ts2vault_vm.wasm"`; `null` leaves the field out.
 * @param opts.srcMap include the table that turns a trap into a `.ts2` line
 *   (default `false`). It also tells code that came from the source from decoys.
 * @param opts.diagnostics include `build` (the layout, flatten and hash seeds),
 *   `report` and `plaintextSize` (default `false`). `flattenSeed` gives the decoys
 *   away: keep such an artifact private.
 */
export function serializeArtifact(
  result: CompileResult,
  opts?: { wasmPath?: string | null; srcMap?: boolean; diagnostics?: boolean },
): PortableArtifact;

/**
 * Reconstruct the runtime {@link ArtifactLogic} from a {@link PortableArtifact}
 * (or its JSON string): `module` back to a Uint8Array, `globalIndex` back to a Map.
 * @throws if the object is not a valid artifact or its `format` is unsupported.
 */
export function deserializeArtifact(json: PortableArtifact | string): ArtifactLogic;
