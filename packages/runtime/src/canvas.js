// Canvas draw driver.
//
// The VM's game logic emits a flat draw-command buffer each tick (via EMIT).
// This driver reads that buffer and paints a 2D canvas — so the browser's
// element inspector shows only a single <canvas>, never the HP bars, numbers,
// or state as DOM. Numbers are drawn with a built-in 3x5 bitmap font, so even
// text content never exists as DOM.
//
// Draw-command tags (shared with the compiler's draw intrinsics):
//   [CLEAR,  color]
//   [RECT,   x, y, w, h, color]
//   [NUMBER, x, y, value, color]
// Colors are 0xRRGGBBAA packed into an i32 (read back as unsigned).

export const DRAW = { CLEAR: 1, RECT: 2, NUMBER: 3 };

/**
 * Paint a draw-command buffer to a 2D context.
 * @param {CanvasRenderingContext2D} ctx
 * @param {Int32Array|number[]} cmds  flat [tag, ...args] records
 */
export function renderDrawBuffer(ctx, cmds) {
  let i = 0;
  const n = cmds.length;
  while (i < n) {
    const tag = cmds[i++];
    switch (tag) {
      case DRAW.CLEAR: {
        const color = cmds[i++];
        ctx.fillStyle = rgba(color);
        // Fill the logical area: canvas is sized in device pixels, but the
        // context transform scales drawing by devicePixelRatio.
        const t = ctx.getTransform();
        ctx.fillRect(0, 0, ctx.canvas.width / (t.a || 1), ctx.canvas.height / (t.d || 1));
        break;
      }
      case DRAW.RECT: {
        const x = cmds[i++], y = cmds[i++], w = cmds[i++], h = cmds[i++];
        const color = cmds[i++];
        ctx.fillStyle = rgba(color);
        ctx.fillRect(x, y, w, h);
        break;
      }
      case DRAW.NUMBER: {
        const x = cmds[i++], y = cmds[i++], value = cmds[i++];
        const color = cmds[i++];
        drawNumber(ctx, x, y, value, rgba(color));
        break;
      }
      default:
        // Unknown tag: can't know its arity, so stop to avoid misreading.
        return;
    }
  }
}

/** 0xRRGGBBAA (as i32 bit pattern) -> CSS rgba(). */
function rgba(c) {
  const u = c >>> 0;
  const r = (u >>> 24) & 0xff;
  const g = (u >>> 16) & 0xff;
  const b = (u >>> 8) & 0xff;
  const a = (u & 0xff) / 255;
  return `rgba(${r},${g},${b},${a})`;
}

// --- 3x5 bitmap font: digits 0-9 and '-'. Each glyph is 5 rows of 3 bits. ---
const GLYPHS = {
  "0": [0b111, 0b101, 0b101, 0b101, 0b111],
  "1": [0b010, 0b110, 0b010, 0b010, 0b111],
  "2": [0b111, 0b001, 0b111, 0b100, 0b111],
  "3": [0b111, 0b001, 0b111, 0b001, 0b111],
  "4": [0b101, 0b101, 0b111, 0b001, 0b001],
  "5": [0b111, 0b100, 0b111, 0b001, 0b111],
  "6": [0b111, 0b100, 0b111, 0b101, 0b111],
  "7": [0b111, 0b001, 0b001, 0b010, 0b010],
  "8": [0b111, 0b101, 0b111, 0b101, 0b111],
  "9": [0b111, 0b101, 0b111, 0b001, 0b111],
  "-": [0b000, 0b000, 0b111, 0b000, 0b000],
};

const CELL = 3; // pixels per font cell
const GLYPH_W = 3 * CELL;
const GLYPH_H = 5 * CELL;
const GLYPH_GAP = CELL;

/** Width in pixels the given integer will occupy when drawn. */
export function numberWidth(value) {
  const s = String(value);
  return s.length * (GLYPH_W + GLYPH_GAP) - GLYPH_GAP;
}

export const NUMBER_HEIGHT = GLYPH_H;

function drawNumber(ctx, x, y, value, fill) {
  ctx.fillStyle = fill;
  const s = String(value);
  let cx = x;
  for (const ch of s) {
    const glyph = GLYPHS[ch];
    if (glyph) {
      for (let row = 0; row < 5; row++) {
        const bits = glyph[row];
        for (let col = 0; col < 3; col++) {
          if (bits & (1 << (2 - col))) {
            ctx.fillRect(cx + col * CELL, y + row * CELL, CELL, CELL);
          }
        }
      }
    }
    cx += GLYPH_W + GLYPH_GAP;
  }
}

/**
 * Set up a canvas at a logical size, accounting for devicePixelRatio so the
 * pixel-art stays crisp. Returns the 2D context.
 */
export function setupCanvas(canvas, width, height) {
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  canvas.width = Math.floor(width * dpr);
  canvas.height = Math.floor(height * dpr);
  canvas.style.width = width + "px";
  canvas.style.height = height + "px";
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = false;
  return ctx;
}
