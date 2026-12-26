// What FUSE and weaving add to a DEFAULT build: the headline of the cost report.
//
// The programs are the ones this repository ships as demos and recipes, built by
// the same compile() call an app gets, with no options that change the output's
// shape. Each is built twice per seed: once as it ships, once with the two layers
// that inflate arithmetic (FUSE and weaving) off. Everything else is identical,
// flattening included, so the ratio of the instruction counts is what those two
// layers add to the module somebody has to read.
//
// It has to be a real build of a whole program. Both rates are lower in loops, in
// functions that are called more than once and in large modules, and a part of every
// module is the dispatcher, which counts as a loop. An operation assembled on its own
// (kernels.mjs) shows none of that.

import { readFileSync } from "node:fs";
import { compile } from "../../src/index.js";
import { xorInPlace, keySchedule3 } from "../../src/crypto.js";
import { decodeModule } from "../../test-support/decode.js";

const EXAMPLES = new URL("../../../../examples/", import.meta.url);
const FILES = {
  game: "demo-react/src/game.ts2",
  breakout: "demo-react/src/breakout.ts2",
  "ab-bucketing": "recipes/ab-bucketing/ab.ts2",
  "fixed-point": "recipes/fixed-point/fixed.ts2",
  "license-check": "recipes/license-check/license.ts2",
  "pricing-rules": "recipes/pricing-rules/pricing.ts2",
  "quiz-grading": "recipes/quiz-grading/quiz.ts2",
  "rate-limit": "recipes/rate-limit/rate_limit.ts2",
  "secret-code": "recipes/secret-code/code.ts2",
};
export const PROGRAMS = Object.fromEntries(
  Object.entries(FILES).map(([name, file]) => [
    name,
    readFileSync(new URL(file, EXAMPLES), "utf8"),
  ]),
);

// The growth of a single build strays from the mean of its program by up to about 30%.
// With 100 per program the mean over all programs moves by about 0.03 either way between
// windows of seeds.
export const PROGRAM_BUILDS = 100;

/** The i-th pinned seed. Mixed, because real builds draw theirs from all 32 bits. */
export function seedAt(i) {
  let z = Math.imul(i, 0x9e3779b9) >>> 0;
  z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
  z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
  return (z ^ (z >>> 15)) >>> 0;
}

function instructionCount({ module, seed, keyB, nonce, layoutSeed }) {
  const plaintext = module.slice();
  xorInPlace(keySchedule3(seed, keyB, nonce), plaintext);
  return decodeModule(plaintext, layoutSeed).ops.length;
}

export const mean = (xs) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
/** The value a share `p` of the sorted `xs` lies below. */
export const quantile = (xs, p) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))];

/**
 * Build one program `builds` times. `growth` is the instruction count of the default
 * builds over that of the same builds without FUSE and weaving; `p5` and `p95` say how
 * far a single build strays from it. `bytes` and `bytesWithout` are the mean module sizes
 * of the two, the price of it. `options` is for the gate's own tests.
 */
export function measureProgram(source, { builds = PROGRAM_BUILDS, options = {} } = {}) {
  let shipped = 0;
  let without = 0;
  let bytes = 0;
  let bytesWithout = 0;
  const each = [];
  for (let i = 1; i <= builds; i++) {
    const seeds = {
      seed: 1,
      hashSeed: 0,
      layoutSeed: seedAt(2 * i),
      flattenSeed: seedAt(2 * i + 1),
    };
    const full = compile(source, { ...seeds, ...options });
    const plain = compile(source, { ...seeds, ...options, fuse: false, weave: false });
    const a = instructionCount(full);
    const b = instructionCount(plain);
    shipped += a;
    without += b;
    bytes += full.module.length / builds;
    bytesWithout += plain.module.length / builds;
    each.push(a / b);
  }
  each.sort((x, y) => x - y);
  return {
    growth: shipped / without,
    p5: quantile(each, 0.05),
    p95: quantile(each, 0.95),
    bytes: Math.round(bytes),
    bytesWithout: Math.round(bytesWithout),
  };
}

export function measurePrograms(opts) {
  return Object.fromEntries(
    Object.entries(PROGRAMS).map(([name, source]) => [name, measureProgram(source, opts)]),
  );
}
