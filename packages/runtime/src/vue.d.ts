// Type declarations for @ts2vault/runtime/vue.
//
// Hand-written to match src/vue.js. Importing from "vue" is safe here: a
// consumer using this entry point has Vue installed (the package's optional
// peer dependency). Keep in sync with src/vue.js.

import type { Ref } from "vue";
import type {
  TrapEvent,
  VaultLogic,
  VaultStats,
  VaultOptions,
  VaultCanvasOptions,
} from "./binding-shared.js";

export type { TrapEvent, VaultLogic, VaultStats, VaultOptions, VaultCanvasOptions };

/** The return value of {@link useVault} (refs are Vue reactive refs). */
export interface UseVaultResult {
  ready: Ref<boolean>;
  error: Ref<Error | null>;
  /** `null` while healthy; the trap name once a tick trapped. */
  trap: Ref<string | null>;
  /** Current state: an object (with a `globalIndex`) or a slot array. */
  state: Ref<Record<string, number> | number[]>;
  /** Advance the VM one tick. Returns `"ok"` or a trap name. */
  tick: () => string;
  /** Write a state slot by name. */
  set: (name: string, v: number) => void;
  /** Rebuild a fresh VM, reseed, clear the trap. Returns `"ok"`. */
  recover: (initial?: Record<string, number>) => string;
  /** Pull cumulative observability counters. */
  getStats: () => VaultStats;
}

/**
 * Load a logic module and expose its state as a reactive ref plus a `tick` you
 * call yourself. For real-time rendering use {@link useVaultCanvas}.
 */
export function useVault(
  logic: VaultLogic | (VaultLogic & VaultOptions),
  extra?: VaultOptions
): UseVaultResult;

/** The return value of {@link useVaultCanvas}. */
export interface UseVaultCanvasResult {
  ready: Ref<boolean>;
  error: Ref<Error | null>;
  trap: Ref<string | null>;
  /** The chosen backend's name, or `null`. */
  backendName: Ref<string | null>;
  /** Bind to a `<canvas>` via a template ref (`ref="..."`/`:ref`). */
  canvasRef: Ref<HTMLCanvasElement | null>;
  set: (name: string, v: number) => void;
  recover: (initial?: Record<string, number>) => string;
  getStats: () => VaultStats;
}

/**
 * Canvas-driven variant: a requestAnimationFrame loop ticks the VM and paints
 * its draw commands to the `<canvas>` bound via `canvasRef`. On a trap the loop
 * stops and `trap` is set; `recover()` restarts it.
 */
export function useVaultCanvas(
  logic: VaultLogic | (VaultLogic & VaultCanvasOptions),
  extra?: VaultCanvasOptions
): UseVaultCanvasResult;
