# Design note: obfuscation strength — from "asserted" to "measured" (De-obfuscation Cost)

> Context: every obfuscation layer so far (flattening, MBA, opaque predicates,
> constant masking, FUSE merging …) has been argued "strong" in **prose**. This
> note records the first mechanism (M53) that points the project's OWN Z3 pipeline
> at the obfuscated arithmetic as an **automated analyst** and logs a
> **reproducible strength number** per build — plus its **honest boundary**.
> Verdict: **GO** — it touches no VM / wire format / VERSION; it is "measurement
> only", in the same bucket as the SMT proof (M44-H).

Background: automated de-obfuscation research (Loki, USENIX Sec'22; GAMBA, Denuvo)
demonstrates strength only with one-off paper benchmarks. Almost no OSS obfuscator
runs an automated de-obfuscator as a standing, per-build **regression** of
strippability. This VM already has the machinery to **prove correctness with Z3**
(`mba.js` `symEvalOps`/`proveRewrite`, `test/mba.smt.test.js`), so the same base
can be **turned to the attacker side**.

---

## 1. What is measured — symbolic expression node count

Decode a shipped module back to its op stream (`test-support/decode.js`
`decodeModule`) and reduce it to a single Z3 BitVec(32) term over **symbolic
inputs `a, b`** (`test-support/symbolic.js` `liftSymbolic` — a sibling of
`evalStream` (concrete i32) and `symEvalOps` (Z3 terms for the proof); the stack
walk is identical):

- `LOADG idx` → the symbolic input `vars[idx]`
- `PUSHC`/`PUSHI` → a concrete BitVec literal
- `FUSE` → the key sub-expression is pure arithmetic over build constants, so it
  folds to a literal (`Z3.simplify`); its low 3 bits pick the pool op (exactly the
  VM's `h_fuse` `k & 7`).

**The metric is that term's node count** — the size of the expression an automated
simplifier (or an analyst's tooling) must reduce to recover the bare `a OP b`.
Fixed seeds and a deterministic fold make it **reproduce exactly** build-to-build
(the premise of a regression gate).

Measured (`bench/deobf-cost/run.mjs`, mean over 10 seeds): a bare binary op is ~3
nodes; under the shipping defaults it is **4.3×–8×** larger (ADD 7.3x / SUB 8x /
MUL 6.2x / BAND·BOR 4.8x / BXOR 4.3x, up to 70–79 nodes). The FUSE opaque-key chain
dominates.

## 2. Why node count — and why NOT solver time (the honest boundary)

A PoC compared two candidate metrics:

- **Node count**: discriminates obfuscation **cleanly and monotonically** (all-off
  ~4 → +weave ~6.6 → +fuse ~18.5 → defaults ~30.6). An intrinsic, third-party-ish
  structural quantity that is hard to game.
- **Z3 solver time** (time to decide "is this term ADD?"): does **not**
  discriminate. Once lifted to a bitvector term, Z3's decision procedure strips the
  whole MBA/FUSE chain in **~1ms** whether obfuscated or not.

So this measures **static structural-simplification resistance** — the cost to
*reach* a clean symbolic form (recover the opcode set, the per-build layout
permutation, the FUSE pool semantics, fold the opaque key). **Measuring solver time
would be theater** (near-zero delta), so it is not used.

## 3. Honest limits (always stated alongside)

- **Dynamic analysis is out of scope.** A symbolic executor + SMT that **already
  has the VM-semantics lift** strips the lifted arithmetic in ~ms. This metric is
  the static cost to *reach* that lift, not resistance to runtime instruction-level
  tracing (`docs/security.md §7` states that is not prevented).
- **MBA alone is reducible by GAMBA et al.** — by design (`mba-hardening.md`). The
  residual resistance this metric reflects comes from the FUSE opaque key + the
  recursion depth.
- It must **never** print a de-obfuscation cost in money or hours (that would
  betray the project's honesty). Only node-count ratios.

## 4. Mechanism and the regression gate

- `test-support/symbolic.js` — the lift (above). Imports `FUSE_POOL` from `mba.js`
  so it can never drift from the VM pool order.
- `bench/deobf-cost/kernels.mjs` — emit fixed-seed kernels (`g0 = g0 OP g1`),
  decode, lift, collect node-count stats for baseline (fuse+weave off) and
  obfuscated (defaults).
- `bench/deobf-cost/baseline.json` — the **committed reference**.
- `bench/deobf-cost/run.mjs` — print the report / `--update` to regenerate the
  baseline / `--json`.
- `test/deobf-cost.test.js` — the regression gate:
  (a) measurements match the committed baseline **exactly** (deterministic, so a
  drift means an obfuscation change moved it → `--update` and **review the diff**;
  a DROP in the obfuscated node count is a regression),
  (b) a value floor: obfuscated mean ≥ **3×** baseline (even a deliberate baseline
  regen cannot silently accept degradation to near-identity),
  (c) reproducibility (two measurements agree).

z3-solver is an existing devDependency; the measurement is fast (~0.5s) so it runs
in the ordinary compiler suite.

## 5. Next step (separate PR) — a named external de-obfuscator

Run GAMBA/SiMBA (Denuvo, **GPL-3.0**) **CI-only** (never distributed; `files` is
`src`/`types`) at a pinned commit, to add third-party external confirmation. GPL
cannot be vendored into the MIT tree, so it must be cloned on a hosted ubuntu
runner, pinned, and documented as "CI-only, not distributed". Frame honestly that
MBA alone is *meant* to be GAMBA-reducible; the residual signal is the FUSE opaque
key + depth. This note's z3 version is the zero-dependency, GPL-free minimal first
cut.

---

## 6. Conclusion

- **GO**: obfuscation strength from "asserted" to "measured". VM-invariant,
  measurement-only, deterministic — the same "verification-only" bucket as the SMT
  proof.
- The metric is the **symbolic expression node count** (static structural-
  simplification resistance). Solver time is theater, so it is not used.
- It makes **no claim about dynamic-tracing resistance** (`security.md §7` stance
  intact). This is what lets the project's differentiator — "an OSS VM that
  regression-tests its obfuscation strength in CI" — stand without hype.

See also: [mba-hardening.en.md](mba-hardening.en.md),
[handler-semantic-merging.en.md](handler-semantic-merging.en.md),
[../security.en.md](../security.en.md) §7 (honest limits).
