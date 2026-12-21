# Design note: hardening MBA obfuscation (Loki-style diversification and depth)

日本語: **[mba-hardening.md](mba-hardening.md)**

> **Status: design (ready to implement).** An honest assessment of ts2vault's
> current resistance to 2020s automated MBA simplifiers (MBA-Blast / GAMBA /
> ProMBA / XSmir), and a hardening plan carried over from Loki (USENIX Sec'21).

See also: [security.en.md](../security.en.md) (the 6 layers; layer ⑤ = MBA /
instruction substitution), [ts-compat-mechanisms.en.md](ts-compat-mechanisms.en.md)
(the verification invariants INV),
`packages/compiler/src/assembler.js` (`#substPass` / `#splitConstPass`).

---

## 1. Honest assessment of the current state (face the weakness first)

ts2vault's instruction substitution (`assembler.js` `#substPass`, M28/29/32/34) and
constant splitting (`#splitConstPass`, M30) are **value-equivalent and verified on a
grid**, but their obfuscation *structure* is exactly the shape 2020s attacks handle
best:

| Current property | What it means to an attacker |
| --- | --- |
| **A fixed 7-identity table** (ADD/SUB, BXOR, MUL×2, DIV×2, MOD×2) | Pattern-match simplifiers (SSPAM family) peel all patterns as known |
| **Depth 1, non-recursive** (one op → one sequence, once) | One simplification pass solves it; no nesting to protect |
| **The BXOR identity is linear MBA** `a^b = (a+b) - 2*(a&b)` | MBA-Blast's core specialty; linear MBA is solved at the frontier |
| **Single-level 2-way constant split** (XOR/ADD/SUB, one stage) | Folds back via constant propagation / simple algebra |
| **Small constants, few variables** | The region GAMBA et al. solve fastest and most accurately |

**Blunt conclusion: assume the current MBA is peeled nearly automatically by a
GAMBA / MBA-Blast / ProMBA-class simplifier.** The values are correct and it is one
*layer* of obfuscation, but on its own it is weak against 2020s attacks.

> Caveat: this does not mean ts2vault is weak overall. Its **strongest part is VM
> virtualization + CFG flattening** — a 2026 LLM-decompiler benchmark had "virtualization
> + flattening + encode literals" at a 0% execution-success rate (the survey in
> [ts-compat-mechanisms.en.md]). MBA is one sheet of that stack; thickening it is the
> subject here.

---

## 2. The attacker's weaknesses (where the opening is)

Automated simplifiers have clear scaling limits, and **hitting them is the design
principle**:

- **GAMBA degrades exponentially in runtime/output quality as variables and bit
  constants grow** (stated by the MSiMBA paper).
- **Rule rewriting / pattern matching does not scale on complex non-linear
  expressions** (SSLEM).
- **Synthesis (Syntia et al.) infers an expression from I/O samples, but stalls when
  the output is key-dependent via semantic merging.**
- **ML/Transformer approaches (gMBA) still trail strict logical methods on some
  benchmarks.**

→ Three hardening principles: **(i) diversify** (drop the fixed table), **(ii)
deepen** (recursion/nesting), **(iii) go non-linear** (multi-variable, large
constants, exploit wrap-around).

---

## 3. Carrying over Loki (USENIX Sec'21)

Loki's core is not "one clever expression" but:
1. **Enumerative synthesis builds equivalence classes and SMT-verifies a large pool
   of *diverse* MBA** (Loki: 5482 unique of 7000; Tigress: 16). Assign a different
   expression to the same meaning each time.
2. **Fuse several independent core semantics into one handler**, selecting the output
   by key (all unselected semantics still run). Defeats taint analysis / backward
   slicing.
3. **Key encoding with a factorization check (stalls the SMT solver) and a synthesized
   point function.**

ts2vault already has CFG flattening + dispatcher + decoys + VM virtualization, so
(1) and (3) ride as natural extensions of `#substPass`/`#splitConstPass`. (2) (handler
semantic merging) reaches into VM structure, so it is a separate phase (§5).

---

## 4. Hardening plan (without breaking obfuscation, on the existing verification gate)

