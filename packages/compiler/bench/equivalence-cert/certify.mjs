// Build-time EQUIVALENCE CERTIFICATE (M55) — does the obfuscated module still
// compute the same function as the source?
//
// This is the third pillar of ts2vault's "measured, not asserted" story, after
// the de-obfuscation-cost metric (M53, ../deobf-cost) and the protection report
// (M54). M53 asks "how much code did the arithmetic layers add?"; M54 asks
// "what was applied?"; M55 asks the correctness question an author actually
// loses sleep over: "did all that obfuscation silently BREAK my logic?"
//
// Dev-only, like fuzz/ and bench/deobf-cost/: every package's shipped `files`
// list is ["src","types"], so this never enters the npm package, and z3-solver
// is a devDependency. The certificate only READS compile() output; it never
// rewrites a module, so emitted bytes are byte-identical whether or not a
// certificate is produced.
//
// TWO HONESTLY-LABELLED HALVES
// ----------------------------
// The user's spec names "N fuzz seeds + SMT MBA identities". These cover
// DIFFERENT scopes, and the certificate says so rather than blurring them:
//
//   (1) DIFFERENTIAL (the real "same function?" answer). Runs the project's
//       existing whole-program differential harness (../../fuzz/differential.js)
//       on THIS source, compiled with the SHIPPING options (flatten on, fuse on),
//       over N pinned seeds x T ticks. The reference side is ../../fuzz/
//       reference.js `Reference` — an AST interpreter that shares NOTHING with
//       the compiler (no IR, no lowering, no folder), so agreement is a genuine
//       cross-check of two independent readings of the source (the Alive2 /
//       translation-validation discipline). This is the ONLY half that exercises
//       the actually-shipped artifact end-to-end: control flow, loops, CALL,
//       globals-as-state across ticks, DIV/MOD traps and draw commands. It is
//       EVIDENCE (sampling), never proof — see assertEnoughCoverage for why we
//       must guard against a vacuous "pass".
//
//   (2) SMT (exhaustive, but a tiny scope). For each straight-line pure-i32
//       arithmetic kernel, Z3 proves (unsat over all 2^32 / 2^64 inputs) that the
//       obfuscation LAYERS (FUSE + MBA + const-split + weave) preserve the
//       kernel's value: the full-obfuscation emission equals a layers-off
//       emission. This can only run on a flatten:FALSE re-compile — liftSymbolic
//       throws on the shipped flatten:true dispatcher ("op 'LT' is not
//       symbolically modelable"), verified empirically. So the SMT half proves a
//       property of the arithmetic-obfuscation layers, NOT of the shipped
//       flattened module and NOT of the frontend lowering. Both emissions come
//       from the same compiler, so this is emission===emission, not a check
//       against independent ground truth.
//
// THE HONEST SPLIT, stated plainly:
//   - SMT proves emission === emission (obf layers preserve arithmetic), forall inputs.
//   - DIFFERENTIAL proves independent-source-model === shipped-VM, over sampled inputs.
// Only the differential half rests on a truly independent oracle, and only it
// touches the shipped flatten:on artifact. A miscompile that manifests ONLY under
// flatten:true AND only on an input/state vector the N seeds never reach would
// slip past both halves; the certificate discloses this residual risk rather than
// papering over it. See LIMITS below and docs/security.md §7.

import { compile } from "../../src/index.js";
import { Assembler } from "../../src/assembler.js";
import { decodeModule } from "../../test-support/decode.js";
import { liftSymbolic, NotModelableError } from "../../test-support/symbolic.js";
import { differential } from "../../fuzz/differential.js";

// Pinned so the certificate is a DETERMINISTIC gate (same inputs build-to-build),
// exactly like M53's bench SEEDS. These seeds drive differential()'s per-slot
// state nudges and the per-build crypto/layout.
export const DIFF_SEEDS = [1, 2, 3, 5, 7, 11, 13, 17, 19, 23];
// Ticks compared per seed. The differential harness recovers from traps and keeps
// going, so a few hundred ticks per seed exercise a lot of state evolution.
export const DIFF_TICKS = 240;
// A build key for the differential half (any value works — the VM decrypts
// internally; we only need the compile to succeed with split-key on). The default
// keyB is PUBLIC and that is fine here: we are testing semantics, not protecting a
// release. compile() fails closed only when a *plugin production build* leaves
// keyB default (M39); the compiler itself does not.

