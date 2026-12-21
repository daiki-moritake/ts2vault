// M44-H: SMT (Z3) proof that every MBA / instruction-substitution rewrite is
// equivalent to its base op over ALL 2^32 inputs — not just the 61-value sample
// that verifyRewrite/verifyPool check on every build.
//
// This is the §5 "translation validation, Alive2-style" idea pushed from a dense
// but finite grid to a genuine proof: each rewrite is encoded as a bitvector
// function (mba.js symEvalOps — the symbolic mirror of evalOps) and the solver is
// asked whether it can ever differ from the base op. `unsat` == proven equivalent
// everywhere. DIV/MOD are reported as `skipped` (their trap + INT_MIN/-1 wrap are
// not a pure bitvector identity) and stay covered by verifyPool's sample, so the
// two gates are complementary, never overlapping-but-weaker.
//
// Z3 is the `z3-solver` devDependency (a wasm build of Z3); its Context is created
// once per run. mba.js itself never imports it — the solver stays test-only.

import test, { before } from "node:test";
import assert from "node:assert/strict";
import { init } from "z3-solver";
import { POOL, provePool, proveRewrite, symEvalOps } from "../src/mba.js";

let Z3; // a Z3 Context's API object, shared across tests (init is the slow part)

before(async () => {
  const { Context } = await init();
  Z3 = Context("ts2vault-mba");
});

test("M44-H: every MBA pool rewrite is PROVEN equivalent over all 2^32 inputs", async () => {
  const { ok, proven, skipped, failures } = await provePool(Z3);
  assert.ok(
    ok,
    `SMT found a counterexample for a pool rewrite:\n` +
      failures.map((f) => `  ${f.op}[${f.index}] ${JSON.stringify(f.ops)} — ${f.model}`).join("\n"),
  );
  // Every algebraic rewrite (ADD/SUB/MUL/BAND/BOR/BXOR/NEG) must be proven, not
  // skipped: a regression that made one un-modelable would otherwise hide here.
  const modelable = ["ADD", "SUB", "MUL", "BAND", "BOR", "BXOR"];
  const expectedProven = modelable.reduce((n, op) => n + POOL[op].length, 0);
  assert.equal(
    proven,
    expectedProven,
    `expected all ${expectedProven} algebraic rewrites proven, got ${proven}`,
  );
  // DIV/MOD rewrites are the only ones allowed to be skipped.
  const expectedSkipped = POOL.DIV.length + POOL.MOD.length;
  assert.equal(skipped, expectedSkipped, `only DIV/MOD should skip, got ${skipped} skipped`);
});

test("M44-H: the SMT gate is sound — a deliberately WRONG rewrite is caught", async () => {
  // Two stack-neutral-but-WRONG rewrites. These are not underflows or model
  // skips — they leave exactly one result like a valid rewrite does, but the
  // value is wrong for some input. If the encoder or solver wiring were unsound,
  // these would spuriously "prove"; the whole point of the gate is that they do
  // not. (A broken rewrite that merely underflows the stack would be reported
  // `skipped`, which is a different, weaker failure mode — so we avoid it here.)

  // a ^ b  rewritten as  a + b : stack-neutral, but a^b != a+b whenever a&b != 0.
  const xorAsAdd = ["ADD"];
  const r1 = await proveRewrite("BXOR", xorAsAdd, Z3);
  assert.equal(r1.status, "counterexample", `BXOR->ADD must be a counterexample, got ${r1.status}`);
  assert.match(r1.model, /a=.*b=/, "the counterexample should name a concrete input");

  // a & b  rewritten as the BOR nonlinear MBA (a+b)-(a&b) — that identity is for
  // BOR, not BAND, so it is wrong for BAND. Stack-neutral, but not equivalent.
  const bandAsBorMba = ["OVER", "OVER", "SWAP", "BAND", "SUB", "ADD"];
  const r2 = await proveRewrite("BAND", bandAsBorMba, Z3);
  assert.equal(
    r2.status,
    "counterexample",
    `mis-typed MBA must be a counterexample, got ${r2.status}`,
  );

  // And a correct rewrite still proves, so the gate isn't just rejecting all.
  const correct = ["OVER", "OVER", "SWAP", "BAND", "DUP", "ADD", "SUB", "ADD"]; // BXOR MBA
  const ok = await proveRewrite("BXOR", correct, Z3);
  assert.equal(ok.status, "proven");
});

test("M44-H: DIV/MOD rewrites are reported skipped, not silently passed", async () => {
  for (const op of ["DIV", "MOD"]) {
    for (let i = 0; i < POOL[op].length; i++) {
      const r = await proveRewrite(op, POOL[op][i], Z3);
      assert.equal(
        r.status,
        "skipped",
        `${op}[${i}] should be skipped (trap/wrap not BV-modelable), got ${r.status}`,
      );
    }
  }
});

test("M44-H: symEvalOps rejects non-modelable ops and stack underflow", () => {
  // DIV is not SMT-modelable here.
  assert.throws(() => symEvalOps(["DIV"], [{}, {}]), /not SMT-modelable/);
  // ADD with no operands underflows.
  assert.throws(() => symEvalOps(["ADD"], []), /underflow/);
});
