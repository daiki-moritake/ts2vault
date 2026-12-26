// One arithmetic operation on its own: the second, more detailed row of the report.
//
// `g0 = g0 OP g1` is assembled without the rest of a program and walked by
// ../../test-support/symbolic.js, which counts the values a reader has to compute
// to get back to `a OP b`: loads, constants and operators, the FUSE key and the dead
// filler included. That count is the amount of emitted arithmetic. It is not the size
// of the expression that remains once constants are folded.
//
// A bare kernel is not what an app ships, because its rates depend on where the code
// sits. So it is measured at both:
//   default      the rates inside a loop, which flattening gives nearly all code
//   unflattened  the full rates: straight-line code of a `flatten: false` build
// Never quote the second as what a default build does. What a default build of a whole
// program looks like is measured in programs.mjs.
//
// Dev-only: `bench/` is in no package's `files`, and z3-solver is a devDependency.

import {
  Assembler,
  DEFAULT_FUSE_RATE,
  DEFAULT_WEAVE_RATE,
  FUSE_LOOP_DIVISOR,
  LOOP_WEAVE_DIVISOR,
} from "../../src/assembler.js";
import { decodeModule } from "../../test-support/decode.js";
import { liftSymbolic } from "../../test-support/symbolic.js";
import { mean, quantile, seedAt } from "./programs.mjs";

// The pure binary ops the obfuscation pipeline can fully process (FUSE pool +
// MBA). DIV/MOD are excluded on purpose (trap + wrap — not a pure bitvector
// identity, same boundary as the SMT proof).
export const KERNEL_OPS = ["ADD", "SUB", "MUL", "BAND", "BOR", "BXOR"];

// Most operations are not fused at the default rates, and a fused one is about ten
// times as long, so the mean needs many builds.
export const KERNEL_BUILDS = 400;

export const KERNEL_CONFIGS = {
  // FUSE and weaving off. The assembler has no switch for MBA, so this is not a bare
  // `a OP b` (3 values): MBA has already rewritten about half of the operations.
  baseline: { weave: false, fuse: false },
  default: {
    weaveRate: DEFAULT_WEAVE_RATE / LOOP_WEAVE_DIVISOR,
    fuseRate: DEFAULT_FUSE_RATE / FUSE_LOOP_DIVISOR,
  },
  unflattened: {},
};

function kernelStream(op) {
  return [
    { op: "LOADG", g: 0 },
    { op: "LOADG", g: 1 },
    { op },
    { op: "STOREG", g: 0 },
    { op: "HALT" },
  ];
}

/** Mean, median and maximum of the value count for one op under one configuration. */
export async function measureOp(op, config, Z3, builds = KERNEL_BUILDS) {
  const vars = [Z3.BitVec.const("a", 32), Z3.BitVec.const("b", 32)];
  const counts = [];
  for (let i = 1; i <= builds; i++) {
    const seed = seedAt(i);
    const bytes = new Assembler(2, seed, KERNEL_CONFIGS[config]).assemble(kernelStream(op));
    const { stream, pool } = decodeModule(bytes, seed);
    counts.push((await liftSymbolic(stream, pool, vars, Z3)).nodes);
  }
  counts.sort((a, b) => a - b);
  return { mean: mean(counts), median: quantile(counts, 0.5), max: counts[counts.length - 1] };
}

/** Every KERNEL_OP under every configuration: { [config]: { [op]: stats } }. */
export async function measureKernels(Z3, builds) {
  const out = {};
  for (const config of Object.keys(KERNEL_CONFIGS)) {
    out[config] = {};
    for (const op of KERNEL_OPS) out[config][op] = await measureOp(op, config, Z3, builds);
  }
  return out;
}