Keep ts2vault's rules ([ts-compat-mechanisms.en.md] INV): **value-equivalence verified
over all i32**, **ticks deterministic and pure**, **random checks via the differential
fuzzer**. Hardening stays inside this frame.

### 4-1. Diverse MBA pool (fixed table → verified generated pool)
- **At build time, generate many value-equivalent instruction sequences** for each op
  (ADD/SUB/XOR/AND/OR/MUL/…) and **verify each with our own i32 equivalence checker**
  (the differential fuzzer's reference interpreter can be reused), over a full i32
  grid or via SMT, before admitting it to the pool. Assign a different one each build
  via `layout_seed`.
- Tens-to-hundreds of unique expressions instead of 7 fixed patterns defeats
  SSPAM-style pattern matching.
- Extend the existing "grid verification tests" into **automatic verification of the
  whole pool** (new expressions keep value-equivalence guaranteed in CI).

### 4-2. Recursive application (depth 1 → depth k)
- Re-apply substitution to the ops appearing in a substituted sequence (probabilistic,
  up to depth k). One simplification pass no longer solves it. Depth varies by
  `layout_seed`. It trades off size/speed, so control it with **a cap and selective
  application** (only non-hot, high-value regions).

### 4-3. Introduce non-linear, multi-variable MBA
- Beyond the current linear BXOR identity, mix in MBA that uses **non-linear terms
  (AND/OR/multiply) and several temporaries**. i32 wrap-around arithmetic is itself a
  source of non-linearity, hitting GAMBA's exponential-degradation point.
- As a stack VM, temporaries are stack ops (DUP/OVER/SWAP). Include "the expression's
  depth stays within the stack-depth limit" in verification.

**Implemented (M44-C).** The `BAND`/`BOR` pool entries — the ones most easily spotted
1:1 — were **enriched from the identity alone into non-linear MBA** (`src/mba.js` POOL).
Both are verified by `verifyRewrite` over the full i32 sample:

- `a & b = (a + b) − (a | b)` → `["OVER","OVER","SWAP","BOR","SUB","ADD"]`
- `a | b = (a + b) − (a & b)` → `["OVER","OVER","SWAP","BAND","SUB","ADD"]`

They are the same **"one combiner + linear refold"** class as the existing
`a ^ b = (a + b) − 2·(a & b)` (`BXOR`): `OVER OVER` duplicates both operands, one
non-linear term (`&` or `|`) is formed from the top pair, and `a`, `b` are refolded
linearly as the stack unwinds — a non-linear term a linear simplifier can't peel by
pattern always remains.

**VM-imposed expressiveness limit (recorded).** The stack VM's `OVER` only reaches
depth 1, so any identity needing **two combiners** (e.g. `a + b = (a^b) + 2·(a&b)`,
`a + b = (a|b) + (a&b)`, `a ^ b = (a|b) − (a&b)`) can't form both terms from one
operand pair and is **inexpressible**. The VM's `NOT` is **logical** (`x==0 ? 1 : 0`)
and there is **no bitwise-NOT opcode** (`.ts2` lowers `~x` to `-x-1`), so De Morgan
forms (`a & b = ~(~a | ~b)` etc.) are **non-emittable**. Hence `ADD`/`SUB` keep only
their sign-routed linear variants, `MUL` only sign-routing, and non-linear MBA is
limited to `BAND`/`BOR`/`BXOR` (expressible with a single combiner). To catch this
boundary **at test time**, the pool gate (the M44 test) gained an **emittability
assertion**: every op of every POOL entry must exist in the real `OP`, rejecting —
**independently of value equivalence** — any rewrite that passes `verifyRewrite` yet
would make the assembler throw `unknown op` (e.g. a bitwise-NOT term).

- Remaining: a genuinely bit-non-linear `MUL` identity (shift/add expansion) is
  deferred (size blow-up); forms needing deep rotation or two combiners require a
  dedicated VM opcode, incompatible with the "VERSION frozen" stance.

### 4-4. Multi-level, non-linear constant splitting
- Single-level 2-way split → **recursive multi-stage splits** (`k = (k1 op k2)`, then
  `k1 = ...`).
- Mix in multiply/rotate/mask, not just XOR/ADD/SUB, so constant propagation cannot
  trivially fold it back.
- Generalize the existing "no plaintext in the constant pool" guarantee (M27) and the
  **ASCII-leakage countermeasure learned in M43** ([hash-reduction.en.md]): verify the
  split's intermediates don't form a meaningful pattern.

**Implemented (M44-D, multi-level).** M30's single-level 2-way split (`assembler.js`
Pass -2 `#splitConstPass`) was extended into a **recursive multi-stage split**. Each
addend may itself be re-split with probability 1/2 up to `splitDepth` levels (default
`DEFAULT_SPLIT_DEPTH = 2`), forming an arithmetic tree `k = (k1 op k2)`,
`k1 = (k11 op k12)`, … . **Only the tree's leaves land in the pool** — neither the
original `k` nor any intermediate appears there:

