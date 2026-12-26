// All renderers paint the same picture. What it must look like is written down here,
// not computed with the code under test.

import { expect } from "@playwright/test";
import { skipWithoutGpu, test } from "../test-support/page.js";

const [CLEAR, RECT, NUMBER] = [1, 2, 3]; // the tags of the draw commands
const W = 136;
const H = 40;
// Device pixels per logical one. Windows offers 125 % and 150 %, and every browser zoom
// changes it as well. An edge that falls between two pixels goes to the nearer one.
const SCALES = [1, 1.25, 1.5, 2];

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

// What rounding can do to thin lines, in device pixels.
const LINES = [
  {
    title: "a frame reaches all four edges of a canvas of 168.75 by 51.25 pixels",
    size: [135, 41, 1.25],
    ticks: [
      [
        ...[CLEAR, 0x000000ff],
        ...[RECT, 0, 0, 135, 1, 0xffffffff, RECT, 0, 40, 135, 1, 0xffffffff],
        ...[RECT, 0, 0, 1, 41, 0xffffffff, RECT, 134, 0, 1, 41, 0xffffffff],
      ],
    ],
    canvas: [168, 51],
    areas: [
      [0, 0, 168, 51, [255, 255, 255]],
      [1, 1, 166, 49, [0, 0, 0]],
    ],
  },
  {
    title: "a thin line does not vanish on a page zoomed out to half",
    size: [40, 10, 0.5],
    ticks: [
      [
        ...[CLEAR, 0x000000ff],
        ...[RECT, 4, 0, 1, 10, 0xffffffff, RECT, 9, 0, 1, 10, 0xffffffff],
        ...[RECT, 14, 0, -1, 10, 0xffffffff], // to the left of x, as fillRect does it
        ...[RECT, 20, 0, 0, 10, 0xffffffff], // has no width at any scale
      ],
    ],
    canvas: [20, 5],
    areas: [
      [0, 0, 20, 5, [0, 0, 0]],
      [2, 0, 1, 5, [255, 255, 255]],
      [5, 0, 1, 5, [255, 255, 255]],
      [6, 0, 1, 5, [255, 255, 255]],
    ],
  },
];

/**
 * In the page: paint the ticks, and read the canvas as it looks on each page color.
 * With `texture`, WebGPU draws on a texture instead of the canvas, for a software
 * adapter, which may not show a canvas.
 */
async function paint({ backend, texture, ticks, size }) {
  const { createBackend } = await import("/src/backends/index.js");
  const canvas = document.body.appendChild(document.createElement("canvas"));
  let config, target;
  if (texture)
    canvas.getContext = () => ({
      configure: (given) => (config = given),
      getCurrentTexture() {
        const { device, format } = config;
        const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
        return (target = device.createTexture({
          size: [canvas.width, canvas.height],
          format,
          usage,
        }));
      },
      unconfigure() {},
    });
  const renderer = await createBackend(canvas, { prefer: backend });
  renderer.resize(...size);
  for (const commands of ticks) renderer.render(new Int32Array(commands));
  const { width, height } = canvas;
  const read = (page) => {
    const copy = new OffscreenCanvas(width, height).getContext("2d");
    copy.fillStyle = page;
    copy.fillRect(0, 0, width, height);
    copy.drawImage(canvas, 0, 0);
    return [...copy.getImageData(0, 0, width, height).data];
  };
  /** The same from the texture, whose colors are already multiplied by their alpha. */
  const readTexture = async () => {
    const { device, format } = config;
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const usage = GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ;
    const buffer = device.createBuffer({ size: bytesPerRow * height, usage });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow }, [width, height]);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(buffer.getMappedRange());
    const order = format === "bgra8unorm" ? [2, 1, 0] : [0, 1, 2];
    const on = (page) =>
      Array.from({ length: width * height }, (_, i) => {
        const at = Math.floor(i / width) * bytesPerRow + (i % width) * 4;
        const through = page * (1 - bytes[at + 3] / 255);
        return [...order.map((c) => Math.round(bytes[at + c] + through)), 255];
      }).flat();
    return { onWhite: on(255), onBlack: on(0) };
  };
  // In the same task as the drawing: a WebGPU canvas is empty after the next frame.
  const seen = texture ? await readTexture() : { onWhite: read("#fff"), onBlack: read("#000") };
  const { name } = renderer;
  renderer.destroy();
  return { name, canvas: [width, height], ...seen };
}

