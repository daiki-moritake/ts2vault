// All renderers paint the same picture. What it must look like is written down here,
// not computed with the code under test.

import { expect } from "@playwright/test";
import { skipWithoutGpu, test } from "../test-support/page.js";

const [CLEAR, RECT, NUMBER] = [1, 2, 3]; // the tags of the draw commands
const W = 136;
const H = 40;

const DIGITS = {
  0: "111 101 101 101 111",
  1: "010 110 010 010 111",
  2: "111 001 111 100 111",
  3: "111 001 111 001 111",
  4: "101 101 111 001 001",
  5: "111 100 111 001 111",
  6: "111 100 111 101 111",
  7: "111 001 001 010 010",
  8: "111 101 111 101 111",
  9: "111 101 111 001 111",
  "-": "000 000 111 000 000",
};
/** The areas a number covers: 3x5 cells of 3 pixels, and 3 pixels between digits. */
const number = (x, y, text, color) =>
  [...text].flatMap((digit, i) =>
    DIGITS[digit].split(" ").flatMap((row, r) =>
      [...row].flatMap((bit, c) => {
        return bit === "1" ? [[x + i * 12 + c * 3, y + r * 3, 3, 3, color]] : [];
      }),
    ),
  );

// Each picture is the last of `ticks`, and is looked at on a white and on a black
// page, because the page shows through what is not opaque. An area is
// [x, y, w, h, [red, green, blue]]; a later one covers an earlier one.
const PICTURES = {
  "opaque shapes and digits": {
    ticks: [
      [
        ...[CLEAR, 0x102030ff],
        ...[RECT, 2, 1, 10, 4, 0xff8000ff],
        ...[NUMBER, 3, 20, 1234567890, 0xffffffff],
        ...[NUMBER, 100, 2, -7, 0x40ff80ff],
      ],
    ],
    onAny: [
      [0, 0, W, H, [16, 32, 48]],
      [2, 1, 10, 4, [255, 128, 0]],
      ...number(3, 20, "1234567890", [255, 255, 255]),
      ...number(100, 2, "-7", [64, 255, 128]),
    ],
  },

  // Half of the rect and half of what is below it. The canvas stays opaque.
  "a translucent rect on an opaque background": {
    ticks: [[CLEAR, 0x102030ff, RECT, 20, 2, 40, 30, 0x00c04080]],
    onAny: [
      [0, 0, W, H, [16, 32, 48]],
      [20, 2, 40, 30, [8, 112, 56]],
    ],
  },

  "translucent rects on top of each other, without clear()": {
    ticks: [[RECT, 0, 0, 20, 20, 0xff000080, RECT, 10, 0, 20, 20, 0x0000ff80]],
    onWhite: [
      [0, 0, W, H, [255, 255, 255]],
      [0, 0, 20, 20, [255, 127, 127]],
      [10, 0, 20, 20, [127, 127, 255]],
      [10, 0, 10, 20, [127, 63, 191]],
    ],
    onBlack: [
      [0, 0, W, H, [0, 0, 0]],
      [0, 0, 20, 20, [128, 0, 0]],
      [10, 0, 20, 20, [0, 0, 128]],
      [10, 0, 10, 20, [64, 0, 128]],
    ],
  },

  // The second tick replaces the first; the background does not add up.
  "a translucent clear(), tick after tick": {
    ticks: [
      [CLEAR, 0x20406080, RECT, 50, 0, 10, 10, 0xffffffff],
      [CLEAR, 0x20406080, RECT, 0, 0, 10, 10, 0xff8000ff],
    ],
    onWhite: [
      [0, 0, W, H, [143, 159, 175]],
      [0, 0, 10, 10, [255, 128, 0]],
    ],
    onBlack: [
      [0, 0, W, H, [16, 32, 48]],
      [0, 0, 10, 10, [255, 128, 0]],
    ],
  },

  "clear() after a rect, and a second time": {
    ticks: [
      [RECT, 0, 0, 9, 9, 0xffffffff, CLEAR, 0xff0000ff, RECT, 5, 5, 9, 9, 0x00ff00ff, CLEAR, 255],
    ],
    onAny: [
      [0, 0, W, H, [0, 0, 0]],
      [0, 0, 9, 9, [255, 255, 255]],
      [5, 5, 9, 9, [0, 255, 0]],
    ],
  },

  // Nothing is left of an earlier tick.
  "a tick without clear() after one with it": {
    ticks: [
      [CLEAR, 0x102030ff, RECT, 0, 0, 30, 30, 0xff0000ff],
      [RECT, 40, 5, 8, 8, 0x00ff00ff],
    ],
    onWhite: [
      [0, 0, W, H, [255, 255, 255]],
      [40, 5, 8, 8, [0, 255, 0]],
    ],
    onBlack: [
      [0, 0, W, H, [0, 0, 0]],
      [40, 5, 8, 8, [0, 255, 0]],
    ],
  },
};

/** In the page: paint the ticks, and read the canvas as it looks on each page color. */
async function paint({ backend, ticks, W, H }) {
  const { createBackend } = await import("/src/backends/index.js");
  const canvas = document.body.appendChild(document.createElement("canvas"));
  const renderer = await createBackend(canvas, { prefer: backend });
  renderer.resize(W, H, 1);
  for (const commands of ticks) renderer.render(new Int32Array(commands));
  const read = (page) => {
    const copy = new OffscreenCanvas(W, H).getContext("2d");
    copy.fillStyle = page;
    copy.fillRect(0, 0, W, H);
    copy.drawImage(canvas, 0, 0);
    return [...copy.getImageData(0, 0, W, H).data];
  };
  // In the same task as the drawing: a WebGPU canvas is empty after the next frame.
  return { name: renderer.name, onWhite: read("#fff"), onBlack: read("#000") };
}

/** The pixels that are not as they should be, as text. Two shades are rounding. */
function differences(pixels, areas) {
  const want = new Array(W * H);
  for (const [x, y, w, h, color] of areas)
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) want[j * W + i] = color;
  return want.flatMap((color, i) => {
    const got = pixels.slice(i * 4, i * 4 + 3);
    if (color.every((v, c) => Math.abs(v - got[c]) <= 2)) return [];
    return `(${i % W}, ${Math.floor(i / W)}) is ${got}, not ${color}`;
  });
}

for (const backend of ["2d", "webgl", "webgpu"]) {
  for (const [title, { ticks, onAny, onWhite = onAny, onBlack = onAny }] of Object.entries(
    PICTURES,
  )) {
    test(`${backend}: ${title}`, async ({ page }) => {
      if (backend === "webgpu") await skipWithoutGpu(page);
      const seen = await page.evaluate(paint, { backend, ticks, W, H });
      expect(seen.name).toBe(backend);
      expect(differences(seen.onWhite, onWhite).slice(0, 5), "on a white page").toEqual([]);
      expect(differences(seen.onBlack, onBlack).slice(0, 5), "on a black page").toEqual([]);
    });
  }
}
