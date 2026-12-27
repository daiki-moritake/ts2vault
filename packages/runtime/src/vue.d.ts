// Type declarations for @ts2vault/runtime/vue.
//
// Hand-written to match src/vue.js. Importing from "vue" is safe here: a
// consumer using this entry point has Vue installed (the package's optional
// peer dependency). Keep in sync with src/vue.js.

import type { Ref } from "vue";
import type {
  TrapEvent,
  VaultLogic,
  UnnamedVaultLogic,
  VaultState,
  VaultStats,
  VaultOptions,
  VaultCanvasOptions,
} from "./binding-shared.js";

export type {
  TrapEvent,
  VaultLogic,
  UnnamedVaultLogic,
  VaultStats,
  VaultOptions,
  VaultCanvasOptions,
};

/** The return value of {@link useVault} (refs are Vue reactive refs). */
export interface UseVaultResult<S extends VaultState = Record<string, number>> {
  ready: Ref<boolean>;
  error: Ref<Error | null>;
  /** `null` while healthy; the trap name once a tick trapped. */
  trap: Ref<string | null>;
  /**
   * Current state by slot name (a slot array if the logic has no
   * `globalIndex`). Empty until `ready`.
   */
  state: Ref<S>;
  /** Advance the VM one tick. Returns `"ok"` or a trap name. */
  tick: () => string;
  /** Write a state slot by name. */
  set: (name: string, v: number | boolean) => void;
  /** Rebuild a fresh VM, reseed, clear the trap and any error. Returns `"ok"`. */
  recover: (initial?: Record<string, number | boolean>) => string;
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
export function useVault(
  logic: UnnamedVaultLogic | (UnnamedVaultLogic & VaultOptions),
  extra?: VaultOptions
): UseVaultResult<number[]>;

/** A plain value, a ref or a getter. */
export type Live<T> = T | Ref<T> | (() => T);

/**
 * Per-call extras for {@link useVaultCanvas}. `width`, `height` and `loop` may be
 * refs or getters; a change is applied in place, without resetting the logic.
 * `backend` is read once, when the component mounts.
 */
export interface UseVaultCanvasOptions
  extends Omit<VaultCanvasOptions, "width" | "height" | "loop"> {
  /** Logical width in pixels. Default: the canvas element's own `width`. */
  width?: Live<number | undefined>;
  /** Logical height in pixels. Default: the canvas element's own `height`. */
  height?: Live<number | undefined>;
  /** Run the requestAnimationFrame loop (default `true`); `false` pauses it. */
  loop?: Live<boolean | undefined>;
}

/** The return value of {@link useVaultCanvas}. */
export interface UseVaultCanvasResult {
  /**
   * `true` once painting can start, or, while no `<canvas>` is rendered, once
   * the logic is loaded.
   */
  ready: Ref<boolean>;
  error: Ref<Error | null>;
  trap: Ref<string | null>;
  /** The chosen backend's name, or `null`. */
  backendName: Ref<string | null>;
  /** Bind to a `<canvas>` via a template ref (`ref="..."`/`:ref`). */
  canvasRef: Ref<HTMLCanvasElement | null>;
  /** Advance and paint one step by hand (for `loop: false`). */
  tick: () => string;
  set: (name: string, v: number | boolean) => void;
  recover: (initial?: Record<string, number | boolean>) => string;
  /** Change the logical size in place, until `width` or `height` changes. */
  resize: (width?: number, height?: number) => void;
  getStats: () => VaultStats;
}

/**
 * Canvas-driven variant: a requestAnimationFrame loop ticks the VM and paints
 * its draw commands to the `<canvas>` bound via `canvasRef`. On a trap the loop
 * stops and `trap` is set; `recover()` restarts it.
 */
export function useVaultCanvas(
  logic: VaultLogic | UnnamedVaultLogic | (VaultLogic & UseVaultCanvasOptions),
  extra?: UseVaultCanvasOptions
): UseVaultCanvasResult;