/** The areas in device pixels. */
const scaled = (areas, scale) =>
  areas.map(([x, y, w, h, color]) => {
    const [left, top, right, bottom] = [x, y, x + w, y + h].map((v) => Math.round(v * scale));
    return [left, top, right - left, bottom - top, color];
  });

/** The pixels that are not as they should be, as text. Two shades are rounding. */
function differences(pixels, [width, height], areas) {
  const want = new Array(width * height);
  for (const [x, y, w, h, color] of areas)
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) want[j * width + i] = color;
  const wrong = want.flatMap((color, i) => {
    const got = pixels.slice(i * 4, i * 4 + 3);
    if (color.every((v, c) => Math.abs(v - got[c]) <= 2)) return [];
    return `(${i % width}, ${Math.floor(i / width)}) is ${got}, not ${color}`;
  });
  return wrong.length ? [`${wrong.length} pixels`, ...wrong.slice(0, 5)] : [];
}

// "auto" is what an app gets without asking. Whichever renderer it picks has to show
// the picture on the canvas.
for (const backend of ["auto", "2d", "webgl", "webgpu"]) {
  const name = backend === "auto" ? /^(webgpu|webgl|2d)$/ : new RegExp(`^${backend}$`);
  for (const [title, { ticks, onAny, onWhite = onAny, onBlack = onAny }] of Object.entries(
    PICTURES,
  )) {
    test(`${backend}: ${title}`, async ({ page }) => {
      const texture = backend === "webgpu" && (await skipWithoutGpu(page));
      for (const scale of SCALES) {
        const seen = await page.evaluate(paint, { backend, texture, ticks, size: [W, H, scale] });
        expect(seen.name).toMatch(name);
        expect(seen.canvas).toEqual([W * scale, H * scale]);
        const wrong = (pixels, areas) => differences(pixels, seen.canvas, scaled(areas, scale));
        expect.soft(wrong(seen.onWhite, onWhite), `on a white page, times ${scale}`).toEqual([]);
        expect.soft(wrong(seen.onBlack, onBlack), `on a black page, times ${scale}`).toEqual([]);
      }
    });
  }
  for (const { title, size, ticks, canvas, areas } of LINES) {
    test(`${backend}: ${title}`, async ({ page }) => {
      const texture = backend === "webgpu" && (await skipWithoutGpu(page));
      const seen = await page.evaluate(paint, { backend, texture, ticks, size });
      expect(seen.name).toMatch(name);
      expect(seen.canvas).toEqual(canvas);
      expect(differences(seen.onBlack, canvas, areas)).toEqual([]);
    });
  }
}

test("renderDrawBuffer() keeps to the transform of the context it is given", async ({ page }) => {
  const seen = await page.evaluate(async () => {
    const { renderDrawBuffer } = await import("/src/canvas.js");
    const canvas = new OffscreenCanvas(60, 30);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(1.25, 0, 0, 1.25, 10, 5);
    renderDrawBuffer(ctx, new Int32Array([1, 0x000000ff, 2, 1, 1, 9, 9, 0xffffffff]));
    ctx.fillStyle = "#f00";
    ctx.fillRect(20, 0, 4, 4); // by the app, afterwards
    return [...ctx.getImageData(0, 0, 60, 30).data];
  });
  const areas = [
    [10, 5, 50, 25, [0, 0, 0]],
    [11, 6, 12, 12, [255, 255, 255]], // 1.25 to 12.5 and, half up, 13
    [35, 5, 5, 5, [255, 0, 0]],
  ];
  expect(differences(seen, [60, 30], areas)).toEqual([]);
});
