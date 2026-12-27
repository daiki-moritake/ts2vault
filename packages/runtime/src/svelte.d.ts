// Type declarations for @ts2vault/runtime/svelte.
//
// Hand-written to match src/svelte.js. This binding does NOT import `svelte`
// (it implements the store contract by hand for version independence), so the
// types don't depend on Svelte's types either — the store and action shapes are
// structural and Svelte accepts them. Keep in sync with src/svelte.js.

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

/** The reactive value a {@link createVault} store carries (`$vault`). */
export interface VaultView<S extends VaultState = Record<string, number>> {
  ready: boolean;
  error: Error | null;
  trap: string | null;
  /**
   * Current state by slot name (a slot array if the logic has no
   * `globalIndex`). Empty until `ready`.
   */
  state: S;
}

/**
 * The object {@link createVault} returns: a Svelte store (it has `subscribe`,
 * so `$vault` gives you a {@link VaultView}) that also carries the imperative
 * methods, so `vault.set(...)`/`vault.tick()` work in an event handler.
 */
export interface VaultStore<S extends VaultState = Record<string, number>> {
  /** Svelte store contract: calls `run` with the current view, then on change. */
  subscribe: (run: (value: VaultView<S>) => void) => () => void;
  tick: () => string;
  set: (name: string, v: number | boolean) => void;
  recover: (initial?: Record<string, number | boolean>) => string;
  getStats: () => VaultStats;
}

/**
 * Create a Svelte store exposing the vault's reactive view. Use with `$`
 * auto-subscription: `$vault.state`, `$vault.ready`, `$vault.trap`. Call
 * `vault.set(...)`/`vault.tick()` imperatively. During server-side rendering the
 * store stays at its initial, not-ready view.
 */
export function createVault(
  logic: VaultLogic | (VaultLogic & VaultOptions),
  extra?: VaultOptions
): VaultStore;
export function createVault(
  logic: UnnamedVaultLogic | (UnnamedVaultLogic & VaultOptions),
  extra?: VaultOptions
): VaultStore<number[]>;

/** What the host gets in the `onReady` callback of the {@link vaultCanvas} action. */
export interface VaultCanvasHandle {
  backendName: string;
  /** Advance and paint one step by hand (for `loop: false`). */
  tick: () => string;
  set: (name: string, v: number | boolean) => void;
  recover: (initial?: Record<string, number | boolean>) => string;
  /** Change the logical size in place, until `width` or `height` changes. */
  resize: (width?: number, height?: number) => void;
  getStats: () => VaultStats;
}

/** Params for the {@link vaultCanvas} action (`use:vaultCanvas={...}`). */
export interface VaultCanvasParams extends VaultCanvasOptions {
  /** The @ts2vault/vite plugin's logic object. */
  logic: VaultLogic | UnnamedVaultLogic;
  /**
   * Called just before the first frame, with imperative handles (an action can't
   * return reactive values, so callbacks surface state). Called again with new
   * handles if `logic` changes.
   */
  onReady?: (handle: VaultCanvasHandle) => void;
  /**
   * Called if the module fails to load, the renderer cannot start, or a tick
   * throws a JS error. Without it the error is logged with `console.error`.
   */
  onError?: (err: Error) => void;
}

/**
 * Svelte action for a real-time canvas: `<canvas use:vaultCanvas={{ logic,
 * width, height, initial }}></canvas>`. A rAF loop ticks the VM and paints its
 * draw commands through a pluggable backend; cleaned up on destroy. Changing
 * `width`, `height`, `loop` or a callback applies in place; a different `logic`
 * starts over. A different `backend` needs a new canvas (`{#key backend}`).
 */
export function vaultCanvas(
  node: HTMLCanvasElement,
  params: VaultCanvasParams
): { update: (params: VaultCanvasParams) => void; destroy: () => void };
