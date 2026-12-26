// M55: Equivalence-certificate gate — "did obfuscation break my logic?".
//
// The third pillar of the "measured, not asserted" story (after M53 de-obf cost
// and M54 protection report). This test gates the build-time equivalence
// certificate: a known-good source must CERTIFY, and — just as important — the
// gate must not be vacuous, so it also asserts the SMT half DETECTS a genuine
// inequivalence (a negative control) and that the differential coverage floor
// rejects a run that compared almost nothing.
//
// Two honestly-labelled halves (see bench/equivalence-cert/certify.mjs):
//   - DIFFERENTIAL: independent AST reference (fuzz/reference.js) vs the real wasm
//     VM, shipping options, N seeds. Evidence, not proof. The only half that
//     touches the shipped flatten:on artifact and whole-program control flow.
//   - SMT: Z3 proves (over all inputs) the FUSE/MBA/const-split/weave layers
//     preserve a straight-line arithmetic kernel's value. Exhaustive but tiny
//     scope (flatten:off kernels only — liftSymbolic throws on the flattened
//     dispatcher). emission===emission, not a check against independent truth.
//
// Needs the wasm artifact (npm run build:vm) for the differential half, like the
// runtime e2e/bindings suites. Z3 (z3-solver devDependency) is created once.

import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { VaultModule } from "../../runtime/src/index.js";
import { Assembler } from "../src/assembler.js";
import { decodeModule } from "../test-support/decode.js";
import { liftSymbolic, NotModelableError } from "../test-support/symbolic.js";
import { createZ3 } from "../test-support/z3.js";
import {
  certify,
  runSmtHalf,
  proveKernel,
  runDiffHalf,
  runDiffSensitivity,
  poisonVm,
  runDiffSeed,
  SMT_KERNEL_OPS,
  DIFF_SEEDS,
  SENSITIVITY_SEED,
  MIN_OK_TICKS,
  CLAIM,
} from "../bench/equivalence-cert/certify.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const WASM = resolve(
  here,
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
);

// A representative program: globals as state across ticks, a branch, arithmetic
// the obfuscation inflates, and draw commands — enough that the differential half
// exercises control flow, evolving state and draw output.
const SRC = `
  let x: i32;
  let y: i32;
  let frame: i32;
  export function tick(): void {
    frame = frame + 1;
    x = (x + frame) * 3 ^ (y & 0x5f5f);
    if (x > 1000) {
      y = y + 1;
      x = x - 1000;
    } else {
      y = y ^ (x | frame);
    }
    clear(frame & 63);
    rect(x & 255, y & 255, 8, 8, (x ^ y) & 15);
    number(0, 0, frame, 7);
  }
`;

let Z3;
let wasmModule;
let makeVm;
before(async () => {
  Z3 = await createZ3("ts2vault-equivalence-cert-test");
  wasmModule = await WebAssembly.compile(await readFile(WASM));
  // A FRESH VM instance per call (differential() rebuilds after each trap).
  makeVm = (res) => {
    const inst = new WebAssembly.Instance(wasmModule, {});
    return VaultModule.create(
      { exports: inst.exports, memory: inst.exports.memory },
      res.module,
      res.seed,
      res.globalIndex,
    );
  };
});

// The real Z3 context with simplify() replaced. The lift calls it to fold the FUSE key.
const withSimplify = (simplify) => ({ ...Z3, simplify });

test("M55: a correct program certifies — both halves pass", async () => {
  const cert = await certify(SRC, makeVm, Z3);
  assert.equal(cert.ok, true, "the certificate passes for a known-good program");

  // Differential half: every seed agreed AND met the coverage floor.
  assert.equal(cert.differential.ok, true);
  assert.equal(cert.differential.seedsOk, cert.differential.seedsRun);
  assert.equal(cert.differential.seedsRun, DIFF_SEEDS.length);
  assert.equal(
    cert.differential.lowCoverageSeeds.length,
    0,
    "no seed fell below the coverage floor",
  );
  assert.ok(
    cert.differential.totalTicksCompared >= MIN_OK_TICKS * DIFF_SEEDS.length,
    "compared a real number of ticks, not a vacuous run",
  );

  // SMT half: every attempted kernel proven, none failed.
  assert.equal(cert.smt.ok, true);
  assert.equal(cert.smt.proven, cert.smt.attempted, "every attempted kernel was proven");
  assert.equal(cert.smt.skipped, 0);
  assert.equal(cert.claim, CLAIM);
  assert.equal(cert.smt.failures.length, 0);

  // The differential half discloses its own sensitivity: a planted miscompile was
  // caught by the same harness, so the "seeds agreed" result is not vacuous.
  const sc = cert.differential.sensitivityCheck;
  assert.ok(sc, "the certificate discloses a sensitivity self-check");
  assert.equal(sc.ok, true);
  assert.equal(sc.plantedMiscompileCaught, true, "the planted miscompile was detected");
  assert.equal(typeof sc.caughtAtTick, "number");
});

