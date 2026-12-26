// Backend-agnostic geometry: turn a VM draw-command buffer, which counts in logical
// pixels, into a flat list of colored rectangles in DEVICE pixels (plus the clear color).
//
// Every backend (Canvas 2D, WebGL, WebGPU) consumes this same output, so the
// picture is identical regardless of how it's painted. The VM stays agnostic
// to all of it: it only EMITs [tag, ...args] records; the DRAW tag convention
// lives here and in the compiler.
//
// What a buffer means, on every backend:
//   - It is a whole picture. Painting starts from an empty, transparent canvas, so
//     nothing is left of the picture before, with or without a CLEAR.
//   - CLEAR is the color of the canvas behind everything else. It replaces what is
//     there: where it is translucent, the page shows through, not an older picture.
//   - The rects follow in order, each blended over what is below it ("source over",
//     as fillRect does): color = src * a + dst * (1 - a), alpha = a + dstAlpha * (1 - a).
// The canvas holds premultiplied colors, which is why the GPU backends multiply the
// clear color by its alpha and blend the alpha channel with factors of its own.
//
// The rects have whole numbers, also where one logical pixel is 1.25 device pixels.
// Left to themselves, the backends treat a pixel that is covered in part differently:
// Canvas 2D mixes the colors, which shows as seams between the cells of a digit, and
// WebGL and WebGPU paint it or not, each by a rule of its own.
//
//   [CLEAR,  color]
//   [RECT,   x, y, w, h, color]
//   [NUMBER, x, y, value, color]
// Colors are 0xRRGGBBAA packed into an i32 (read back as unsigned).

export const DRAW = { CLEAR: 1, RECT: 2, NUMBER: 3 };

// --- 3x5 bitmap font: digits 0-9 and '-'. Each glyph is 5 rows of 3 bits. ---
const GLYPHS = {
  0: [0b111, 0b101, 0b101, 0b101, 0b111],
  1: [0b010, 0b110, 0b010, 0b010, 0b111],
  2: [0b111, 0b001, 0b111, 0b100, 0b111],
  3: [0b111, 0b001, 0b111, 0b001, 0b111],
  4: [0b101, 0b101, 0b111, 0b001, 0b001],
  5: [0b111, 0b100, 0b111, 0b001, 0b111],
  6: [0b111, 0b100, 0b111, 0b101, 0b111],
  7: [0b111, 0b001, 0b001, 0b010, 0b010],
  8: [0b111, 0b101, 0b111, 0b101, 0b111],
  9: [0b111, 0b101, 0b111, 0b001, 0b111],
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

/** 0xRRGGBBAA (i32 bit pattern) -> {r,g,b,a} with components in [0,1]. */
export function unpackColor(c) {
  const u = c >>> 0;
  return {
    r: ((u >>> 24) & 0xff) / 255,
    g: ((u >>> 16) & 0xff) / 255,
    b: ((u >>> 8) & 0xff) / 255,
    a: (u & 0xff) / 255,
  };
}

/** 0xRRGGBBAA (i32 bit pattern) -> CSS rgba() string. */
export function cssRgba(c) {
  const u = c >>> 0;
  return `rgba(${(u >>> 24) & 0xff},${(u >>> 16) & 0xff},${(u >>> 8) & 0xff},${(u & 0xff) / 255})`;
}

// The device pixels from `at` to `at + length`. Each end goes to the nearest one, so that
// rects which touch still do. What has a length keeps at least one pixel: a thin line
// must not come and go as it moves over a page that is zoomed out.
function span(at, length, scale) {
  const start = Math.round(at * scale);
  return [start, Math.round((at + length) * scale) - start || Math.sign(length)];
}

/**
 * Parse a draw-command buffer into { clear, rects }.
 *   clear: the last CLEAR color seen (i32), or null.
 *   rects: [{ x, y, w, h, color }] in device pixels, in paint order.
 * `sx` and `sy` are the device pixels per logical pixel in each direction. Take them
 * from the real size of the canvas, which is a whole number and so not exactly the
 * logical size times devicePixelRatio: a rect that ends at the edge has to reach it.
 * A NUMBER is expanded into its lit font cells as small rects, so a backend
 * only ever has to draw rectangles — no text, no per-backend font code.
 * Returns early (silently) on an unknown tag, since arity is then unknown.
 */
export function buildRects(cmds, sx, sy) {
  const rects = [];
  const add = (x, y, width, height, color) => {
    const [left, w] = span(x, width, sx);
    const [top, h] = span(y, height, sy);
    rects.push({ x: left, y: top, w, h, color });
  };
  let clear = null;
  let i = 0;
  const n = cmds.length;
  while (i < n) {
    const tag = cmds[i++];
    if (tag === DRAW.CLEAR) {
      clear = cmds[i++];
    } else if (tag === DRAW.RECT) {
      const x = cmds[i++],
        y = cmds[i++],
        w = cmds[i++],
        h = cmds[i++];
      const color = cmds[i++];
      add(x, y, w, h, color);
    } else if (tag === DRAW.NUMBER) {
      const x = cmds[i++],
        y = cmds[i++],
        value = cmds[i++];
      const color = cmds[i++];
      addNumber(add, x, y, value, color);
    } else {
      break; // unknown tag: can't know its arity
    }
  }
  return { clear, rects };
}

function addNumber(add, x, y, value, color) {
  const s = String(value);
  let cx = x;
  for (const ch of s) {
    const glyph = GLYPHS[ch];
    if (glyph) {
      for (let row = 0; row < 5; row++) {
        const bits = glyph[row];
        for (let col = 0; col < 3; col++) {
          if (bits & (1 << (2 - col))) {
            add(cx + col * CELL, y + row * CELL, CELL, CELL, color);
          }
        }
      }
    }
    cx += GLYPH_W + GLYPH_GAP;
  }
}
