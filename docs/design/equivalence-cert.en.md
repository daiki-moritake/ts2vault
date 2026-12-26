# Equivalence certificate (M55) — did obfuscation break the logic?

**Verdict: GO (implemented; build-time verification tooling only).** The more
obfuscation you pile on, the more an author's real worry shifts to "it got stronger
but quietly changed behaviour." ts2vault turns its own verification stack (the
differential fuzzer + Z3) around to show, at build time, that **the output still
computes the same function as the source**. It does not ship (`files: ["src","types"]`
excludes `bench/`) and does not change the emitted module bytes. z3-solver stays a
devDependency.

Third of the "measured, not asserted" trilogy: M53 (de-obfuscation cost = how much code
the arithmetic layers add), M54 (protection report = what was applied), **M55
(equivalence = did it break the logic)**.

## The honesty crux: two halves of different scope, labelled explicitly

The spec's "N fuzz seeds + SMT MBA identities" names **two different scopes**. The
certificate reports them separately rather than blurring them.

### (1) Differential (N seeds) — the real "same function?" answer

- Drives the existing **`fuzz/differential.js`** against **this source**.
- Reference oracle = **`fuzz/reference.js` `Reference`**: an interpreter that runs the
  `.ts2` **AST directly** and **shares nothing** with the compiler — no IR, no lowering,
  no constant folder (its header says so). So agreement is a cross-check of two
  independent readings of the source (the Alive2 / translation-validation discipline).
- Executable side = the encrypted module compiled with the **shipping options** (flatten
  on, fuse on), run on the real wasm VM (which decrypts internally).
- N pinned seeds nudge per-slot state and T ticks compare trap name + full state snapshot
  + draw-command buffer, tick by tick. It is the **only half that drives the shipped
  artifact end to end**: control flow, loops, CALL, DIV/MOD traps, draw.
- It is **evidence (sampling), not proof** — a divergence on an input or branch it never
  reaches is invisible.

**Critical pitfall (mitigated)**: `differential()` returns `{ok:true}` silently on
BudgetExceeded (differential.js:77) and on a step-limit tick it cannot line up (:85). A
certificate that only checks `ok` could "pass" having compared almost nothing. So the
pass condition requires the compared ok-tick count to clear a floor (`MIN_OK_TICKS`) — the
same idea as M31's `FUZZ_MIN_OK` shrink guard.

### (2) SMT (exhaustive, tiny scope)

- For each straight-line pure-i32 arithmetic kernel (`g0 = g0 OP g1`), Z3 proves (over
  **all** inputs) that the obfuscation layers (FUSE/MBA/const-split/weave) preserve the
  kernel's value: lift the full-obfuscation term and the layers-off term, check
  `neq → unsat`.
- **Empirically-verified boundary**: this can only run on a `flatten:false` re-compile. On
  the shipped `flatten:true`, `liftSymbolic` stops at a comparison op (`op 'LT' is not
  symbolically modelable`, measured). So the SMT half proves **emission === emission** (the
  layers preserve arithmetic), **not the shipped module and not the frontend lowering**.
- Both emissions come from the same compiler, so a shared frontend bug is invisible to SMT
  (do not treat the layers-off side as ground truth — the only independent oracle is the
  differential half's `reference.js`).
- It also cites the standing **`provePool`/`proveFuse`** proofs (every MBA rewrite and the
  whole FUSE superoperator proven over 2³² inputs, gated in `mba.smt.test.js`).

### Soundness check: the certificate is not vacuous

An always-PASS certificate is worthless. The test includes a **negative control**:
comparing an ADD obfuscated emission against a SUB baseline term makes the solver return a
**counterexample (`sat`)** — verified — so the SMT solver call genuinely verifies rather
than rubber-stamping. The differential half, driven with ticks=1, is confirmed to **fail on
the coverage floor**.

The differential half also carries a **sensitivity self-check**. The coverage floor guards
"did we compare enough ticks?", but not "does the comparison actually have teeth?". So every
run pushes a **deliberately broken VM** (`poisonVm`: one `snapshot()` slot bit-flipped to
`~v`, which differs even when the real value is 0 or -1) through the **same differential
harness** and confirms it is **rejected**. The harness is untouched — only the VM is wrapped
from the outside — so the oracle's independence is preserved. If the planted miscompile is
not caught, `cert.ok` is `false`; this is the strongest guard against a vacuous pass, and it
is disclosed as `sensitivityCheck.plantedMiscompileCaught` (the evidence that "10/10 seeds
agreed" is a real comparison, not a comparison that never compared). The test has both
controls: the poisoned VM is rejected, while the clean VM passes on the same seed — proving
the detection is caused by the poison, not by a harness that always disagrees.

## The honest split (stated in the certificate and the disclaimer)

- **SMT = emission ≡ emission** (the layers preserve arithmetic; exhaustive over all inputs).
- **Differential = independent source-model ≡ shipped VM** (sampled).
- Only the differential half rests on an independent oracle, and only it touches the shipped
  flatten:on artifact.
- The **residual risk** (a miscompile only under flatten:true *and* only on inputs the N
  seeds miss) can slip past both — it is disclosed, not hidden. It does **not** claim the
  program is proven equivalent.

## Implementation

- `packages/compiler/bench/equivalence-cert/certify.mjs` — `certify(source, makeVm, Z3)`:
  runs both halves, returns `{ ok, differential, smt, claim, limits }`. `makeVm` is a VM
  factory injected by the caller (so this module needs no runtime/wasm dependency).
- `packages/compiler/bench/equivalence-cert/run.mjs` — CLI (human-readable / `--json` / `--file`).
- `packages/compiler/test/equivalence-cert.test.js` — deterministic gate (positive PASS, SMT
  negative control, coverage floor, sensitivity self-check + its own non-vacuity control,
  determinism).
- Seeds, ticks and layout are pinned for determinism. Every Z3 call is async (one Context in
  `before()`).

Related: [deobf-cost-metric.en.md](deobf-cost-metric.en.md) (M53), [../security.en.md](../security.en.md) §9,
`fuzz/differential.js` / `fuzz/reference.js` / `test-support/symbolic.js` / `src/mba.js`.
