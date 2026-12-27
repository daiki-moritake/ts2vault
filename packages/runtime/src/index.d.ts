// Type declarations for @ts2vault/runtime (the package's `.` entry point).
//
// Hand-written to match src/index.js exactly. Sits next to the .js so Node's
// exports map ("." -> "./src/index.js") and TypeScript's sibling-.d.ts
// resolution both find them. Keep in sync with src/index.js.

/**
 * A trap-classification `kind`:
 *   - `"ok"`      no trap.
 *   - `"load"`    the module could not be decrypted/parsed/verified; a rebuild
 *                 from the same bytes repeats it (seed/keyB/nonce is wrong).
 *   - `"logic"`   the VM ran but a tick hit a limit or an illegal op.
 *   - `"host"`    no module is loaded (a JS-side usage error).
 *   - `"unknown"` an unrecognized/synthetic trap name.
 */
export type TrapKind = "ok" | "load" | "logic" | "host" | "unknown";

/** Structured classification of a trap name (see {@link classifyTrap}). */
export interface TrapClassification {
  /** The trap name (e.g. `"step-limit"`). */
  name: string;
  /** The numeric trap code, or `null` for an unknown/synthetic name. */
  code: number | null;
  kind: TrapKind;
  /**
   * `true` exactly when a fresh VM reseeded from a clean state can reasonably
   * continue — i.e. a per-tick logic overrun, not a corrupt module or a
   * codegen-level invariant break.
   */
  recoverable: boolean;
  /** A human-readable explanation. */
  message: string;
}

/** A 1-based `.ts2` source position (M36). */
export interface SrcPos {
  line: number;
  col: number;
  /**
   * M37: the source line's text, present only for a DEV build (the plugin
   * attaches it so a trap can render a code frame); absent in a production
   * build, which never ships source text.
   */
  text?: string;
}

/** One entry of a build's pc→source table (M36), as emitted by `compile()`. */
export interface SrcMapEntry {
  /** VM code offset the span starts at. */
  pc: number;
  line: number;
  col: number;
  /**
   * M37: the source line's text. The compiler/`compile()` never sets this; the
   * Vite plugin attaches it in DEV only (a production build omits it). The
   * runtime passes it through {@link SrcPos.text} for code-frame rendering.
   */
  text?: string;
}

/** One row of {@link TRAP_INFO}. */
export interface TrapInfo {
  code: number;
  name: string;
  kind: TrapKind;
  recoverable: boolean;
  message: string;
}

/**
 * Trap codes returned by the VM's tick, keyed by numeric code (mirror of
 * lib.rs `trap_code()`). `0` is `"ok"`; `-1` is `"no-module"`.
 */
export const TRAP: Readonly<Record<number, string>>;

/** All trap names with their code/kind/recoverable/message. Frozen. */
export const TRAP_INFO: ReadonlyArray<Readonly<TrapInfo>>;

/**
 * Classify a trap name (what {@link VaultModule.tick} returns) into structured
 * info a host can branch on. An unknown or synthetic name returns a
 * conservative, non-recoverable `"unknown"` record rather than throwing, so a
 * host callback is always safe.
 */
export function classifyTrap(name: string): Readonly<TrapClassification>;

/**
 * M37: format a trap into a developer-facing diagnostic string — a header
 * (`[ts2vault] runtime trap: <name>`), an `at <file>:line:col` line when a
 * position resolved, and a code frame (source line + caret) WHEN `pos.text` is
 * present (a dev build attaches it; a production build never does, so the frame
 * is omitted and no source text is shown). Mirrors the M35 compile-error frame
 * for runtime traps. Pure; never throws.
 */
export function formatTrapFrame(
  name: string,
  pos?: SrcPos | null,
  opts?: { file?: string }
): string;

/** A loaded wasm instance, as returned by {@link loadVm}. */
export interface Vm {
  exports: WebAssembly.Exports & Record<string, (...args: number[]) => number>;
  memory: WebAssembly.Memory;
}

/** The VM wasm itself: its bytes, a fetched response or a URL. */
export type VmWasm = BufferSource | ArrayBufferView | Response | string | URL;

/**
 * Everything {@link loadVm} accepts: a {@link VmWasm}, a promise of one, or a
 * function returning either. The Vite plugin emits a function that returns the
 * wasm's URL (in development, its bytes), so that importing a `?vault` module does
 * nothing by itself.
 */
export type VmSource = VmWasm | Promise<VmWasm> | (() => VmWasm | Promise<VmWasm>);

/**
 * Load the VM wasm and return a fresh, independent VM instance.
 *
 * Call it as often as you like with the same source: the wasm is fetched and
 * compiled once, and each call gets its own memory. A failed load is not cached,
 * so calling again retries (except for a bare `Response`, whose body can be read
 * only once). A relative URL string is resolved against the page. The server
 * should send `application/wasm`, which allows streaming compilation; any other
 * content type works too.
 *
 * One VM holds ONE module: call this once per {@link VaultModule}.
 */
