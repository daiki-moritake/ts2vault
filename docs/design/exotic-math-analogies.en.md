# Design note: applicability of advanced math to obfuscation (GO/NO-GO)

> 日本語: [exotic-math-analogies.md](exotic-math-analogies.md) を参照。

Under the policy "keep the obfuscation core, push reverse-engineering resistance
further," two ideas were proposed: **can the solution methods of advanced math /
unsolved problems be applied to obfuscation?** Verdict up front — neither yields a
**new implementable mechanism**, but both are useful as intuition pumps that name and
sharpen the diversity levers we already have. A re-proposal can be answered from here.

Premises (restated; not re-litigated):
- White-box, client-only i32 VM. The attacker holds the whole bundle and can run, trace,
  and single-step it.
- Nothing beats naive hash comparison (white-box crypto falls to DCA; deterministic
  traces are DCA's food).
- Obfuscation raises **identification/analysis cost** but not the **per-guess unit cost**;
  only a memory-hard KDF raises unit cost; real secrecy is server-side.

---

## 1. Inverse scattering (wave inverse problems)

### The idea

Inverse scattering reconstructs an unknown "potential" from scattered waves (boundary
data): Gelfand–Levitan–Marchenko, the Born/Rytov approximation, Hadamard
**ill-posedness**, Tikhonov regularization. The idea: "**reverse engineering is itself an
inverse problem**, so the defender should make the attacker's inverse problem **ill-posed
(non-unique, ill-conditioned)**" — resonating with iO (indistinguishability obfuscation).

### Evaluation (honest, both directions)

- **For the defender**: the one transportable kernel is **non-uniqueness** — make many
  distinct sources observationally equivalent so the attacker's "potential" (original
  logic) is underdetermined, i.e. maximize the **observational-equivalence class**. That
  is exactly what the verified MBA diversification (Loki-style pool) already does; opaque
  predicates / dummy weaving are a weak analog of "adding dimensions a reconstruction must
  regularize away."
- **Against the defender (the crux)**: the analogy is dangerously flattering because it
  gifts the physicist's handicap to the attacker. A physicist has **noisy, band-limited,
  bounded** boundary data — which is *why* the problem is ill-posed and needs Tikhonov. A
  white-box attacker has the opposite: **unlimited, exact, noise-free, adaptively chosen**
  probes — the regime where inversion *succeeds* (γ→0). Deterministic execution produces
  no noise to exploit. Empirical deobfuscation confirms the attacker wins (Syntia
  synthesized 489/500 MBA expressions via an I/O oracle).
- **Its name in real CS**: the kernel of non-unique inversion over an equivalence class
  *is* **iO** (Barak et al. 2001: general VBB obfuscation is impossible; iO remains open.
  Goldwasser–Rothblum best-possible obfuscation). But current iO is a theoretical/candidate
  construction over circuits, not a transform you bolt onto an i32 stack VM. The
  implementable crypto obfuscation is **point-function/lockset obfuscation** = "secret
  checks via naive hash" = what we already do.

### Verdict: **PARTIAL (leaning NO-GO as a new mechanism)**

One sentence: a useful **intuition pump** that re-describes the "maximize the
observational-equivalence class" that MBA diversity + opaque predicates + flattening
already do; it suggests at most one cheap sharpening (measure and maximize per-compile
equivalence-class diversity — the entropy of rewrite selection — so rebuilds and adjacent
regions do not align), but offers **no new implementable primitive** on a deterministic
client-side i32 VM, and taken literally it flatters the attacker.

---

## 2. A proof of the Riemann Hypothesis (RH)

### The idea

RH: all nontrivial zeros of ζ(s) lie on Re(s)=1/2 (**unproven**; a Millennium Prize
problem). What it actually controls is only the **error term of the Prime Number
Theorem** — the fine regularity of prime distribution.

### Evaluation (three separate things)

- **(a) The truth of RH — no lever.** Granting RH as an axiom advances obfuscation by
  nothing. RH does not assert any function is hard to invert, any two programs hard to
  distinguish, or any identity hard to simplify. Reverse engineering is symbolic
  execution / equivalence checking / SMT; RH touches none of them. It is a **category
  error** (deep math ≠ computational hardness).
- **(b) RH-adjacent number-theoretic hardness — essentially NO, and not RH-based.** Real
  crypto (RSA = factoring, DLOG = discrete log) rests on its own assumptions that **do not
  depend on RH**. **RH is not a cryptographic hardness assumption**; no mainstream system
  reduces to it. GRH gives error bounds in key generation and makes Miller's test
  deterministic — both help the honest party ("primes are easy to find").
- **(c) i32-only cannot host number-theoretic crypto — NO (decisive).** RSA/DLOG need
  moduli far beyond 32 bits (2048+ today; even 512-bit RSA is broken). A 32-bit modulus is
  broken in microseconds (keyspace 2³²). There is no room for a trapdoor on this VM.

### The one surviving kernel: number-theoretic opaque predicates — **PARTIAL**

Not RH, but a quadratic-residue identity (e.g. **7x²−1 ≠ y²**; squares mod 7 are
{0,1,2,4}, so y²≡−1 mod 7 is unsolvable) is cheap to evaluate and inserts bogus branches.
Honest assessment:
- It is a different shape from the **linear** MBA that GAMBA/MBA-Blast crush. The original
  assessment also expected it to stall SMT solvers. For the predicates that were then built
  that proved **wrong**: they depend on a few low bits only, and Z3 proves them constant in a
  fraction of a second
  ([numtheory-opaque-predicates.en.md](numtheory-opaque-predicates.en.md)).
- **The 2³² wrap is a real trap**: "x²" is computed under wrap, so each identity's truth
  must be **re-proved mod 2³²** (7x²−1≡y² still holds — 7 and 2³² are coprime, so it
  reduces mod 7 — but a naively ported identity can become false/solvable). Verify each
  candidate under wrap.
- **Cost/diversity, not a guarantee**. An attacker who **recognizes** the identity defeats
  it (SATURN/goomba target these). Consistent with §2: it raises identification/analysis
  cost, not the unit cost.

### Verdict: **NO-GO (RH theorem, number-theoretic crypto) / PARTIAL (number-theoretic opaque predicates)**

One sentence: RH-the-theorem is NO-GO (a category error) and number-theoretic crypto on
an i32 VM is NO-GO (RSA/DLOG don't rest on RH and can't exist under a 32-bit modulus), but
RH-adjacent **number-theoretic opaque predicates** (7x²−1≠y² etc.) are PARTIAL as
diversity — provided each identity is **verified under the 2³² wrap**
and the predicate family is **diversified** so one recognizer can't strip them all (not a
guarantee).

---

## Summary: what to implement, what not to

| Idea | Verdict | What to build |
| --- | --- | --- |
| Inverse-scattering non-uniqueness | PARTIAL/NO-GO | No new mechanism; only the sharpening of measuring/maximizing equivalence-class diversity |
| Truth of RH | NO-GO | Nothing (category error) |
| Number-theoretic crypto on i32 | NO-GO | Nothing (impossible under a 32-bit modulus) |
| Number-theoretic opaque predicates | PARTIAL | 2³²-verified quadratic-residue predicates as obfuscation diversity (future PR) |

Related: [hash-reduction.en.md](hash-reduction.en.md) (§2 cryptographic ceiling),
[mba-hardening.en.md](mba-hardening.en.md) (MBA diversity = the equivalence-class kernel;
separate branch), [../security.en.md](../security.en.md).
