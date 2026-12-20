// Type declarations for @ts2vault/runtime/binding-shared (internal, shared by
// the Vue and Svelte bindings). Hand-written to match src/binding-shared.js.

import type { TrapClassification, SrcMapEntry, VaultModule } from "./index.js";

/**
 * A trap classification enriched with M36 source diagnostics and an M37
 * printable `frame`. `line`/`col`/`src`/`frame`/`srcText` are absent (never
 * `null`) when nothing mapped.
 */
export interface TrapEvent extends TrapClassification {
  /** Faulting VM code offset, or `-1`. */
  pc: number;
  line?: number;
  col?: number;
  src?: { line: number; col: number };
  /** A ready-to-print diagnostic (header + `at file:line:col` + code frame). */
  frame?: string;
  /** The raw source line of the faulting position (DEV builds only). */
  srcText?: string;
}

/**
 * The single `logic` object the @ts2vault/vite plugin emits for a `?vault`
 * import: encrypted bytecode, the build seed/nonce, the slot name map, and a
 * fetch of the VM wasm.
 */
export interface VaultLogic {
  module: Uint8Array;
  seed: number;
  nonce?: number;
  globals: string[];
  globalIndex: Map<string, number>;
  srcMap?: ReadonlyArray<SrcMapEntry>;
  wasm: BufferSource | Response | Promise<Response>;
}

/** Cumulative observability counters. */
export interface VaultStats {
  ticks: number;
  traps: number;
  lastTrap: TrapEvent | null;
  fps: number;
}

/** Per-call extras shared by the scalar bindings. */
export interface VaultOptions {
  initial?: Record<string, number>;
  nonce?: number;
  onTrap?: (info: TrapEvent) => void;
  onError?: (err: Error) => void;
}

/** Per-call extras shared by the canvas bindings. */
export interface VaultCanvasOptions extends VaultOptions {
  width?: number;
  height?: number;
  loop?: boolean;
  backend?: "auto" | "webgpu" | "webgl" | "2d";
  onBackendFallback?: (info: { from: string; to: string; error: Error }) => void;
}

export function normalize(logicOrOpts: object, extra?: object): Record<string, unknown>;
export function readState(
  m: VaultModule,
  globalIndex?: Map<string, number>
): Record<string, number> | number[];
export function enrichTrap(info: TrapClassification, m: VaultModule): TrapEvent;

/** Callbacks a {@link VaultController} forwards. */
export interface VaultControllerCallbacks {
  onTrap?: (info: TrapEvent) => void;
  onError?: (err: Error) => void;
  onTick?: (ctl: VaultController, result: string) => void;
}

/**
 * A reactivity-free controller around one VaultModule, shared by the framework
 * bindings. Holds the loaded wasm + current module and exposes
 * tick/set/recover; each binding surfaces changes in its own reactive layer.
 */
export class VaultController {
  constructor(
    vm: import("./index.js").Vm,
    logic: VaultLogic & { initial?: Record<string, number> },
    cbs?: VaultControllerCallbacks
  );
  readonly module: VaultModule | null;
  readonly globalIndex?: Map<string, number>;
  stats: VaultStats;
  trap: string | null;
  snapshot(): Record<string, number> | number[];
  set(name: string, v: number): this;
  get(name: string): number | undefined;
  drawCommands(): ArrayLike<number>;
  tick(): string;
  recover(initial?: Record<string, number>): string;
  getStats(): VaultStats;
}
