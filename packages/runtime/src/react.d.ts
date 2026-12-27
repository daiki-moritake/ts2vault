// Type declarations for @ts2vault/runtime/react.
//
// Hand-written to match src/react.js. Importing from "react" is safe here: a
// consumer using this entry point has React installed (the package's optional
// peer dependency). Keep in sync with src/react.js.

import type { RefCallback, RefObject } from "react";
import type {
  TrapEvent,
  VaultLogic,
  UnnamedVaultLogic,
  VaultState,
  VaultStats,
  VaultOptions,
  VaultCanvasOptions,
} from "./binding-shared.js";

export type { TrapEvent, VaultLogic, UnnamedVaultLogic, VaultStats };

/** Per-call extras for {@link useVault}. */
export type UseVaultOptions = VaultOptions;

/** The return value of {@link useVault}. */
export interface UseVaultResult<S extends VaultState = Record<string, number>> {
  ready: boolean;
  error: Error | null;
  /**
   * `null` while the VM is healthy; the trap name once a tick trapped (the VM
   * does not advance after a trap until {@link UseVaultResult.recover}).
   */
  trap: string | null;
  /**
   * Current state by slot name (a slot array if the logic has no
   * `globalIndex`). Empty until `ready`.
   */
  state: S;
  /** Advance the VM one tick and re-render. Returns `"ok"` or a trap name. */
  tick: () => string;
  /** Write a state slot by name and re-render. */
  set: (name: string, v: number | boolean) => void;
  /**
   * Rebuild a fresh VM from the same module, reseed slots (the given `initial`,
   * else the hook's current one), clear the trap and any error, and return `"ok"`
   * or a trap name. Takes effect at once: `recover(); tick();` in one event
   * handler works.
   */
  recover: (initial?: Record<string, number | boolean>) => string;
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
export function useVault(
  logic: UnnamedVaultLogic | (UnnamedVaultLogic & UseVaultOptions),
  extra?: UseVaultOptions
): UseVaultResult<number[]>;

/**
 * Per-call extras for {@link useVaultCanvas}. Changing `width`, `height` or
 * `loop` applies in place. Changing `backend` needs a new canvas, because a
 * canvas keeps its first context type: `<canvas key={backend} ref={canvasRef}>`.
 */
export type UseVaultCanvasOptions = VaultCanvasOptions;

/**
 * What {@link useVaultCanvas} returns as `canvasRef`: pass it to a `<canvas>` as
 * its `ref`; `canvasRef.current` holds the element. To combine it with a ref of
 * your own, either call it or assign `canvasRef.current` in your ref callback.
 */
export type VaultCanvasRef = RefCallback<HTMLCanvasElement> & {
  current: HTMLCanvasElement | null;
};

/** The return value of {@link useVaultCanvas}. */
export interface UseVaultCanvasResult {
  /**
   * `true` once painting can start, or, while no `<canvas>` is rendered, once
   * the logic is loaded.
   */
  ready: boolean;
  error: Error | null;
  /** `null` while healthy; the trap name once a tick trapped. */
  trap: string | null;
  /** The chosen backend's name (`"webgpu"`/`"webgl"`/`"2d"`), or `null`. */
  backendName: string | null;
  /** Attach to the `<canvas>` element the hook drives. */
  canvasRef: VaultCanvasRef;
  /** Advance and paint one step by hand (for `loop: false`). */
  tick: () => string;
  /** Write a state slot by name. */
  set: (name: string, v: number | boolean) => void;
  /**
   * Rebuild a fresh VM, reseed, clear the trap and any error, and restart the
   * loop (unless `loop` is `false`).
   */
  recover: (initial?: Record<string, number | boolean>) => string;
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
  logic: VaultLogic | UnnamedVaultLogic | (VaultLogic & UseVaultCanvasOptions),
  extra?: UseVaultCanvasOptions
): UseVaultCanvasResult;