test("M55: the certificate is HONEST — claim present, no overclaim, limits name dynamic tracing", async () => {
  const cert = await certify(SRC, makeVm, Z3);
  // The claim must describe both halves and never say "proven equivalent" of the program.
  assert.match(cert.claim, /DIFFERENTIAL/);
  assert.match(cert.claim, /SMT/);
  // The honest limit must be present and must name the un-prevented attack.
  assert.match(cert.limits, /TESTING, not proof/);
  assert.match(cert.limits, /dynamic instruction-level tracing/);
  assert.match(cert.limits, /does NOT claim the program is proven equivalent/);
  // And it must not invent a de-obfuscation cost in time/money, nor claim unbreakability.
  assert.doesNotMatch(
    JSON.stringify(cert),
    /\bunbreakable\b|\$\d|\bdollars\b|impossible to (reverse|break)/i,
  );
});

test("M55: the SMT half is NOT vacuous — it detects a genuine inequivalence", async () => {
  // Negative control: the certificate is worthless if proveKernel always says
  // "proven". Build an ADD obfuscated emission and compare it against a SUB
  // baseline term directly — they are different functions, so the solver MUST
  // find a counterexample. This mirrors proveKernel's internals with a deliberate
  // op mismatch, proving the gate's solver call genuinely verifies.
  const a = Z3.BitVec.const("a", 32);
  const b = Z3.BitVec.const("b", 32);
  const vars = [a, b];
  const ks = (op) => [
    { op: "LOADG", g: 0 },
    { op: "LOADG", g: 1 },
    { op },
    { op: "STOREG", g: 0 },
    { op: "HALT" },
  ];
  const dAdd = decodeModule(new Assembler(2, 7, {}).assemble(ks("ADD")), 7);
  const dSub = decodeModule(
    new Assembler(2, 7, { weave: false, fuse: false }).assemble(ks("SUB")),
    7,
  );
  const { term: tAdd } = await liftSymbolic(dAdd.stream, dAdd.pool, vars, Z3);
  const { term: tSub } = await liftSymbolic(dSub.stream, dSub.pool, vars, Z3);
  const solver = new Z3.Solver();
  solver.add(tAdd.neq(tSub));
  assert.equal(
    await solver.check(),
    "sat",
    "ADD-emission vs SUB-baseline MUST be satisfiable (a counterexample exists); " +
      "if this is unsat the SMT check is broken and would rubber-stamp anything",
  );

  // And the real proveKernel proves a matched op (positive control).
  const r = await proveKernel("ADD", 7, Z3);
  assert.equal(
    r.status,
    "proven",
    "ADD obfuscation vs ADD baseline is proven equal over all inputs",
  );
});

test("M55: every modelable kernel op is proven for every SMT seed", async () => {
  const smt = await runSmtHalf(Z3);
  assert.equal(smt.ok, true, `SMT failures: ${JSON.stringify(smt.failures)}`);
  // No op should be silently skipped at the current default (input-independent FUSE
  // keys, no DIV/MOD in the kernel set) — a skip would mean the domain shrank.
  assert.deepEqual(smt.skipped, [], "no kernel fell outside the modelable domain unexpectedly");
  assert.equal(smt.proven, SMT_KERNEL_OPS.length * 3, "proved every op x every SMT seed");
});

test("M55: a certificate whose SMT kernels were mostly skipped does not pass", async () => {
  // Every kernel that reaches a FUSE key falls outside the domain here, so two thirds of
  // the kernels are never proven. The rest being proven must not carry the certificate.
  const cert = await certify(
    SRC,
    makeVm,
    withSimplify(() => {
      throw new NotModelableError("input-dependent key");
    }),
  );
  assert.equal(cert.differential.ok, true, "only the SMT half is impaired in this test");
  assert.equal(cert.ok, false, "a mostly skipped SMT half must fail the certificate");
  assert.equal(cert.smt.ok, false);
  assert.ok(cert.smt.skipped > 0 && cert.smt.proven > 0, "a mix of skipped and proven kernels");
  assert.equal(cert.smt.proven + cert.smt.skipped, cert.smt.attempted);
  assert.ok(cert.smt.proven < cert.smt.minProven, "it failed on the coverage floor");

  // What was skipped, and why, is reported; the claim of a proof is not.
  assert.equal(cert.smt.skippedKernels.length, cert.smt.skipped);
  assert.match(cert.smt.skippedKernels[0].reason, /input-dependent key/);
  assert.notEqual(cert.claim, CLAIM);
  assert.match(cert.claim, /NOT CERTIFIED/);
});

