// Type declarations for @ts2vault/runtime/backends.
//
// Hand-written to match src/backends/index.js (+ re-exports from geometry.js).
// Keep in sync.

/** A render backend. All backends share this interface and paint the same
 *  picture; only HOW they paint differs. */
export interface Backend {
  /** Size the backend for a logical width/height and device pixel ratio. */
  resize(width: number, height: number, dpr: number): void;
  /** Paint one VM draw-command buffer (the `Int32Array` from `drawCommands()`). */
  render(cmds: Int32Array): void;
  /** Release GPU/context resources. */
  destroy(): void;
  /** The backend's name: `"webgpu"`, `"webgl"`, or `"2d"`. */
  readonly name: string;
  /**
   * Resolves when the browser has taken the drawing context away, for example after a
   * crash of the GPU driver. The backend paints nothing from then on. `destroy()` it
   * and create another one for the same canvas; if the error has `restored`, wait for
   * that first. The canvas hooks and `vaultCanvas` do this by themselves.
   */
  readonly lost?: Promise<Error & { restored?: Promise<unknown> }>;
}

export interface CreateBackendOptions {
  /**
   * `"auto"` (default): WebGPU, else WebGL2, else Canvas 2D. It leaves WebGPU out
   * where only a software adapter provides it. `"webgpu"`, `"webgl"` or `"2d"` force
   * one (and throw if unavailable, except `"2d"`, which is universal).
   */
  prefer?: "auto" | "webgpu" | "webgl" | "2d";
  /**
   * Called for each step the `"auto"` path falls back (e.g. WebGPU unavailable
   * -> WebGL), so a host can log which renderer took over and why. Never called
   * for a forced backend.
   */
  onFallback?: (info: { from: string; to: string; error: Error }) => void;
}

/**
 * Create the best available render backend for `opts.prefer`. Async because
 * WebGPU initialization is async.
 */
export function createBackend(
  canvas: HTMLCanvasElement,
  opts?: CreateBackendOptions
): Promise<Backend>;

// --- re-exported geometry (./backends re-exports these from geometry.js) -----

/** Draw-command tags: `[tag, ...args]` records in a draw buffer. */
export const DRAW: { readonly CLEAR: 1; readonly RECT: 2; readonly NUMBER: 3 };

/** Width in pixels the given integer will occupy when drawn. */
export function numberWidth(value: number): number;

/** Height in pixels of a drawn number (the bitmap-font glyph height). */
export const NUMBER_HEIGHT: number;