// The pure binary ops whose arithmetic obfuscation the SMT half can fully model
// (FUSE pool + MBA). DIV/MOD are excluded on purpose: trap + INT_MIN/-1 wrap are
// not a pure bitvector identity (same boundary as the SMT proof / symEvalOps).
export const SMT_KERNEL_OPS = ["ADD", "SUB", "MUL", "BAND", "BOR", "BXOR", "SHL", "SHR"];
// Seeds for the SMT half: fewer than DIFF_SEEDS because each is an EXHAUSTIVE
// proof over all inputs, not a sample — we vary the seed only to prove it for
// several independent per-build obfuscation layouts.
export const SMT_SEEDS = [1, 2, 3];
// The share of attempted kernels that must be PROVEN for the SMT half to pass. It is 1
// because SMT_KERNEL_OPS lists only ops the lift can model, and because the certificate's
// claim says "each" kernel: a skipped kernel would make that sentence false. If an
// obfuscation change ever puts one of these ops outside the domain, narrow the kernel list
// or lower this floor on purpose, and reword CLAIM with it.
export const MIN_PROVEN_RATIO = 1;

// The minimum compared ("ok") ticks a differential run must reach for the seed to
// count. differential() returns { ok: true } early and silently on BudgetExceeded
// and on a step-limit tick it cannot line up (fuzz/differential.js:77,85); without
// this floor the certificate could "pass" having compared almost nothing. A real
// in-subset program ticks hundreds of times before any budget concern, so a floor
// well below DIFF_TICKS still catches a vacuous run while tolerating a program that
// legitimately traps and recovers a lot.
export const MIN_OK_TICKS = Math.floor(DIFF_TICKS * 0.5);

// One straight-line kernel: g0 = g0 OP g1, over two symbolic inputs (LOADG).
function kernelStream(op) {
  return [
    { op: "LOADG", g: 0 },
    { op: "LOADG", g: 1 },
    { op },
    { op: "STOREG", g: 0 },
    { op: "HALT" },
  ];
}

/**
 * SMT half for one op under one seed: prove the full-obfuscation emission and a
 * layers-off emission of the SAME kernel compute the same i32 value for ALL
 * inputs. Returns { op, seed, status, nodesObf, nodesBase, model?, reason? } where
 * status is "proven", "counterexample", "unknown" (Z3 gave up), "skipped" (outside
 * the modelable domain) or "error" (the check itself broke, e.g. inside Z3).
 *
 * Both streams are assembled directly (not via compile()) because the kernel has
 * no control flow — this is exactly M53's bench route, and it keeps the SMT half
 * on the straight-line domain liftSymbolic can model. `Z3` is a z3-solver Context
 * API object (BitVec + Solver + simplify).
 */
export async function proveKernel(op, seed, Z3) {
  const a = Z3.BitVec.const("a", 32);
  const b = Z3.BitVec.const("b", 32);
  const vars = [a, b];

  // Full shipping-default arithmetic obfuscation (FUSE + weave + const-split + MBA).
  const obfBytes = new Assembler(2, seed, {}).assemble(kernelStream(op));
  // Layers-off baseline: same frontend, obfuscation layers that inflate arithmetic
  // turned off. This is an EMISSION baseline, NOT independent ground truth.
  const baseBytes = new Assembler(2, seed, { weave: false, fuse: false }).assemble(
    kernelStream(op),
  );

  let termObf, termBase, nodesObf, nodesBase;
  try {
    const dObf = decodeModule(obfBytes, seed);
    const dBase = decodeModule(baseBytes, seed);
    ({ term: termObf, nodes: nodesObf } = await liftSymbolic(dObf.stream, dObf.pool, vars, Z3));
    ({ term: termBase, nodes: nodesBase } = await liftSymbolic(dBase.stream, dBase.pool, vars, Z3));
  } catch (e) {
    // Only an op the lift cannot model (e.g. a future input-dependent FUSE key) is a
    // skip. Anything else means the check broke, and must not look like one.
    const status = e instanceof NotModelableError ? "skipped" : "error";
    return { op, seed, status, reason: e.message };
  }
  if (!termObf || !termBase) {
    return { op, seed, status: "error", reason: "kernel produced no value term" };
  }

  const solver = new Z3.Solver();
  let res;
  try {
    solver.add(termObf.neq(termBase)); // seek an input where obfuscated != baseline
    res = await solver.check();
  } catch (e) {
    return { op, seed, status: "error", reason: e.message, nodesObf, nodesBase };
  }
  if (res === "unsat") {
    return { op, seed, status: "proven", nodesObf, nodesBase };
  }
  if (res === "sat") {
    const m = solver.model();
    return {
      op,
      seed,
      status: "counterexample",
      nodesObf,
      nodesBase,
      model: `a=${m.eval(a)}, b=${m.eval(b)}`,
    };
  }
  return { op, seed, status: "unknown", nodesObf, nodesBase };
}

