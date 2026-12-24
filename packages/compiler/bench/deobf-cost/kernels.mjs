// De-obfuscation-cost measurement (M53) — shared kernel set + measure routine.
//
// This is the FIRST CUT of the project's "measured, not asserted" obfuscation
// story: instead of only claiming the obfuscation is strong, we run the project's
// own Z3 machinery as an AUTOMATED ANALYST against the emitted arithmetic and
// record a concrete, reproducible strength number per build — the symbolic
// expression-tree size an automated simplifier must reduce to recover a bare
// `a OP b`. See ../../test-support/symbolic.js for what this HONESTLY measures
// (static structural-simplification resistance) and, just as importantly, what it
// does NOT (a full symbolic executor + SMT solver that already has the VM-semantic
// lift strips the lifted term in ~1ms; dynamic instruction-level tracing is not
// addressed at all — docs/security.md §7).
//
// Dev-only: `bench/` is excluded from every package's shipped `files`, exactly
// like `fuzz/`. The z3-solver dependency it uses is a devDependency.

import { Assembler } from "../../src/assembler.js";
import { decodeModule } from "../../test-support/decode.js";
import { liftSymbolic } from "../../test-support/symbolic.js";

// The pure binary ops the obfuscation pipeline can fully process (FUSE pool +
// MBA). DIV/MOD are excluded on purpose (trap + wrap — not a pure bitvector
// identity, same boundary as the SMT proof).
export const KERNEL_OPS = ["ADD", "SUB", "MUL", "BAND", "BOR", "BXOR"];

// Fixed seeds, so the measurement is reproducible build-to-build (the whole point
// of a regression gate). Spread across a small range to average out per-seed
// obfuscation variance.
export const SEEDS = [1, 2, 3, 5, 7, 11, 13, 17, 19, 23];

// A kernel computes `g0 = g0 OP g1` from two SYMBOLIC inputs (LOADG), so the lift
// reconstructs a term over variables a, b rather than over two constants.
function kernelStream(op) {
  return [
    { op: "LOADG", g: 0 },
    { op: "LOADG", g: 1 },
    { op },
    { op: "STOREG", g: 0 },
    { op: "HALT" },
  ];
}

// Assembler options for the two measured configurations.
const CONFIG = {
  // Baseline = obfuscation layers that inflate arithmetic turned OFF. (The
  // assembler has no MBA opt-out, so a little MBA residue may remain — that is
  // honest: it is what the compiler emits with fuse+weave off.)
  baseline: { weave: false, fuse: false },
  // Obfuscated = the shipping defaults (FUSE on, weave on, const-split, MBA).
  obfuscated: {},
};

/**
 * Measure the symbolic node-count for one op under one configuration, averaged
 * over SEEDS. Returns { op, config, meanNodes, minNodes, maxNodes, nodesBySeed }.
 * `Z3` is a z3-solver Context API object (BitVec + simplify + isBitVecVal).
 */
export async function measureOp(op, config, Z3) {
  const a = Z3.BitVec.const("a", 32);
  const b = Z3.BitVec.const("b", 32);
  const vars = [a, b];
  const opts = CONFIG[config];
  const nodesBySeed = [];
  for (const seed of SEEDS) {
    const bytes = new Assembler(2, seed, opts).assemble(kernelStream(op));
    const { stream, pool } = decodeModule(bytes, seed);
    const { nodes } = await liftSymbolic(stream, pool, vars, Z3);
    nodesBySeed.push(nodes);
  }
  const sum = nodesBySeed.reduce((s, n) => s + n, 0);
  return {
    op,
    config,
    meanNodes: sum / nodesBySeed.length,
    minNodes: Math.min(...nodesBySeed),
    maxNodes: Math.max(...nodesBySeed),
    nodesBySeed,
  };
}

/**
 * Measure every KERNEL_OP under both configs. Returns
 * { baseline: {op -> stats}, obfuscated: {op -> stats} }.
 */
export async function measureAll(Z3) {
  const out = { baseline: {}, obfuscated: {} };
  for (const config of ["baseline", "obfuscated"]) {
    for (const op of KERNEL_OPS) {
      out[config][op] = await measureOp(op, config, Z3);
    }
  }
  return out;
}
