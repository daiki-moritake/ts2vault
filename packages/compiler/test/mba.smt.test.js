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
import { createZ3 } from "../test-support/z3.js";
import {
  POOL,
  provePool,
  proveRewrite,
  symEvalOps,
  proveFuse,
  proveFuseKey,
  FUSE_POOL,
} from "../src/mba.js";

let Z3; // a Z3 Context's API object, shared across tests (init is the slow part)

before(async () => {
  Z3 = await createZ3("ts2vault-mba");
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

test("M45-D: the FUSE superoperator is PROVEN equivalent to its selected pool op for all inputs", async () => {
  // Handler semantic merging (Loki core 2), verification step. FUSE computes the
  // whole pure-arithmetic pool and pushes pool[k & 7]; the compiler emits it with
  // a build-time-constant key, so each FUSE instance is exactly one pool op. This
  // proves that over ALL 2^32×2^32 inputs, for every key residue class — not a
  // sample. proveFuse checks every idx 0..7 across representative keys (idx,
  // idx+8, idx-8) so it also pins that the selector is the low 3 bits in two's
  // complement (idx-8 is a negative key whose low bits are idx).
  const { ok, proven, failures } = await proveFuse(Z3);
  assert.ok(
    ok,
    `SMT found a FUSE counterexample:\n` +
      failures
        .map((f) => `  idx ${f.idx} (${f.op}) key ${f.key} — ${f.status} ${f.model}`)
        .join("\n"),
  );
  // 8 pool entries × 3 key classes each, all proven (none skipped — the whole
  // FUSE pool is SMT-modelable, unlike DIV/MOD).
  assert.equal(
    proven,
    FUSE_POOL.length * 3,
    `expected ${FUSE_POOL.length * 3} FUSE proofs, got ${proven}`,
  );
});

test("M45-D: SHL/SHR are modeled exactly (bvshl / arithmetic bvashr, count masked to 5 bits)", async () => {
  // SHL/SHR entered the SMT model only for FUSE (they are FUSE_POOL[6]/[7]).
  // Prove the shift semantics directly: FUSE with key 6 is a << (b & 31), key 7
  // is an ARITHMETIC a >> (b & 31). A wrong model (logical shift, or an unmasked
  // count) would be caught as a counterexample against the signed-edge behavior.
  const shl = await proveFuseKey(6, 6, Z3);
  assert.equal(
    shl.status,
    "proven",
    `SHL model must be proven, got ${shl.status} ${shl.model ?? ""}`,
  );
  const shr = await proveFuseKey(7, 7, Z3);
  assert.equal(
    shr.status,
    "proven",
    `SHR (arithmetic) model must be proven, got ${shr.status} ${shr.model ?? ""}`,
  );
});

test("M45-D: the FUSE SMT gate is sound — a mis-keyed selection is caught", async () => {
  // If the FUSE model silently picked the wrong pool op (or ignored the key), a
  // deliberately mismatched (idx, op) pairing would spuriously prove. It must not:
  // claim idx 0 computes SUB — but idx 0 is ADD, and ADD != SUB whenever b != 0.
  const { BitVec, Solver } = Z3;
  const a = BitVec.const("a", 32);
  const b = BitVec.const("b", 32);
  const sub = symEvalOps(["SUB"], [a, b]);
  const fuseAdd = symEvalOps(["FUSE"], [a, b, BitVec.val(0, 32)]); // key 0 -> ADD
  const solver = new Solver();
  solver.add(fuseAdd[0].neq(sub[0]));
  assert.equal(
    await solver.check(),
    "sat",
    "FUSE(k=0)=ADD must differ from SUB (gate not vacuous)",
  );
});

test("the number-theoretic opaque predicates are constant for every i32", async () => {
  // The guards flatten.js puts on real arms (emitOpaqueConsume). If one could ever take
  // its dead edge, the program would jump into a decoy. This is also why the docs do not
  // claim that they resist a solver: Z3 settles each of them well within the deadline.
  const s = Z3.BitVec.const("s", 32);
  const k = (n) => Z3.BitVec.val(n, 32);
  const square = s.mul(s);
  const r = square.and(k(7));
  const never = {
    "(s*s & 3) == 2": square.and(k(3)).eq(k(2)),
    "(s*s & 7) == 5": r.eq(k(5)),
    "product of (r - b) == 0": [2, 3, 5, 6, 7].reduce((p, b) => p.mul(r.sub(k(b))), k(1)).eq(k(0)),
    "(7*s*s + 3) & 3 == 0": square.mul(k(7)).add(k(3)).and(k(3)).eq(k(0)),
    "(s*s & 15) == 8": square.and(k(15)).eq(k(8)),
    "(3*s*s + 2) & 3 == 0": square.mul(k(3)).add(k(2)).and(k(3)).eq(k(0)),
  };
  for (const [claim, term] of Object.entries(never)) {
    const solver = new Z3.Solver();
    solver.add(term);
    assert.equal(await solver.check(), "unsat", claim);
  }
  const sound = new Z3.Solver();
  sound.add(r.eq(k(4)));
  assert.equal(await sound.check(), "sat", "a residue that does occur is found");
});

test("M45-D: symEvalOps rejects a FUSE with a symbolic (non-constant) key", () => {
  // A sound symbolic model needs a CONCRETE key (a symbolic k makes the selected
  // index symbolic, so the result isn't one bitvector term). The compiler always
  // emits a constant key, so rejecting a symbolic one is correct, not a gap.
  const { BitVec } = Z3;
  const a = BitVec.const("a", 32);
  const b = BitVec.const("b", 32);
  const kSym = BitVec.const("k", 32); // symbolic key
  assert.throws(() => symEvalOps(["FUSE"], [a, b, kSym]), /FUSE key must be a concrete/);
});
