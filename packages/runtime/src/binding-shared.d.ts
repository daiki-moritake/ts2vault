// Type declarations for src/binding-shared.js (internal, shared by the React,
// Vue and Svelte bindings; VaultController is re-exported from the main entry).
// Hand-written; keep in sync.

import type { TrapClassification, SrcMapEntry, VaultModule, VmSource } from "./index.js";

/**
 * A trap classification enriched with M36 source diagnostics and an M37
 * printable `frame`. `line`/`col`/`src`/`srcText` are absent (never `null`) when
 * nothing mapped, which is the default in a production build.
 */
export interface TrapEvent extends TrapClassification {
  /** Faulting VM code offset, or `-1`. */
  pc: number;
  line?: number;
  col?: number;
  src?: { line: number; col: number };
  /**
   * A ready-to-print diagnostic: a header with the trap's name, then
   * `at file:line:col` if a position mapped, then a code frame in dev.
   */
  frame: string;
  /** The raw source line of the faulting position (DEV builds only). */
  srcText?: string;
}

/**
 * The single `logic` object the @ts2vault/vite plugin emits for a `?vault`
 * import: encrypted bytecode, the build seed/nonce, the slot name map, and where
 * to get the VM wasm. An artifact read with `deserializeArtifact` has the same
 * shape.
 */
export interface VaultLogic {
  module: Uint8Array;
  seed: number;
  nonce?: number;
  globals: string[];
  globalIndex: Map<string, number>;
  /**
   * M36 pc→source table for runtime trap reporting (line+col only; JS side,
   * never in wasm). When present, a trap's `onTrap` info carries the faulting
   * `.ts2` position.
   */
  srcMap?: ReadonlyArray<SrcMapEntry>;
  /**
   * Path of the `.ts2` source, for messages such as {@link TrapEvent.frame}. The
   * plugin adds it in development only.
   */
  file?: string;
  /**
   * The VM wasm, in any form {@link loadVm} accepts. The plugin emits a function
   * returning its URL (in development, its bytes), so nothing is fetched until a
   * component mounts and the import is safe on a server.
   */
  wasm: VmSource;
}

/**
 * A logic object without a name map. State is then read as a plain slot array,
 * and slots can be addressed by index only.
 */
export type UnnamedVaultLogic = Omit<VaultLogic, "globals" | "globalIndex"> & {
  globals?: string[];
  globalIndex?: null;
};

/** The current state: values by declared name, or by slot without a name map. */
export type VaultState = Record<string, number> | number[];

/** Observability counters, cumulative across `recover()` unless noted. */
export interface VaultStats {
  ticks: number;
  traps: number;
  /** The trap the VM is stopped at. `recover()` clears it. */
  lastTrap: TrapEvent | null;
  /** Frames per second of a canvas loop; 0 without one. */
  fps: number;
  /** VM instructions the last tick executed. */
  lastSteps: number;
  /**
   * The most any tick has executed. Another build of the same source can take several
   * times as many, so stay well below {@link stepLimit}.
   */
  peakSteps: number;
  /** A tick that executes more than this traps with `step-limit`. */
  stepLimit: number;
}

/** Per-call extras shared by the scalar bindings. */
export interface VaultOptions {
  initial?: Record<string, number | boolean>;
  nonce?: number;
  /** Called once when a tick traps, with the structured classification. */
  onTrap?: (info: TrapEvent) => void;
  /**
   * Called if the module fails to load, or if a tick throws a JS error (not a
   * VM trap).
   */
  onError?: (err: Error) => void;
}

/** Per-call extras shared by the canvas bindings. */
export interface VaultCanvasOptions extends VaultOptions {
  /**
   * Logical width in pixels. Default: the `width` in the canvas's markup,
   * followed when it changes.
   */
  width?: number;
  /** Logical height in pixels. Default: the `height` in the canvas's markup. */
  height?: number;
  /** Run the requestAnimationFrame loop (default `true`); `false` pauses it. */
  loop?: boolean;
  backend?: "auto" | "webgpu" | "webgl" | "2d";
  onBackendFallback?: (info: { from: string; to: string; error: Error }) => void;
}

export function normalize(logicOrOpts: object, extra?: object): Record<string, unknown>;
export function readState(
  m: VaultModule,
  globalIndex?: Map<string, number>
): VaultState;
export function enrichTrap(info: TrapClassification, m: VaultModule, file?: string): TrapEvent;

/** Callbacks a {@link VaultController} forwards. */
export interface VaultControllerCallbacks {
  onTrap?: (info: TrapEvent) => void;
  onError?: (err: Error) => void;
  onTick?: (ctl: VaultController, result: string) => void;
}

/**
 * A reactivity-free controller around one VaultModule, shared by the framework
 * bindings and usable directly where there is no binding. Holds the loaded wasm +
 * current module and exposes tick/set/recover; each binding surfaces changes in
 * its own reactive layer. Give each controller its own `vm` (see {@link loadVm}).
 */
export class VaultController {
  constructor(
    vm: import("./index.js").Vm,
    logic: VaultLogic & { initial?: Record<string, number | boolean> },
    cbs?: VaultControllerCallbacks
  );
  readonly module: VaultModule | null;
  readonly globalIndex?: Map<string, number>;
  stats: VaultStats;
  trap: string | null;
  snapshot(): Record<string, number>;
  set(name: string, v: number | boolean): this;
  get(name: string): number | undefined;
  drawCommands(): ArrayLike<number>;
  tick(): string;
  recover(initial?: Record<string, number | boolean>): string;
  getStats(): VaultStats;
}