- At each node the variant (`BXOR`/`ADD`/`SUB`) and addend `k1` are drawn from
  `splitRng(layoutSeed)` and reconstruct `k` i32-exactly (`k=k1^k2` / `k1+k2` (wrap) /
  `k1-k2` (wrap)).
- **Leak safety generalized to all levels.** M30 only rejected an addend equal to the
  immediate `k`; M44-D keeps an `ancestors` set of every value on the path to the root
  (the original `k` and all intermediates) and requires each addend to differ from all
  of them (and rejects the degenerate `k1==k2`), so no meaningful value shows up
  verbatim as a leaf.
- Stack-neutral (two pushes consumed by one binary op, net +1), so it composes with
  flattening/decoys; it runs before Pass -1 (M28/29/32/34 substitution), so the emitted
  combiners and addends are **further obfuscated** there. `splitDepth: 0` reproduces
  M30's single-level behavior (compat; used to isolate step-budget boundary tests).

**Trade-off (recorded).** One constant → up to 2^(depth+1)−1 instructions. Constants in
a hot loop (loop bounds, `i++`) inflate steps/tick, so depth is capped and the split
probability decays at deeper nodes. The step-budget boundary tests M20 (DRAW_CAP) and
M21 (flatten dispatcher cost) are **pinned to `splitDepth: 0`** to isolate them from this
pass's depth variation (the same way M30 pinned weave off). Mixing MUL/rotate/mask into
the combiner hits the same VM limits as §4-3 (no bitwise-NOT, two-combiner forms
inexpressible), so for now the variants stay `BXOR`/`ADD`/`SUB`.

### 4-5. Stronger opaque predicates (factorization check)
- Upgrade the CFG-flattening opaque predicates (`flatten.js` M26) to **MBA-based +
  factorization encoding**. Mix in predicates that stall the SMT solver (requiring the
  factorization of a synthesized large composite).
- This hardens layer ② (flattening) and complements §4-1–4-4 (layer ⑤).

---

## 5. Out of scope (separate phases / notes)