export function loadVm(wasmSource: VmSource): Promise<Vm>;

/**
 * A loaded, running logic module. Create with {@link VaultModule.create}.
 */
export class VaultModule {
  /** Not public — construct with {@link VaultModule.create}. */
  private constructor();

  /**
   * Load an encrypted `.b2v` module into the VM.
   *
   * A VM holds one module. A second `create()` on the same `vm` replaces the
   * first (that is how a recover/reset works), and using the replaced
   * `VaultModule` then throws. Call {@link loadVm} once for each module that must
   * stay usable; repeated calls with the same source are cheap.
   * @param vm              result of {@link loadVm}.
   * @param encryptedModule the compiler's encrypted module bytes.
   * @param seed            the compiler's per-build seed (unsigned 32-bit).
   * @param globalIndex     optional name->slot map (JS side only); enables
   *                        {@link get}/{@link set} by name.
   * @param nonce           per-session key rotation (M12); must match the nonce
   *                        the module was encrypted with (`0` by default).
   * @param srcMap          optional M36 pc→source table from `compile()` (JS
   *                        side only; never crosses into wasm). When given, a
   *                        trap resolves {@link lastTrapPos}/{@link lastTrapLine}.
   * @throws if the module fails to load (bad bytes or seed/keyB/nonce).
   */
  static create(
    vm: Vm,
    encryptedModule: Uint8Array,
    seed: number,
    globalIndex?: Map<string, number>,
    nonce?: number,
    srcMap?: ReadonlyArray<SrcMapEntry> | null
  ): VaultModule;

  /** Count of successful (`"ok"`) ticks run through this module (M23). */
  ticks: number;
  /** Count of traps observed (non-`"ok"` tick results) (M23). */
  trapCount: number;
  /** The most recent non-`"ok"` trap name, or `null` (M23). */
  lastTrap: string | null;
  /**
   * M36: VM code offset of the most recent trap's faulting instruction (from
   * the wasm `j()` export), or `-1` if no trap has occurred or the VM reports
   * none. Set on every non-`"ok"` {@link tick}.
   */
  lastTrapPc: number;
  /**
   * M36: the most recent trap's `.ts2` source position (1-based), or `null`
   * when no pc→source table was supplied or the pc could not be mapped.
   */
  lastTrapPos: SrcPos | null;
  /** M36: the 1-based `.ts2` source line of the most recent trap, or `-1`. */
  readonly lastTrapLine: number;
  /**
   * M38: number of interpreter steps (dispatched instructions) the most recent
   * {@link tick} executed, from the VM's `k()` export — a deterministic,
   * platform-independent cost measure. `0` before the first tick, and `0`
   * against a VM built before M38 (the export is optional and guarded).
   */
  lastTickSteps: number;

  /** Number of state slots in the module. */
  readonly numGlobals: number;

  /** Read a state slot by index. */
  getSlot(i: number): number;
  /** Write a state slot by index, coerced to i32: `true` is 1, `false` is 0. */
  setSlot(i: number, v: number | boolean): void;
  /**
   * Read a state slot by declared name (requires a `globalIndex` map). A slot declared
   * `boolean` reads as 1 or 0.
   */
  get(name: string): number;
  /** Write a state slot by declared name. Returns `this` for chaining. */
  set(name: string, v: number | boolean): this;
  /** Snapshot all slots as a plain array (for rendering). */
  snapshot(): number[];

  /**
   * M36: map a VM code offset to its `.ts2` source position using the supplied
   * pc→source table. Returns the entry with the greatest `pc` that is ≤ the
   * queried `pc`, or `null` when there is no table or the pc maps to nothing.
   * Pure — does not touch VM state.
   */
  resolveSrc(pc: number): SrcPos | null;

  /**
   * The draw-command buffer produced by the most recent {@link tick}, as an
   * `Int32Array` view over wasm memory: a flat sequence of `[tag, ...args]`
   * records. Read it right after `tick()`; the view is re-created each call
   * because wasm memory growth can detach the old `ArrayBuffer`.
   */
  drawCommands(): Int32Array;

  /**
   * Run one tick of game logic. Never throws for a VM trap — it returns the
   * trap name (`"ok"` on success); classify it with {@link classifyTrap}. Also
   * maintains the `ticks`/`trapCount`/`lastTrap` counters.
   * @throws if this module was replaced on its VM (see {@link create}).
   */
  tick(): string;
}

export { VaultController } from "./binding-shared.js";
export type {
  TrapEvent,
  VaultLogic,
  VaultStats,
  VaultControllerCallbacks,
} from "./binding-shared.js";
