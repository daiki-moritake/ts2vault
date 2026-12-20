// Type declarations for @ts2vault/runtime/svelte.
//
// Hand-written to match src/svelte.js. This binding does NOT import `svelte`
// (it implements the store contract by hand for version independence), so the
// types don't depend on Svelte's types either — the store and action shapes are
// structural and Svelte accepts them. Keep in sync with src/svelte.js.

import type {
  TrapEvent,
  VaultLogic,
  VaultStats,
  VaultOptions,
  VaultCanvasOptions,
} from "./binding-shared.js";

export type { TrapEvent, VaultLogic, VaultStats, VaultOptions, VaultCanvasOptions };

/** The reactive value a {@link createVault} store carries (`$vault`). */
export interface VaultView {
  ready: boolean;
  error: Error | null;
  trap: string | null;
  state: Record<string, number> | number[];
}

/**
 * The object {@link createVault} returns: a Svelte store (it has `subscribe`,
 * so `$vault` gives you a {@link VaultView}) that also carries the imperative
 * methods, so `vault.set(...)`/`vault.tick()` work in an event handler.
 */
export interface VaultStore {
  /** Svelte store contract: calls `run` with the current view, then on change. */
  subscribe: (run: (value: VaultView) => void) => () => void;
  tick: () => string;
  set: (name: string, v: number) => void;
  recover: (initial?: Record<string, number>) => string;
  getStats: () => VaultStats;
}

/**
 * Create a Svelte store exposing the vault's reactive view. Use with `$`
 * auto-subscription: `$vault.state`, `$vault.ready`, `$vault.trap`. Call
 * `vault.set(...)`/`vault.tick()` imperatively.
 */
export function createVault(
  logic: VaultLogic | (VaultLogic & VaultOptions),
  extra?: VaultOptions
): VaultStore;

/** What the host gets in the `onReady` callback of the {@link vaultCanvas} action. */
export interface VaultCanvasHandle {
  backendName: string;
  set: (name: string, v: number) => void;
  recover: (initial?: Record<string, number>) => string;
  getStats: () => VaultStats;
}

/** Params for the {@link vaultCanvas} action (`use:vaultCanvas={...}`). */
export interface VaultCanvasParams extends VaultCanvasOptions {
  /** The @ts2vault/vite plugin's logic object. */
  logic: VaultLogic;
  /**
   * Called once the loop is running, with imperative handles (an action can't
   * return reactive values, so callbacks surface state).
   */
  onReady?: (handle: VaultCanvasHandle) => void;
}

/**
 * Svelte action for a real-time canvas: `<canvas use:vaultCanvas={{ logic,
 * width, height, initial }}></canvas>`. A rAF loop ticks the VM and paints its
 * draw commands through a pluggable backend; cleaned up on destroy.
 */
export function vaultCanvas(
  node: HTMLCanvasElement,
  params: VaultCanvasParams
): { destroy: () => void };
