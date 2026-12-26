# Design note: number-theoretic opaque predicates (M44-B)

> 日本語: [numtheory-opaque-predicates.md](numtheory-opaque-predicates.md) を参照。

A record of implementing the one PARTIAL lever that
[exotic-math-analogies.en.md](exotic-math-analogies.en.md) concluded was actually
implementable — **number-theoretic opaque predicates**. The Riemann Hypothesis itself was
NO-GO (a category error), but its neighborhood — **quadratic-residue identities** — gives
cheap predicates of a different shape from the algebraic ones. This note makes that concrete.

> **Correction.** This note used to say that the predicates stall SMT solvers. They do not.
> Each one looks only at the low 2 to 4 bits of `s*s`, and Z3 proves every one of them
> constant in a fraction of a second (`packages/compiler/test/mba.smt.test.js`). What they add
> is variety against pattern matching.

## What was added

M26's opaque predicates (flatten.js `emitOpaqueConsume`) take a real dispatcher arm and,
using an identity true for every i32, always take the real branch while making a bogus
decoy edge statically reachable. It had 3 **algebraic** variants (`(s|1)≠0`, `(s^s)==0`,
`(s−s²)&1==0`).

M44-B adds 4 **number-theoretic** variants (7 total, chosen at random by seed):

| # | Predicate (branch value) | Why it is an identity |
| --- | --- | --- |
| 3 | `(s*s & 3) − 2` (JNZ real) | a square mod 4 is in {0,1}, never 2 |
| 4 | `(s*s & 7) − 5` (JNZ real) | a square mod 8 is in {0,1,4}, never 5 |
| 5 | `∏ (r − b), r=s*s&7, b∈{2,3,5,6,7}` (JNZ real) | r ∈ {0,1,4}, so every factor is nonzero ⇒ product nonzero |
| 6 | `(7*s*s + 3) & 3` (JNZ real) | 7·(square) mod 4 ∈ {0,3}, so +3 gives {3,2}, never 0 |

M44-E adds 4 more variants (**11 total**, chosen at random by seed). The aim is to diversify
the **op fingerprint, not the kind of identity**: the earlier set is mostly subtract-compare
(`− c`), so these mix in complement (`~s`) forms, a BXOR equality test, and a different
affine coefficient — raising the matching cost for a single recognizer:

| # | Predicate (branch value) | Why it is an identity |
| --- | --- | --- |
| 7 | `(s \| ~s) + 1` (JZ real) | `s \| ~s == −1` for every i32, so +1 is 0. No bitwise-NOT opcode, so `~s` lowers to `-s-1` (a new NEG-based shape) |
| 8 | `s & ~s` (JZ real) | `s & ~s == 0` for every i32. BAND with the complement (a different family from subtract-compare) |
| 9 | `(s*s & 15) ^ 8` (JNZ real) | a square mod 16 is in {0,1,4,9}, never 8. BXOR equality test (mod 16, a new shape) |
| 10 | `(3*s*s + 2) & 3` (JNZ real) | 3·(square) mod 4 ∈ {0,3}, so +2 gives {2,1}, never 0 (a different coefficient/constant from variant 6) |

## Why it is safe under the i32 wrap (the crux)

The VM's MUL is `wrapping_mul` (= `Math.imul`). The number-theoretic variants look only at
the **low bits of s*s** (`& 3` / `& 7`). A square mod 2ᵏ depends only on s mod 2ᵏ, and
2ᵏ | 2³², so **the wrap does not change the low bits** — an identity proven over the
integers holds bit-for-bit on the VM. This answers the mandatory requirement the RH
research flagged: "verify each identity under the 2³² wrap." A compiler test
**exhaustively** checks all 11 predicates over the residues and a dense i32 sample (the
guarantee that a real arm is never dropped). M44-E's mod-16 variant (#9) is also rigorous:
a sweep of 8192 consecutive integers covers every residue mod 16 in both signs. The
complement forms (#7/#8) are all-bits identities, checked over the dense sample + signed edges.

## Why diversify

Also an RH-research requirement: "diversify the predicate family so one recognizer can't
strip them all." The 11 variants differ structurally (subtract-compare, product-of-distances,
affine-with-coefficient, complement BOR/BAND, BXOR equality test), so a single recognizer
cannot peel them all. (Note: at i32's 32-bit width a **factorization-hardness predicate — the
original §4-5 idea — is NO-GO** since a 32-bit composite factors instantly; the only safe
material is low-bit quadratic residues and all-i32 algebraic identities, and M44-E maximizes
op-fingerprint diversity within that.)

## Stack discipline / invariants

- Each variant consumes **exactly one** `s` (the matched state id) — a drop-in replacement
  for the `DROP` (stack clean above fp). Variant 5 folds intermediates with OVER/SWAP/DROP
  (verified).
- The bogus decoy edge keeps the M26 shape `(JNZ|JZ) L; PUSHI decoyId; JMP DISPATCH; {L}`,
  so M26's structural test (the decoy id is a reachable arm id) still passes.
- **The real branch is always taken at runtime** ⇒ output values unchanged. No new opcode
  (only existing MUL/BAND/ADD/SUB/OVER/SWAP). VERSION unchanged.

## Honest ceiling

An attacker who **recognizes** an identity defeats it (SATURN/goomba target these), and so
does one who hands the predicate to an SMT solver. This is **diversity against pattern
matching**, not a cryptographic guarantee
(same boundary as [exotic-math-analogies.en.md](exotic-math-analogies.en.md) and
[hash-reduction.en.md](hash-reduction.en.md) §2). It thickens layer ⑤ (instruction
substitution) and ② (CFG flattening) of the 6-layer obfuscation.

## Verification

- Unit: all 11 predicates are constant over all i32 (residue coverage + dense sample) — the
  real edge always fires. Z3 also proves the number-theoretic ones for every i32.
- Structural: M26's test (guard-pushed decoy ids are reachable arm ids) is preserved.
- Differential fuzzer: flattened code is compared on the real VM over many programs (a
  wrong predicate would drop a real arm ⇒ a VM↔ref mismatch would catch it).

Related: [exotic-math-analogies.en.md](exotic-math-analogies.en.md) (the GO call for this
predicate and the NO-GO for RH / inverse scattering),
[mba-hardening.en.md](mba-hardening.en.md) (separate branch),
[../security.en.md](../security.en.md).
