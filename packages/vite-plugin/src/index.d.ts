// Type declarations for @ts2vault/vite (the package's `.` entry point).
//
// Hand-written to match src/index.js. Importing `Plugin` from "vite" is safe:
// a consumer of this plugin has Vite installed (the package's peer dependency).
// Keep in sync with src/index.js.

import type { Plugin } from "vite";

/**
 * A named protection-STRENGTH preset (M83). It expands to the obfuscation dials
 * (flatten/weave/fuse/split): `"none"` (encryption + opcode permutation only),
 * `"light"` (flatten on, sparse weave/fuse, shallow split), `"balanced"` (the
 * default — identical to a build that names no profile), `"max"` (heavy). It is a
 * strength dial on the one VM, not a different VM or cipher (docs/security.md §10).
 */
export type Ts2VaultProfile = "none" | "light" | "balanced" | "max";

/**
 * A per-file protection override (M83): apply a different profile or dials to the
 * `.ts2` files whose path matches, so a sensitive core can be `"max"` while the
 * rest of the app stays lighter. `include`/`exclude` are Vite `createFilter`
 * patterns (glob strings or RegExp) matched against the absolute `.ts2` path; the
 * FIRST matching override in the array wins. Any dial set here overrides the
 * (override's or build-wide) profile.
 */
export interface Ts2VaultOverride {
  /** Paths to apply this override to (glob or RegExp; omitted = everything not excluded). */
  include?: string | RegExp | Array<string | RegExp>;
  /** Paths to skip for this override. */
  exclude?: string | RegExp | Array<string | RegExp>;
  /** Protection preset for the matched files. */
  profile?: Ts2VaultProfile;
  /** Override the profile's flattening choice. */
  flatten?: boolean;
  /** Override whether dummy-op weaving runs. */
  weave?: boolean;
  /** Override the dummy-op weave rate, in `(0, 1)`. */
  weaveRate?: number;
  /** Override whether handler fusion runs. */
  fuse?: boolean;
  /** Override the handler-fusion rate, in `(0, 1)`. */
  fuseRate?: number;
  /** Override the constant-split recursion depth (integer `>= 0`). */
  splitDepth?: number;
}