/**
 * Run the whole SMT half. Returns
 * { ok, attempted, proven, minProven, skipped: [{op,seed,reason}],
 *   failures: [{op,seed,status,model?,reason?}], details }.
 * ok iff nothing failed AND enough kernels were proven. A skip is not a failure (the
 * kernel is outside the modelable domain, which says nothing about the obfuscation),
 * but it is not evidence either, so the coverage floor decides how many are tolerable.
 * This is the SMT counterpart of MIN_OK_TICKS in the differential half.
 */
export async function runSmtHalf(
  Z3,
  { ops = SMT_KERNEL_OPS, seeds = SMT_SEEDS, minProvenRatio = MIN_PROVEN_RATIO } = {},
) {
  let proven = 0;
  const skipped = [];
  const failures = [];
  const details = [];
  for (const op of ops) {
    for (const seed of seeds) {
      const r = await proveKernel(op, seed, Z3);
      details.push(r);
      if (r.status === "proven") proven += 1;
      else if (r.status === "skipped") skipped.push({ op, seed, reason: r.reason });
      else failures.push(r);
    }
  }
  const attempted = details.length;
  // At least one, so an empty kernel list cannot pass vacuously.
  const minProven = Math.max(1, Math.ceil(attempted * minProvenRatio));
  return {
    ok: failures.length === 0 && proven >= minProven,
    attempted,
    proven,
    minProven,
    skipped,
    failures,
    details,
  };
}

/**
 * Differential half for one source, one seed. Compiles with the SHIPPING options
 * (flatten on, fuse on — the real artifact) and runs the independent AST reference
 * against the real VM, tick by tick, over DIFF_TICKS ticks.
 *
 * `makeVm` is a factory `(res) => VaultModule-like` the caller supplies (so this
 * module does not depend on the runtime/wasm — the test and the CLI wire it). It
 * receives the compile() result and must return an object with the VM I/O contract
 * differential() expects (numGlobals/setSlot/tick/snapshot/drawCommands).
 *
 * Returns { seed, ok, ticks, traps, trapCounts, enoughCoverage, msg? }.
 * `enoughCoverage` is false when fewer than MIN_OK_TICKS ticks were actually
 * compared — a vacuous run that must NOT be read as a pass.
 */
export async function runDiffSeed(source, makeVm, seed, { ticks = DIFF_TICKS } = {}) {
  // Shipping options. rotateSeed-style per-build randomness is pinned by `seed`
  // so the gate is deterministic. allowDefaultKeyB is irrelevant at the compiler
  // layer (that check lives in the plugin); compile() just needs to succeed.
  const res = compile(source, {
    seed,
    layoutSeed: seed ^ 0x55555555,
    flattenSeed: seed ^ 0x33333333,
    hashSeed: seed ^ 0x0f0f0f0f,
  });
  const r = await differential(source, () => makeVm(res), {
    ticks,
    seed,
    hashSeed: res.hashSeed,
  });
  const comparedOk = (r.ticks ?? 0) - (r.traps ?? 0);
  return {
    seed,
    ok: r.ok,
    ticks: r.ticks ?? 0,
    traps: r.traps ?? 0,
    trapCounts: r.trapCounts ?? {},
    enoughCoverage: comparedOk >= MIN_OK_TICKS,
    ...(r.ok ? {} : { msg: r.msg, tick: r.tick }),
  };
}

/**
 * Run the whole differential half. Returns
 * { ok, seedsRun, seedsOk, totalTicks, totalTraps, trapNames: string[],
 *   lowCoverageSeeds: number[], failures: [...] }.
 * ok iff every seed agreed AND every seed reached MIN_OK_TICKS compared ticks —
 * the coverage floor is part of the pass condition, so a silently-truncated run
 * fails loudly instead of masquerading as success.
 */
