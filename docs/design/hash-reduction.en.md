# Design note: hash-reduction utility (equality checks without resident plaintext secrets)

日本語: **[hash-reduction.md](hash-reduction.md)**

> **Status: design finalized, ready to implement.** Concretizes the conclusion all
> three options in [ts-compat-mechanisms.en.md](ts-compat-mechanisms.en.md)
> converged on — "protect the decision logic, not the string → reduce to
> `hash(input) === constant`" — backed by a survey of cryptography and
> hash-function research.

See also: [ts-compat-mechanisms.en.md](ts-compat-mechanisms.en.md) (the convergence),
[security.en.md](../security.en.md) (the 6 layers + threat model),
[language.en.md](../language.en.md).

---

## 1. What it solves

Decide whether user input matches a secret string (a license key, a quiz answer
key, a hidden command) **without leaving that secret as plaintext anywhere in the
client bundle or memory.**

**Approach**: don't hold the string in the VM; reduce to `hash(input) ===
constant`.
- The compiler **hashes the secret at compile time** and embeds only the resulting
  i32 constant in the bytecode (the original string never reaches the binary). That
  constant is itself subject to the constant mask (layer ④).
- At runtime, user input (a char-code sequence) runs through the same hash and is
  compared to the constant.

---

## 2. Cryptographic grounding: why "naive hash + obfuscation" is the practical ceiling

We surveyed 2020–2025 research for "is there a stronger cryptographic method than
hash comparison, given that the hash function is visible on the client (weak to
dictionary/brute force)?" The conclusion: **on an i32 VM, client-only, there is
effectively no implementable method that beats naive hash comparison
cryptographically.**

| Method | 2020s state of the art | ts2vault fit |
| --- | --- | --- |
| Point-function obfuscation | Mature in the RO model, but essentially *is* hash comparison | △ doesn't beat naive hash |
| White-box cryptography | **Attackers consistently win.** DCA/DFA; nearly every WhibOx entry broken mid-contest | ✕ huge tables; **deterministic ticks feed DCA** |
| Lockable / compute-and-compare | **Ideal use case** (`f(x)==y ? msg : ⊥`), distributional-VBB under LWE | ✕ heavy and narrow. A near conjunction implementation is ~7 min / 43 ms eval / <6 GB at 32-bit, 6.7 h at 64-bit (Cousins et al., S&P 2018). It hides only a **high-entropy equality value**, not thresholds, scores, arithmetic or logic — and the secret must live on the **server**, or the executor-is-adversary model defeats it |
| Memory-hard KDF (Argon2/scrypt/balloon) | Implementable, industry standard. The only practical way to raise the *unit cost* of dictionary attacks | **◎ the one practical hardening; fits determinism** |
| iO (indistinguishability obfuscation) | Existence established (Jain-Lin-Sahai 2021) but **impractical, theoretical** | ✕ |

**Two sharp implications**:
- **White-box crypto is squarely at odds with ts2vault's determinism requirement.**
  DCA (differential computation analysis) feeds precisely on deterministic, pure
  traces. Since ts2vault ticks are deterministic, adding white-box would *ease* the
  attack. → don't do white-box.
- **Memory-hard KDFs, conversely, fit determinism well** (pure, deterministic,
  suited to the tick requirement) — the only practical way to raise the unit cost
  of dictionary attacks.

→ **Practical ceiling = "(optionally memory-hard pre-iteration →) a good hash for
equality → stack the existing multi-layer obfuscation on top."** This is "raise the
unit cost of dictionary/brute force," not "make it impossible." **A low-entropy
secret is brute-forceable in principle, and real secret protection requires server
verification** — stated honestly in the docs (§6).

---

## 3. Hash choice: FNV-1a + triple32

Requirements: implementable with i32-only ops (a `Math.imul`-equivalent low-32-bit
multiply, logical shifts, XOR), deterministic, good avalanche, and **the VM and
compiler produce bit-for-bit identical values.**

- **Body = FNV-1a (32-bit)**: the one natural structure that consumes a stream of values.
  `h = imul(h ^ unit, 0x01000193)`. The units are the string's UTF-16 code units, not bytes (§4), and
  each is mixed whole. Below 256 this is byte-wise FNV-1a, so the published test values apply.
- **Finalizer = Hash Prospector's triple32 (mandatory)**: FNV-1a alone has
  catastrophic low-bit avalanche (the lowest bit is just an XOR of input low bits),
  so **always** apply a strong bit mixer. triple32 is multiply-3 + shift + XOR only,
  bias ≈ 0.0209 (near the ~0.021 theoretical limit, better than MurmurHash3's
  finalizer).

```
# Body FNV-1a (units are UTF-16 code units; each is a whole i32, never masked)
h = 0x811c9dc5
for u in units:
    h = h ^ u
    h = imul(h, 0x01000193)   # low-32-bit multiply (= Math.imul = VM's wrapping_mul)
