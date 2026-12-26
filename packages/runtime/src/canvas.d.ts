// Type declarations for @ts2vault/runtime/canvas.
//
// Backwards-compatible shim entry point. New code should prefer `useVaultCanvas`
// or `createBackend` from ./backends. Keep in sync with src/canvas.js.

/**
 * Paint a draw-command buffer to a 2D context (via the Canvas 2D backend). The buffer
 * is a whole picture: what was on the canvas before is erased, also without a `clear()`.
 */
export function renderDrawBuffer(
  ctx: CanvasRenderingContext2D,
  cmds: Int32Array
): void;

/** Size a canvas for its device pixel ratio and return a ready 2D context. */
export function setupCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number
): CanvasRenderingContext2D;

// --- re-exported geometry (same as ./backends) ------------------------------

/** Draw-command tags: `[tag, ...args]` records in a draw buffer. */
export const DRAW: { readonly CLEAR: 1; readonly RECT: 2; readonly NUMBER: 3 };

/** Width in pixels the given integer will occupy when drawn. */
export function numberWidth(value: number): number;

/** Height in pixels of a drawn number (the bitmap-font glyph height). */
export const NUMBER_HEIGHT: number;
