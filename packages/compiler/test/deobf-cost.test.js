// M53: De-obfuscation-cost regression gate — "measured, not asserted".
//
// The project's obfuscation strength has always been argued in prose. This test
// turns the project's own Z3 machinery into an AUTOMATED ANALYST and pins a
// concrete number: how large an expression an automated simplifier must reduce to
// recover a bare `a OP b` from the emitted, obfuscated arithmetic. If that number
// ever falls toward the baseline, the obfuscation silently got easier to strip and
// this test fails.
//
// WHAT IT HONESTLY MEASURES (and does not): symbolic expression-tree node count =
// STATIC structural-simplification resistance (the cost to REACH a clean symbolic
// form — recover the opcode set, the per-build layout permutation, the FUSE pool
// semantics, and fold the opaque key). It does NOT measure resistance to a dynamic
// instruction-level tracer: a full symbolic executor + SMT solver that already has
// the VM-semantic lift strips the lifted term in ~1ms either way. docs/security.md
// §7 states dynamic tracing defeats the obfuscation regardless; this gate is about
// static strippability only. See test-support/symbolic.js and
// bench/deobf-cost/kernels.mjs for the full rationale and the PoC that set this
// boundary.
//
// Z3 is the z3-solver devDependency, created once (its init is the slow part), the
// same idiom as mba.smt.test.js.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { init } from "z3-solver";
import { measureAll, KERNEL_OPS, SEEDS } from "../bench/deobf-cost/kernels.mjs";

const BASELINE = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../bench/deobf-cost/baseline.json", import.meta.url)),
    "utf8",
  ),
);

let Z3;
before(async () => {
  const { Context } = await init();
  Z3 = Context("ts2vault-deobf-cost-test");
});

test("M53: the committed baseline matches the shipping obfuscation (deterministic)", async () => {
  // The measurement is deterministic (fixed seeds; the only Z3 call is a constant
  // fold of the FUSE key), so it must reproduce the committed baseline EXACTLY.
  // A mismatch means an obfuscation change moved the numbers: regenerate with
  // `node bench/deobf-cost/run.mjs --update` and REVIEW the diff — a drop in the
  // obfuscated node-count is a regression in strippability resistance.
  const all = await measureAll(Z3);
  for (const op of KERNEL_OPS) {
    const want = BASELINE.ops[op];
    const base = all.baseline[op];
    const obf = all.obfuscated[op];
    assert.equal(
      Math.round(base.meanNodes * 10) / 10,
      want.baselineMean,
      `${op}: baseline mean node-count drifted from the committed baseline`,
    );
    assert.equal(
      Math.round(obf.meanNodes * 10) / 10,
      want.obfuscatedMean,
      `${op}: obfuscated mean node-count drifted — if intentional, run ` +
        `bench/deobf-cost/run.mjs --update and review the diff (a DROP is a regression)`,
    );
    assert.equal(obf.maxNodes, want.obfuscatedMax, `${op}: obfuscated max node-count drifted`);
  }
});

test("M53: obfuscation keeps arithmetic structurally much harder to strip than baseline", async () => {
  // The value-floor gate, independent of the exact committed numbers: even after a
  // deliberate baseline regen, the obfuscated form must stay SUBSTANTIALLY larger
  // than the bare op. We require the mean obfuscated node-count to be at least 3x
  // the baseline for every op (the shipping ratios are 4.3x-8x; 3x leaves headroom
  // for benign drift while still failing if a layer regresses to near-identity).
  const all = await measureAll(Z3);
  for (const op of KERNEL_OPS) {
    const ratio = all.obfuscated[op].meanNodes / all.baseline[op].meanNodes;
    assert.ok(
      ratio >= 3,
      `${op}: obfuscated/baseline node-count ratio ${ratio.toFixed(1)}x fell below 3x — ` +
        `the arithmetic obfuscation (FUSE / MBA / weave) has weakened`,
    );
  }
});

test("M53: the measurement is reproducible run-to-run", async () => {
  // Two independent measurements must agree exactly — the regression gate is only
  // meaningful if the metric is stable (no Math.random / time dependence).
  const a = await measureAll(Z3);
  const b = await measureAll(Z3);
  for (const op of KERNEL_OPS) {
    assert.deepEqual(
      a.obfuscated[op].nodesBySeed,
      b.obfuscated[op].nodesBySeed,
      `${op}: per-seed node-counts differ between runs (non-deterministic)`,
    );
  }
  assert.ok(SEEDS.length >= 5, "need a few seeds to average out per-seed variance");
});