test("M55: an internal Z3 error is a failure, not a skip", async () => {
  // The message is one a corrupted Z3 heap really produced. It says nothing about whether
  // the op is modelable, so it must not be filed under "outside the domain".
  const smt = await runSmtHalf(
    withSimplify(() => {
      throw new Error("memory access out of bounds");
    }),
  );
  assert.equal(smt.ok, false);
  assert.deepEqual(smt.skipped, []);
  assert.ok(smt.failures.length > 0);
  assert.equal(smt.failures[0].status, "error");
  assert.match(smt.failures[0].reason, /memory access out of bounds/);

  // The same for an error from the solver call itself.
  class BrokenSolver extends Z3.Solver {
    async check() {
      throw new Error("Aborted()");
    }
  }
  const broken = await proveKernel("ADD", 1, { ...Z3, Solver: BrokenSolver });
  assert.equal(broken.status, "error");
});

test("M55: an op outside the domain is a skip, and nothing proven is never a pass", async () => {
  const div = await runSmtHalf(Z3, { ops: ["DIV"] });
  assert.equal(div.skipped.length, div.attempted, "DIV has no pure bitvector model here");
  assert.deepEqual(div.failures, []);
  assert.equal(div.ok, false, "all skipped means nothing was shown");

  assert.equal((await runSmtHalf(Z3, { ops: [] })).ok, false, "an empty kernel list is vacuous");
});

test("M55: the differential coverage floor rejects a vacuous run", async () => {
  // The silent-skip guard: differential() returns { ok: true } early on
  // BudgetExceeded / step-limit mismatch, so a cert that only checked `ok` could
  // "pass" having compared ~nothing. Drive runDiffHalf with ticks=1: far below the
  // floor, so even though each seed trivially "agrees" on its one tick, the half
  // must FAIL on coverage rather than report a hollow pass.
  const diff = await runDiffHalf(SRC, makeVm, { ticks: 1 });
  assert.equal(diff.ok, false, "a 1-tick run is below the coverage floor and must not pass");
  assert.ok(diff.lowCoverageSeeds.length > 0, "the low-coverage seeds are reported, not hidden");
});

test("M55: the sensitivity self-check catches a planted miscompile", async () => {
  // The differential half's own non-vacuity proof: run a deliberately broken VM
  // (one state slot bit-flipped) through the SAME harness and confirm it is caught.
  const sens = await runDiffSensitivity(SRC, makeVm);
  assert.equal(sens.ok, true, "a planted miscompile must be detected");
  assert.equal(sens.caught, true);
  assert.equal(sens.seed, SENSITIVITY_SEED);
  assert.equal(typeof sens.tick, "number", "it reports where the divergence was caught");
});

test("M55: the sensitivity check is itself non-vacuous — a CLEAN VM is NOT 'caught'", async () => {
  // Guard the guard: if the harness disagreed with the oracle no matter what, the
  // "caught" result would be meaningless (it would fire for any VM, poisoned or
  // not). Run the SAME sensitivity seed against the genuine (un-poisoned) VM and
  // confirm it AGREES — so the detection above is caused by the planted poison, not
  // by the seed or harness always disagreeing.
  const clean = await runDiffSeed(SRC, makeVm, SENSITIVITY_SEED);
  assert.equal(clean.ok, true, "the clean VM agrees with the oracle on the sensitivity seed");
  assert.ok(clean.enoughCoverage, "and it compared enough ticks to be a real agreement");

  // Belt and suspenders: the poisoned factory from poisonVm must itself produce a
  // run that FAILS on the same seed — the mirror image of the clean run above.
  const poisoned = await runDiffSeed(SRC, poisonVm(makeVm), SENSITIVITY_SEED);
  assert.equal(
    poisoned.ok,
    false,
    "the poisoned VM is rejected on the same seed the clean one passed",
  );
});

test("M55: the certificate is deterministic (stable gate)", async () => {
  // Pinned seeds + layout; the only randomness-shaped input is the per-seed nudge,
  // which is seeded. Two runs must produce the same pass/fail and the same counts.
  const a = await certify(SRC, makeVm, Z3);
  const b = await certify(SRC, makeVm, Z3);
  assert.equal(a.ok, b.ok);
  assert.equal(a.differential.totalTicksCompared, b.differential.totalTicksCompared);
  assert.equal(a.differential.totalTraps, b.differential.totalTraps);
  assert.equal(a.smt.proven, b.smt.proven);
  assert.deepEqual(a.differential.trapsExercised, b.differential.trapsExercised);
});

test("M55: the certificate printed in the README is what the CLI prints", async () => {
  // Both READMEs show this output and call it the real, full one. Only the line wrapping
  // of the limits paragraph may differ.
  const flat = (text) => text.trim().replace(/\s+/g, " ");
  const cli = resolve(here, "../bench/equivalence-cert/run.mjs");
  const printed = flat(execFileSync(process.execPath, [cli], { encoding: "utf8" }));
  for (const file of ["README.md", "README.en.md"]) {
    const readme = await readFile(resolve(here, "../../..", file), "utf8");
    const shown = readme.match(/^\$ npm run certify\n([^]*?)^```$/m)?.[1];
    assert.ok(shown, `${file}: no "$ npm run certify" output found`);
    assert.equal(flat(shown), printed, `${file} is out of date: run npm run certify and paste it`);
  }
});