export async function runDiffHalf(source, makeVm, { seeds = DIFF_SEEDS, ticks = DIFF_TICKS } = {}) {
  const perSeed = [];
  for (const seed of seeds) {
    perSeed.push(await runDiffSeed(source, makeVm, seed, { ticks }));
  }
  const failures = perSeed.filter((s) => !s.ok);
  const lowCoverage = perSeed.filter((s) => s.ok && !s.enoughCoverage);
  const trapNames = [...new Set(perSeed.flatMap((s) => Object.keys(s.trapCounts)))].sort();
  return {
    ok: failures.length === 0 && lowCoverage.length === 0,
    seedsRun: perSeed.length,
    seedsOk: perSeed.filter((s) => s.ok && s.enoughCoverage).length,
    totalTicks: perSeed.reduce((n, s) => n + s.ticks, 0),
    totalTraps: perSeed.reduce((n, s) => n + s.traps, 0),
    trapNames,
    lowCoverageSeeds: lowCoverage.map((s) => s.seed),
    failures,
    perSeed,
  };
}

// The single seed the sensitivity probe runs under. One is enough: the probe is
// not sampling the input space, it is asking a yes/no question about the harness
// itself ("does a planted miscompile get caught?"). Picked from DIFF_SEEDS so the
// probe runs the same compile path the real differential half does.
export const SENSITIVITY_SEED = DIFF_SEEDS[0];

/**
 * Wrap a VM factory so every instance reports a DELIBERATELY WRONG state: each
 * snapshot() has one slot bit-flipped (~v, so it differs even when the real value
 * is 0 or -1). Nothing else is touched — tick(), drawCommands(), setSlot() and the
 * slot count are the genuine VM's. This is a planted miscompile the differential
 * half MUST catch; if it doesn't, the "seeds agreed" result is vacuous.
 *
 * Why corrupt snapshot() and not setSlot(): snapshot() is the comparison's
 * observation point, so flipping it guarantees a divergence on the first non-empty
 * state tick regardless of how recover()/nudge() reseed slots. A bit flip (not +1)
 * differs for every possible i32, so the probe cannot accidentally land on the
 * real value.
 */
export function poisonVm(makeVm) {
  return async (res) => {
    const vm = await makeVm(res);
    return {
      numGlobals: vm.numGlobals,
      setSlot: (i, v) => vm.setSlot(i, v),
      tick: () => vm.tick(),
      drawCommands: () => vm.drawCommands(),
      snapshot: () => {
        const s = vm.snapshot();
        if (s.length > 0) s[0] = ~s[0]; // planted divergence
        return s;
      },
    };
  };
}

/**
 * Sensitivity self-check: run ONE differential seed against a deliberately broken
 * VM (poisonVm) and confirm the harness REJECTS it. Returns
 * { ok, caught, tick?, msg? } — ok/caught is true iff the planted miscompile was
 * detected (the differential seed failed). A true result means the differential
 * half demonstrably has teeth on this source; a false result means the comparison
 * is not actually comparing, and the whole certificate must fail.
 *
 * This disclosure answers the obvious objection to a passing differential result:
 * "how do I know the oracle and the VM aren't both wrong, or not compared at all?"
 * — by showing the same machinery catching a known-bad VM on the same program.
 */
export async function runDiffSensitivity(
  source,
  makeVm,
  { seed = SENSITIVITY_SEED, ticks = DIFF_TICKS } = {},
) {
  const r = await runDiffSeed(source, poisonVm(makeVm), seed, { ticks });
  // We WANT this seed to fail. caught === the planted divergence was detected.
  const caught = r.ok === false;
  return {
    ok: caught,
    caught,
    seed,
    ...(caught ? { tick: r.tick, msg: r.msg } : {}),
  };
}