/** Options for the {@link ts2vault} plugin. All fields are optional. */
export interface Ts2VaultOptions {
  /**
   * Which VM wasm to ship:
   *   - `"plain"` (default): the prebuilt wasm SHIPPED inside this package,
   *     resolved relative to the package so it works with no crate checkout
   *     (in the ts2vault checkout it uses the crate build instead if the bundled
   *     copy isn't there or was built with another key).
   *   - `"obfuscated"`: the crate/Docker obfuscated build output.
   *   - a string path: use that file verbatim (absolute, or relative to Vite's
   *     `root`).
   *
   * Whichever it is, the build loads the modules it compiles into that wasm and
   * fails if they do not open, for example because the wasm has another
   * {@link keyB}.
   */
  wasm?: "plain" | "obfuscated" | string;
  /**
   * Explicit override for where to find the wasm, regardless of the `wasm`
   * mode's default location. Useful for custom build dirs.
   */
  wasmPath?: string;
  /**
   * If `true`, pick fresh random seeds per build (crypto + layout + flatten +
   * hash) so two builds of the same source are different blobs, and write a
   * manifest of the seeds (see {@link manifest}). If `false` (default), the compiler still
   * randomizes per invocation, but nothing records the seeds.
   */
  rotateSeed?: boolean;
  /**
   * Path to write a JSON seed ledger to when {@link rotateSeed} is on. Default:
   * `"ts2vault-build-manifest.json"` in the project root. It never contains
   * {@link keyB}. Each entry holds the `compile()` options that, together with
   * the source, `keyB` and the same ts2vault version, reproduce that module. This
   * helps an analyst too: keep the file out of the deployed files and out of
   * version control.
   */
  manifest?: string;
  /**
   * Build-wide protection-STRENGTH preset (M83), default `"balanced"`. Expands to
   * the obfuscation dials below. A build that names no profile is byte-identical to
   * one from before profiles existed. See {@link Ts2VaultProfile}.
   */
  profile?: Ts2VaultProfile;
  /**
   * Per-file protection overrides (M83): apply a different profile or dials to
   * `.ts2` files matched by path, so a sensitive core can be `"max"` while the rest
   * stays lighter — the honest "role-based VM". The first matching entry wins. See
   * {@link Ts2VaultOverride}.
   */
  overrides?: Ts2VaultOverride[];
  /**
   * Passed through to the compiler. Overrides the {@link profile}'s flattening
   * choice. `false` emits straight-line bytecode for debugging.
   */
  flatten?: boolean;
  /**
   * Whether dummy-op weaving runs; passed through to the compiler. Overrides the
   * {@link profile}'s choice.
   */
  weave?: boolean;
  /**
   * How densely dummy ops are woven into the code, in `(0, 1)`; passed through to
   * the compiler. Overrides the {@link profile}'s rate. Lower this and
   * {@link fuseRate} for a smaller and faster module with less obfuscation in it.
   */
  weaveRate?: number;
  /**
   * Whether handler fusion runs; passed through to the compiler. Overrides the
   * {@link profile}'s choice.
   */
  fuse?: boolean;
  /**
   * The share of arithmetic operations that handler fusion rewrites, in `(0, 1)`;
   * passed through to the compiler. Overrides the {@link profile}'s rate. See
   * {@link weaveRate}.
   */
  fuseRate?: number;
  /**
   * The constant-split recursion depth (integer `>= 0`); passed through to the
   * compiler. Overrides the {@link profile}'s depth.
   */
  splitDepth?: number;
  /**
   * Emit the table that turns a runtime trap into a `.ts2` line and column.
   * Default: `true` in dev, `false` in a production build.
   *
   * The table lists only code that came from the source, never the decoys and
   * filler the obfuscation adds, so whoever has decoded the bytecode can use it to
   * tell the two apart. Without it a trap still reports its name and VM offset
   * (`pc`), but the object passed to `onTrap` has no `line`, `col` or `src`, its
   * `frame` is just the header with the name, and `VaultModule.lastTrapLine` is
   * `-1`. `true` puts the positions into production builds too. The source text
   * itself is only ever attached in dev.
   */
  srcMap?: boolean;
  /**
   * Split-key secret (M7-A) that must match the value baked into the VM wasm
   * (its build.rs `TS2VAULT_KEY_B`). Resolution order: this option, else
   * `process.env.TS2VAULT_KEY_B` (decimal or 0x-hex), else the compiler's
   * shared default. A string is read like the environment variable. A value that
   * is not a whole unsigned 32-bit number is an error, and so is a VM wasm that
   * was built with another value.
   */
  keyB?: number | string;
  /**
   * Per-session key rotation (M12), baked into the module here and emitted on
   * the `logic` object so the runtime applies it automatically. Default `0` (no
   * rotation). Resolution: this option, else `process.env.TS2VAULT_NONCE`
   * (decimal or 0x-hex), else `0`. Invalid values are an error, as for
   * {@link keyB}.
   */
  nonce?: number | string;
  /**
   * The built-in default `keyB` is PUBLIC (it ships in the source tree), so a
   * production build that leaves `keyB` at the default, or sets it to that same
   * value, fails closed (M39) — the split-key protection would otherwise be
   * disabled. Set this to `true` to acknowledge the default is acceptable for a
   * demo / CI / learning build. In dev (serve) the default `keyB` only warns,
   * never blocks, regardless of this flag. Default `false`.
   */
  allowDefaultKeyB?: boolean;
  /**
   * Emit a protection report (M54). When `true`, every compiled `.ts2` module
   * logs a human-readable summary of the obfuscation actually applied to it
   * (VM ops, MBA substitutions, FUSE fusions, const splits, pool
   * size, surviving plaintext immediates) to stderr during the build, and a
   * machine-readable JSON file aggregating all modules is written at
   * {@link reportFile} in `buildEnd`. The report is a pure side channel:
   * enabling it does NOT change the emitted module bytes. It counts what was
   * applied. That is NOT a measure of how hard the protected code is to break, and
   * it never asserts a de-obfuscation cost in time or money.
   * Dynamic per-instruction tracing is not prevented. Default `false`.
   */
  report?: boolean;
  /**
   * Path to write the aggregated protection-report JSON to when {@link report}
   * is on. Default: `"ts2vault-protection-report.json"` in the project root.
   */
  reportFile?: string;
}

/** One module's entry in the protection report (M54). */
export interface ProtectionReportModule {
  /** Absolute path of the `.ts2` source. */
  source: string;
  /**
   * VM ops before the assembler adds MBA, FUSE, constant splits and dummy ops. With
   * flattening on this includes the dispatcher and its decoy arms.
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
  /** The protection profile this module was built with (M83). */
  profile: Ts2VaultProfile;
  flattenEnabled: boolean;
  fuseEnabled: boolean;
  weaveEnabled: boolean;
  splitDepth: number;
  layoutSeed: number;
  codeBytes: number;
  encryption: string;
  bytecodeVersion: number;
}

/**
 * Render a single module's protection report as a human-readable, multi-line
 * string (the same text the plugin logs to stderr when {@link Ts2VaultOptions.report}
 * is on). Always ends with the honest-limit caveat that dynamic per-instruction
 * tracing is not prevented. Exported for tests and tooling.
 */
export function formatReport(file: string, report: ProtectionReportModule): string;

/**
 * The Vite plugin for ts2vault. Install it and import a `.ts2` logic module
 * with the `?vault` query to get back a `logic` object carrying the encrypted
 * bytecode, the build seed/nonce, the state-slot name map, and where to get the
 * VM wasm — everything {@link useVault}/{@link useVaultCanvas} needs. Importing
 * the module fetches nothing, so it is safe during server-side rendering.
 *
 * The plugin applies itself to the app's web workers too, so it does not have to be
 * listed in `worker.plugins`.
 *
 * For the types of those imports, add `/// <reference types="@ts2vault/vite/client" />`
 * to any `.d.ts` or source file of the app.
 *
 * @example
 * ```ts
 * import ts2vault from "@ts2vault/vite";
 * export default { plugins: [ts2vault()] };
 * ```
 */
export default function ts2vault(opts?: Ts2VaultOptions): Plugin;