# Finalizer triple32
h = h ^ (h >>> 17); h = imul(h, 0xed5ad4bb)
h = h ^ (h >>> 11); h = imul(h, 0xac4c1b51)
h = h ^ (h >>> 15); h = imul(h, 0x31848bab)
h = h ^ (h >>> 14)
```

**Rules for VM↔JS agreement** (break one and the values diverge):
1. **Always `Math.imul`** (plain `*` overflows 53-bit precision). The VM's MUL is
   already `wrapping_mul` (`vm.rs`) = `Math.imul`; the compiler's `i32.js` MUL is
   already `Math.imul`. **→ this agreement is already guaranteed by existing code.**
2. **Logical `>>>` before XOR** (arithmetic `>>` fills the sign on negatives and
   breaks the mixer).
3. Treat constants as the same bit pattern including the sign bit (`0xed5ad4bb` is
   negative as i32, but Math.imul and the VM's i32 multiply both work on bit
   patterns). Don't `>>>0` into a positive decimal mid-stream.

**Golden values (independently verified; use as implementation tests)**:
`FNV-1a("foo")=0xa9f37ed7`, `triple32(0)=0`, `triple32(1)=69681622`,
`triple32(42)=2590465940`, `triple32(0xdeadbeef)=153186910`,
`hash("admin")=0xb0943ae2`.

**Bit width**: for equality/plaintext-hiding with tens-to-thousands of comparison
constants, **32-bit is adequate in practice** (triple32's avalanche makes accidental
collisions unlikely). If collisions become a functional bug or the key set is large,
**extend to i32×3 = 96-bit** (hash 3× with independent seeds; match requires all 3
words). Two-stage: start with a single 32-bit word, extend to 96-bit when needed.

---

## 4. Implementation: no new VM opcode, lower to existing instructions

**Choice: add no new opcode.** Expand `hash()` at compile time into existing
MUL/XOR/SHR instruction sequences. Benefits:
- VERSION unchanged, VM untouched (the "don't touch the VM" line of M42 const arrays).
- **Best fit with obfuscation**: the hash is not exposed as a fixed opcode; it melts
  into existing MUL/XOR/SHR and becomes subject to **opcode polymorphism ①, MBA ⑤,
  dummy instructions ⑥**. A dedicated HASH opcode would read statically as "the hash
  is here," *weakening* obfuscation.

### API (proposed)
`.ts2` rejects multi-char string literals, but special-case the `hash()` argument
position:

- **`hash("admin")`** — a string-literal constant. The compiler takes its UTF-16 code
  units and **fully folds** §3's hash at compile time to `{kind:"num", v: 0xb0943ae2}`.
  The original string never reaches the bytecode. Code units, not UTF-8, because that is
  what `charCodeAt()` gives the host for `hash(buf, len)`: with any other encoding the
  two forms disagree on non-ASCII text.
- **`hash(buf, len)`** — a runtime hash of `buf: i32[N]` (char codes). N is known at
  compile time, so **unroll the loop** into a MUL/XOR/SHR sequence. If `len` bounds
  the valid length, guard each step with `i < len` (or divide evenly by fixed N).
  The main case for matching user input.

### How it reads (ideal: same as TS)
```ts
// The secret answer "WIN" never appears as plaintext (folded into a hash constant)
if (hash(input, inputLen) === hash("WIN")) { ... }
```
The right side folds to a compile-time constant; the left is a runtime hash. Reads
like ordinary TS.

### Verification (differential fuzzer)
- Implement the same FNV-1a+triple32 in the reference interpreter (`reference.js`);
  have `generate.js` emit programs with `hash(buf, N)` and confirm the reference and
  real VM agree (the M40/M42 gate).
- Add golden tests (§3's known values) to `compiler.test.js`.
- **ASCII-leakage check** (the [ts-compat-mechanisms.en.md] §2-option② concern):
  hash reduction destroys the original string, so ASCII-pattern leakage cannot occur
  by construction — this is a benefit of hash reduction.

---

## 5. Implementation order (priority)

1. **Shared hash module** `packages/compiler/src/hash.js`: `hashBytes(i32[])` written
   in the same "exact VM agreement" style as `i32.js` (`Math.imul`, `>>>`). Unit-test
   with the golden values.
2. **Compile-time folding** `hash("literal")`: add the `hash` builtin in the
   frontend, accept a string-literal argument → code units → fold via `hashBytes` →
   a num node.
3. **Runtime expansion** `hash(buf, N)`: unroll a fixed-length buf and lower to a
   MUL/XOR/SHR IR sequence.
4. **Differential fuzzer + recipe**: hash impl in `reference.js`, generation in
   `generate.js`, one matching recipe (equality check against a hidden answer).
5. **(Optional, later) memory-hard iteration**: `hashN(buf, iterations)` that repeats
   the hash to raise unit cost (a full scrypt-class KDF needs a working-area design
   on an i32 VM, so start with iteration only).
6. **96-bit extension** (optional): move to 3 independent seeds if collisions bite.

---

## 6. Honest caveats (must be in the docs)

- This is **obfuscation, not encryption**. Because the hash function is visible on
  the client, `hash(input) === constant` is breakable by dictionary/brute force for
  low-entropy secrets. A 32-bit hash has zero cryptographic strength (you can search
  for preimages/collisions).
- The effect is to **raise the cost** of analysis/brute force. Memory-hard iteration
  raises the unit cost, but an attacker runs the client unbounded in parallel (no
  rate limiting applies).
- **Real secret protection and key validation belong on the server.** Hash reduction
  is an obfuscation technique to keep plaintext strings out of the bundle, not a
  substitute for authentication. State this boundary in the README decision flow
  (PR #55).

---

## 7. Per-build keyed finalizer (M43-B)

### Motivation: incorporate only the part that is effective

triple32's constants (0xed5ad4bb, …) are Hash Prospector's public values and were
**identical in every build**. That lets an attacker reuse analysis in two ways:

1. **Identification reuse** — pattern-matching the public constants instantly reveals
   "this is triple32 here."
2. **Precomputation reuse** — a `hash→preimage` table built from one bundle applies
   unchanged to every other bundle (same constants).

The keyed finalizer swaps the final stage for a **different bijection per build**,
cutting both kinds of reuse.

### Honest ceiling (stated up front)

**The per-guess brute-force unit cost does not rise by a single bit.** An attacker who
extracts one build's keyed constants can still cheaply compute `hash_k(guess)` for that
build (§2/§6 conclusions stand). The only thing it breaks is **cross-build analysis
reuse**. This is a **diversity** measure that raises identification/precomputation cost,
not a cryptographic guarantee. On a client-only i32 VM there is no way to raise the unit
cost (§2).

### Method: wrap the core in a bijective shell without touching it

The Hash-Prospector-tuned triple32 core is **left completely unchanged**; keyed
whitening and an odd multiply are added around it:

```
keyed(x; K0, M, K1) = ( triple32(x ^ K0) * M ) ^ K1,   M forced ODD
```

- `x ^ K0` (input whitening) and `^ K1` (output whitening): XOR by a constant is a
  bijection.
- `* M` (M odd): an odd multiply is invertible mod 2³² → a bijection.
- **All three steps are bijections**, so `keyed` as a whole is a bijection — it adds no
  collisions (essential for a sound equality check).
- Because the core is untouched, **avalanche is preserved** (per-bit bias stays on par
  with the bare triple32 across keys — measured ~0.028 vs the bare ~0.0209).

`(K0, M, K1)` are derived from the 32-bit build seed `hashSeed` via a splitmix32-style
expansion (`finalizerKey`); `M |= 1` forces odd.

### Key consistency and determinism

- **The key is shared across both paths**: the compile-time fold of `hash("literal")`
  (`hashString`) and the runtime unroll of `hash(buf, N)` (`hashCall` lowers the keyed
  constants to PUSHC+MUL) use the **same key of the same build**, so within a build
  `hash(input) === hash("literal")` still matches. The fuzzer's `reference.js` uses the
  same key too.
- **`hashSeed` is random per build by default**, like the other seeds
  (seed/layoutSeed/flattenSeed). Reproducible builds pass an explicit `hashSeed`.
  **`hashSeed: 0` disables keying** and returns the bare triple32 (the dev/default path
  and every golden are unchanged — the additive `nonce===0` convention of
  `keySchedule3`).
- **No new opcode**: the shell is XOR/MUL/XOR, all existing instructions. VERSION is
  unchanged.

### Verification

- `finalizerKey` forces `M` odd (bijectivity); the identity key equals the bare
  finalizer; dense-sample bijection (no collisions); distinct keys give distinct
  constants for the same secret; keyed fold == keyed byte-hash.
- e2e (real VM): a keyed build still matches in-build, the embedded constant differs per
  build, and the plaintext never appears in the bundle under any key.
- Differential fuzzer: a per-seed `hashSeed` exercises the keyed path, compared VM↔ref.

[security.en.md]: ../security.en.md
