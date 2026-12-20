// Type declarations for @ts2vault/vite (the package's `.` entry point).
//
// Hand-written to match src/index.js. Importing `Plugin` from "vite" is safe:
// a consumer of this plugin has Vite installed (the package's peer dependency).
// Keep in sync with src/index.js.

import type { Plugin } from "vite";

/** Options for the {@link ts2vault} plugin. All fields are optional. */
export interface Ts2VaultOptions {
  /**
   * Which VM wasm to ship:
   *   - `"plain"` (default): the prebuilt wasm SHIPPED inside this package,
   *     resolved relative to the package so it works with no crate checkout
   *     (falls back to the crate build in this monorepo if the bundled copy
   *     isn't there yet).
   *   - `"obfuscated"`: the crate/Docker obfuscated build output.
   *   - a string path: use that file verbatim (absolute or cwd-relative).
   */
  wasm?: "plain" | "obfuscated" | string;
  /**
   * Explicit override for where to find the wasm, regardless of the `wasm`
   * mode's default location. Useful for custom build dirs.
   */
  wasmPath?: string;
  /**
   * If `true`, pick fresh random seeds per build (crypto + layout + flatten) so
   * two builds of the same source are different blobs, and write a manifest of
   * the seeds (see {@link manifest}). If `false` (default), the compiler still
   * randomizes per invocation.
   */
  rotateSeed?: boolean;
  /**
   * Path to write a JSON seed ledger to when {@link rotateSeed} is on. Default:
   * `"ts2vault-build-manifest.json"` in the project root.
   */
  manifest?: string;
  /**
   * Passed through to the compiler (default `true`). `false` emits
   * straight-line bytecode for debugging.
   */
  flatten?: boolean;
  /**
   * Split-key secret (M7-A) that must match the value baked into the VM wasm
   * (its build.rs `TS2VAULT_KEY_B`). Resolution order: this option, else
   * `process.env.TS2VAULT_KEY_B` (decimal or 0x-hex), else the compiler's
   * shared default.
   */
  keyB?: number;
  /**
   * Per-session key rotation (M12), baked into the module here and emitted on
   * the `logic` object so the runtime applies it automatically. Default `0` (no
   * rotation). Resolution: this option, else `process.env.TS2VAULT_NONCE`
   * (decimal or 0x-hex), else `0`.
   */
  nonce?: number;
  /**
   * The built-in default `keyB` is PUBLIC (it ships in the source tree), so a
   * production build that leaves `keyB` at the default fails closed (M39) — the
   * split-key protection would otherwise be disabled. Set this to `true` to
   * acknowledge the default is acceptable for a demo / CI / learning build. In
   * dev (serve) the default `keyB` only warns, never blocks, regardless of this
   * flag. Default `false`.
   */
  allowDefaultKeyB?: boolean;
}

/**
 * The Vite plugin for ts2vault. Install it and import a `.ts2` logic module
 * with the `?vault` query to get back a `logic` object carrying the encrypted
 * bytecode, the build seed/nonce, the state-slot name map, and a fetch of the
 * VM wasm — everything {@link useVault}/{@link useVaultCanvas} needs.
 *
 * @example
 * ```ts
 * import ts2vault from "@ts2vault/vite";
 * export default { plugins: [ts2vault()] };
 * ```
 */
export default function ts2vault(opts?: Ts2VaultOptions): Plugin;