// The exact, defensible claim and the honest limit the certificate carries, kept
// here as the single source of truth so the CLI, the JSON and any test agree
// verbatim. Mirrors the M54 report's honesty discipline: no "proven equivalent"
// for the whole program, no de-obfuscation cost in time or money.
export const CLAIM =
  "ts2vault equivalence certificate (build-time; does not alter the shipped module). " +
  "DIFFERENTIAL: this source, compiled with the shipping options (flatten + fuse on), " +
  "agreed with an independent AST reference interpreter on trap, state and draw across " +
  "every compared tick, over N seeds; and the same harness, run against a VM with one " +
  "state slot deliberately corrupted, REJECTED it — so the agreement is a real comparison, " +
  "not a vacuous pass. SMT: for each straight-line arithmetic kernel, Z3 proved (over all " +
  "inputs) that the FUSE/MBA/const-split/weave obfuscation preserves the kernel's i32 value.";

// What a certificate says instead of CLAIM when it did not pass, so that the JSON of a
// failed run never carries the sentence "Z3 proved ..." next to `ok: false`.
export const NO_CLAIM =
  "NOT CERTIFIED: at least one half failed or covered too little, so this run makes no " +
  "equivalence claim. See `differential` and `smt` for what was and was not checked.";

export const LIMITS =
  "Limits (honest, per docs/security.md §7): the SMT half PROVES equivalence only for " +
  "straight-line pure-i32 arithmetic kernels (no div/mod, comparisons, control flow, calls, " +
  "locals, draw or state) and only for a flatten-off compile — it does NOT cover the shipped " +
  "flattened module or the frontend lowering. The differential half is TESTING, not proof: " +
  "agreement over N seeds x T ticks samples the input/state space and cannot prove the absence " +
  "of a divergence on an input or branch it did not reach (ticks too long to line up are " +
  "reported as skipped). This certificate attests semantic preservation to the extent " +
  "tested/proven above; it does NOT claim the program is proven equivalent, and it says nothing " +
  "about resistance to dynamic instruction-level tracing.";

/**
 * Produce the full certificate object for one source. `makeVm` is the VM factory
 * (see runDiffSeed); `Z3` is a z3-solver Context. Returns a JSON-serialisable
 * object with both halves, an overall `ok`, and the claim/limits text.
 */
export async function certify(source, makeVm, Z3, opts = {}) {
  const smt = await runSmtHalf(Z3, opts.smt);
  const diff = await runDiffHalf(source, makeVm, opts.diff);
  // Self-check the differential half's sensitivity: a planted-miscompile VM MUST
  // be rejected, or the "seeds agreed" above is vacuous. Part of the pass gate.
  const sensitivity = await runDiffSensitivity(source, makeVm, opts.sensitivity);
  const ok = smt.ok && diff.ok && sensitivity.ok;
  return {
    ok,
    metric: "equivalence-certificate",
    differential: {
      ok: diff.ok,
      oracle: "independent AST reference interpreter (fuzz/reference.js)",
      config: "shipping (flatten on, fuse on)",
      seedsRun: diff.seedsRun,
      seedsOk: diff.seedsOk,
      totalTicksCompared: diff.totalTicks,
      totalTraps: diff.totalTraps,
      trapsExercised: diff.trapNames,
      minOkTicks: MIN_OK_TICKS,
      lowCoverageSeeds: diff.lowCoverageSeeds,
      failures: diff.failures.map((f) => ({ seed: f.seed, tick: f.tick, msg: f.msg })),
      // Disclosure: the differential machinery, run against a VM with one slot
      // deliberately corrupted, caught the divergence — so a clean result above
      // is a real agreement, not a comparison that never compared.
      sensitivityCheck: {
        ok: sensitivity.ok,
        description:
          "a deliberately miscompiled VM (one state slot bit-flipped) was run through the SAME differential harness and MUST be rejected",
        plantedMiscompileCaught: sensitivity.caught,
        seed: sensitivity.seed,
        ...(sensitivity.caught ? { caughtAtTick: sensitivity.tick, detail: sensitivity.msg } : {}),
      },
    },
    smt: {
      ok: smt.ok,
      domain: "straight-line pure-i32 arithmetic kernels, flatten off",
      attempted: smt.attempted,
      proven: smt.proven,
      minProven: smt.minProven,
      skipped: smt.skipped.length,
      skippedKernels: smt.skipped,
      kernelsAttempted: opts.smt?.ops ?? SMT_KERNEL_OPS,
      failures: smt.failures.map((f) => ({
        op: f.op,
        seed: f.seed,
        status: f.status,
        model: f.model,
        reason: f.reason,
      })),
    },
    claim: ok ? CLAIM : NO_CLAIM,
    limits: LIMITS,
  };
}
