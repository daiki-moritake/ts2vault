// Type declarations for @ts2vault/runtime/react.
//
// Hand-written to match src/react.js. Importing from "react" is safe here: a
// consumer using this entry point has React installed (the package's optional
// peer dependency). Keep in sync with src/react.js.

import type { RefObject } from "react";
import type { TrapClassification, SrcMapEntry } from "./index.js";

/**
 * A trap classification enriched with M36 source diagnostics: the faulting VM
 * code offset and, when the build shipped a pc→source table that mapped it, the
 * 1-based `.ts2` position. `line`/`col`/`src` are absent (never `null`) when
 * nothing mapped, so consumers that read only {@link TrapClassification} fields
 * are unaffected.
 */
export interface TrapEvent extends TrapClassification {
  /** Faulting VM code offset, or `-1` when the VM reports none. */
  pc: number;
  line?: number;
  col?: number;
  src?: { line: number; col: number };
  /**
   * M37: a ready-to-print diagnostic — the trap name, an `at file:line:col`
   * line when a position resolved, and a code frame (source line + caret) when
   * the dev build attached the source line. Present whenever a position
   * resolved (i.e. alongside `line`/`col`); absent when nothing mapped. In DEV
   * the runtime also logs this via `console.error`.
   */
  frame?: string;
  /**
   * M37: the raw source line of the faulting position. Present only for a DEV
   * build (the plugin attaches it); absent in production, which ships no source
   * text.
   */
  srcText?: string;
}

/**
 * The single `logic` object the @ts2vault/vite plugin emits for a `?vault`
 * import. Carries everything the runtime needs: encrypted bytecode, the build
 * seed/nonce, the state-slot name map, and a fetch of the VM wasm.
 */
export interface VaultLogic {
  module: Uint8Array;
  seed: number;
  nonce?: number;
  globals: string[];
  globalIndex: Map<string, number>;
  /**
   * M36 pc→source table for runtime trap reporting (line+col only; JS side,
   * never in wasm). When present, the hooks pass it to `VaultModule.create()`
   * so a trap's `onTrap` info carries the faulting `.ts2` position.
   */
  srcMap?: ReadonlyArray<SrcMapEntry>;
  /** A fetch of the VM wasm (what {@link loadVm} accepts). */
  wasm: BufferSource | Response | Promise<Response>;
}

/** Cumulative observability counters returned by `getStats()`. */
export interface VaultStats {
  ticks: number;
  traps: number;
  lastTrap: TrapEvent | null;
  fps: number;
}

/** Per-call extras for {@link useVault}. */
export interface UseVaultOptions {
  /** Initial state-slot values, by declared name. */
  initial?: Record<string, number>;
  /** Per-session key rotation (M12); must match the module's nonce. */
  nonce?: number;
  /** Called once when a tick traps, with the structured classification. */
  onTrap?: (info: TrapEvent) => void;
  /**
   * Called if a tick throws a JS error (not a VM trap); the hook then stops and
   * sets `error` instead of letting the exception escape.
   */
  onError?: (err: Error) => void;
}

/** The return value of {@link useVault}. */
export interface UseVaultResult {
  ready: boolean;
  error: Error | null;
  /**
   * `null` while the VM is healthy; the trap name once a tick trapped (the VM
   * does not advance after a trap until {@link UseVaultResult.recover}).
   */
  trap: string | null;
  /** Current state: an object (with a `globalIndex`) or a slot array. */
  state: Record<string, number> | number[];
  /** Advance the VM one tick and re-render. Returns `"ok"` or a trap name. */
  tick: () => string;
  /** Write a state slot by name and re-render. */
  set: (name: string, v: number) => void;
  /**
   * Rebuild a fresh VM from the same module, reseed slots (the given `initial`,
   * else the hook's original), clear the trap, and return `"ok"` or a trap
   * name.
   */
  recover: (initial?: Record<string, number>) => string;
  /** Pull cumulative observability counters without triggering a re-render. */
  getStats: () => VaultStats;
}

/**
 * Load a logic module and expose a snapshot of state plus a `tick` that
 * advances the VM and re-renders. Accepts the plugin's `logic` object (with
 * per-call extras as the second argument) or a single legacy options object.
 */
export function useVault(
  logic: VaultLogic | (VaultLogic & UseVaultOptions),
  extra?: UseVaultOptions
): UseVaultResult;

/** Per-call extras for {@link useVaultCanvas}. */
export interface UseVaultCanvasOptions extends UseVaultOptions {
  /** Logical canvas width in pixels. */
  width?: number;
  /** Logical canvas height in pixels. */
  height?: number;
  /** Run the requestAnimationFrame loop (default `true`). */
  loop?: boolean;
  /**
   * Renderer selection: `"auto"` (default) prefers WebGPU, then WebGL2, then
   * Canvas 2D; `"webgpu"`/`"webgl"`/`"2d"` force one.
   */
  backend?: "auto" | "webgpu" | "webgl" | "2d";
  /**
   * Fires when the `"auto"` renderer path falls back (e.g. WebGPU unavailable
   * -> WebGL). Never fires for a forced backend.
   */
  onBackendFallback?: (info: { from: string; to: string; error: Error }) => void;
}

/** The return value of {@link useVaultCanvas}. */
export interface UseVaultCanvasResult {
  ready: boolean;
  error: Error | null;
  /** `null` while healthy; the trap name once a tick trapped. */
  trap: string | null;
  /** The chosen backend's name (`"webgpu"`/`"webgl"`/`"2d"`), or `null`. */
  backendName: string | null;
  /** Attach to the `<canvas>` element the hook drives. */
  canvasRef: RefObject<HTMLCanvasElement | null>;
  /** Write a state slot by name. */
  set: (name: string, v: number) => void;
  /** Rebuild a fresh VM, reseed, clear the trap and restart the loop. */
  recover: (initial?: Record<string, number>) => string;
  /** A ref to the underlying {@link VaultModule} (or `null` before ready). */
  module: RefObject<import("./index.js").VaultModule | null>;
  /** Pull cumulative observability counters without triggering a re-render. */
  getStats: () => VaultStats;
}

/**
 * Canvas-driven variant: React mounts one `<canvas>` and a rAF loop ticks the
 * VM and paints its emitted draw commands — no game content ever exists as DOM
 * and there are no per-frame React re-renders. On a trap the loop STOPS and
 * `trap` is set; `recover()` restarts it.
 */
export function useVaultCanvas(
  logic: VaultLogic | (VaultLogic & UseVaultCanvasOptions),
  extra?: UseVaultCanvasOptions
): UseVaultCanvasResult;