- **Handler semantic merging** (Loki's core 2) reaches into the VM's dispatcher/handler
  structure, so it gets its own design note. The "don't let an LLM write its own
  emulator" effect (§1 caveat) belongs there too.
- **Formal verification (Alive2-style translation validation)** is a separate note (an
  upgrade of verification; it can share the i32 equivalence checker and SMT base from §4).

  **Implemented (M44-G, bounded translation validation).** A pragmatic first step
  before bringing in an SMT solver: a compiler-test gate (`M44-G`) that checks the
  WHOLE assembler pass pipeline (M30/M44-D constant splitting, M28/M29/M32/M34 MBA
  substitution, M33/M44-F dummy-op weaving, M27 interning/masking) preserves i32
  semantics. Method: assemble an arithmetic kernel (covering ADD/SUB/MUL/BAND/BOR/
  BXOR + a constant, so splitting fires) with ALL passes at their defaults, decode
  the obfuscated module back to a stream with `decodeModule`, run it on `evalStream`
  (which models the VM's wrapping ops + STOREG), and compare to a direct,
  obfuscation-free evaluation (the oracle). Inputs are a dense grid of signed
  edges × representative values (a,b,c) crossed with many layout seeds = thousands
  of (seed, input) pairs. Where the differential fuzzer validates whole PROGRAMS
  against the reference interpreter, this is the complementary, focused check at
  the ASSEMBLER level: a bad MBA identity, a non-net-zero snippet, or a wrong split
  disagrees on some (seed, input). "Bounded" = a finite grid, not a proof over all
  2^96 (a,b,c) — the same pragmatic stance as mba.js' verifyRewrite and the fuzzer.
  A future SMT upgrade (sharing §4's i32 equivalence checker) can build on this.

  **Implemented (M44-H, SMT proof of the MBA pool over all i32).** This lifts the
  weakest word above — "finite" — to a real PROOF for the MBA substitution layer.
  mba.js gains a symbolic evaluator `symEvalOps` (the symbolic mirror of evalOps:
  BitVec add/sub/mul/neg/and/or/xor map 1:1 onto the VM's wrapping i32 ops, since
  two's-complement wrap is the native bitvector semantics and `bvmul` is exactly
  `Math.imul`), plus `proveRewrite` (one rewrite vs its base op) and `provePool`
  (the whole pool). Method, Alive2-style: ask the solver whether any a,b make the
  rewrite DIFFER from the base op; `unsat` (no counterexample) means equivalent
  across all 2^32 (or 2^64 for a binary op) — a genuine proof, not a sample. Z3 is
  injected as the `z3-solver` devDependency (a wasm build of Z3) and used only in
  the test; the shipped mba.js never imports a solver (the functions take a Context
  as an argument and are pure given it). The compiler test `mba.smt.test.js`
  (`M44-H`) asserts that every algebraic rewrite (ADD/SUB/MUL/BAND/BOR/BXOR/NEG) is
  proven and that a DELIBERATELY WRONG rewrite is caught as a counterexample (the
  gate's own soundness). DIV/MOD are OUT OF SCOPE for the proof — the b==0 trap and
  the INT_MIN/-1 wrap are control-flow / special-case facts, not a pure bitvector
  identity — and are reported `skipped`, staying covered by verifyRewrite's sample
  (which does model the trap and the wrap). So the two gates are complementary and
  neither is weaker where it applies: SMT proves the algebraic core for all inputs;
  the sample guards the trapping ops. Cost: the full proof + soundness + guard
  checks run in ~0.3 s (Z3 wasm init included) inside the default `node --test`.
  The VM, the opcodes, and VERSION are unchanged (a verification-only addition).

---

## 6. Implementation order (priority / risk)

1. **Build out the i32 equivalence checker** (factor the differential fuzzer's reference
   evaluator into a standalone function). The verification base for all of §4 — without
   it the pool's correctness can't be guaranteed.
2. **Diverse MBA pool (§4-1)** into `#substPass`: fixed table → a generated pool.
   Auto-verify the whole pool's value-equivalence in CI. End-to-end via the fuzzer.
3. **Recursive application (§4-2)**, capped and selective. Pair it with size/speed
   measurement.
4. **Non-linear, multi-variable MBA (§4-3)** and **multi-level constant splitting
   (§4-4)**, in turn.
5. **Factorization opaque predicates (§4-5)**.
6. Handler merging and formal verification go to separate notes.

Gate each step on "grid/SMT value-equivalence + differential fuzzer + size/speed
measurement" — the same quality bar as M40/M43, guaranteeing that strengthening
obfuscation breaks neither correctness nor determinism.

---

## 7. Honest ceiling

- Even hardened, it is **"raise the cost of automated simplification," not "make it
  impossible."** GAMBA et al. degrade on non-linear/multi-variable/deep expressions, but
  a human analyst plus time eventually solves it (Loki itself concedes a dynamic attacker
  can observe the key directly).
- **Don't over-trust MBA alone.** ts2vault's strength is the *stack* of VM
  virtualization + flattening + MBA + constant masking; this note thickens one sheet
  (layers ⑤/②) to withstand 2020s attacks.
- **Overhead** (Loki reports 301–482× runtime, 18–51× size) makes all-instruction
  application unrealistic. Take the cost/benefit with **selective application**
  (high-value, non-hot regions).

[ts-compat-mechanisms.en.md]: ts-compat-mechanisms.en.md
[hash-reduction.en.md]: hash-reduction.en.md
[security.en.md]: ../security.en.md
