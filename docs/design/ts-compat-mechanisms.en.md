# Design note: mechanisms for running "the same code as TS" while keeping obfuscation

日本語: **[ts-compat-mechanisms.md](ts-compat-mechanisms.md)**

> **Status: evaluation complete (not implemented).** A record of exploring three
> mechanisms — including inventing new ones — for "running the same code as TS
> while the obfuscation core is always preserved." Records the GO/NO-GO and *why*.
>
> **One-line conclusion: the paths that handle variable-length / runtime-determined
> data in the VM (options ① and ③) do not coexist with obfuscation and are
> rejected. The only compatible path is "reduce to a fixed-structure i32 at
> compile time" (option ②), and all three options independently converged on the
> same conclusion: what we protect is not the string but the decision logic → fold
> it to a hashed/folded i32.**

See also: [f64-floats.en.md](f64-floats.en.md) (the extension-vs-redesign
precedent), [security.en.md](../security.en.md) (the 6 obfuscation layers = the
core), [language.en.md](../language.en.md), [architecture.en.md](../architecture.en.md).

---

## 0. Starting point: the requirement, and the line we will not cross

- **The ideal**: "the same code as TS should just work."
- **The absolute condition**: "the obfuscation core must always be preserved."
  This is top priority; the ideal is subordinate to it.
- **Scope**: explore beyond the existing frame (an f64 extension and so on),
  including **inventing new mechanisms**.

Can both be satisfied at once? That is the question of this note.

---

## 1. The obfuscation invariants (the yardstick for judging any new mechanism)

The single root premise under which all 6 obfuscation layers ([security.en.md]
§3: opcode polymorphism, control-flow flattening, interpreter IR obfuscation,
constant masking, MBA/instruction substitution, dummy instructions) hold:

> **The protected target is confined to "a fixed-structure instruction stream +
> fixed-size values."**

From that premise, the invariants (INV) a new mechanism must not break:

- **INV-1 (no resident plaintext)**: protected data must not be readable as
  plaintext in linear memory while the VM is idle.
- **INV-2 (metadata secrecy)**: length, shape, type, pointers — meta-information
  must not be readable either (e.g. a char-code sequence readable as ASCII
  violates this).
- **INV-3 (determinism / purity)**: a tick is deterministic and pure. The premise
  that the differential fuzzer can compare the reference VM and real VM tick by
  tick must not be broken.
- **INV-4 (verifiability)**: the mechanism must be modelable in the differential
  fuzzer and checkable against random programs (the same quality gate as M40/M42).
- **INV-5 (existing machinery intact)**: none of the 6 layers may be disabled or
  bypassed.

Key insight (from option ①'s analysis): **what the constant mask protects is not
"the absence of plaintext bytes" but "the secrecy of the data's meaning."** That
plaintext does not line up in linear memory is a *result*; the substance is
"raising the cost of recovering, from a byte sequence, the meaning *this is the
constant for threshold 0.87 / this is element 3 of the array*." Variable-length
data inevitably leaks that meaning outside the mask, as metadata.

---

## 2. The three options explored, and their evaluation

### Option ① Encrypted heap — **NO-GO (rejected)**

**Gist**: place the whole heap under the same XOR mask as the constant pool —
encrypted at rest, unmasked only for an instant on access; obfuscate pointers too.

**Why rejected (breaks INV-1/2/3/4 structurally)**:
- **The key index becomes runtime-determined**: the existing mask key
  `const_word(seed, idx)` works because `idx` is a compile-time constant. A heap
  element's address is decided by runtime allocation, so key derivation depends on
  runtime data → ① a position key reuses the **XOR keystream** when the same
  region is rewritten (plaintext falls out via crib-dragging), or ② a nonce
  scheme forces a **plaintext-resident nonce**. Neither reproduces M27's property.
- **Un-maskable plaintext metadata**: length, free list, GC marks must be read raw
  by the allocator to branch on; the origin is always plaintext. The *structure*
  alone in a memory dump reveals the outline of the protected data.
- **digest doesn't apply**: digest seals a fixed-length byte sequence; a heap that
  grows and shrinks cannot be its target, opening a hole in tamper detection.
- **The unmask window goes from a point to a plane**: a constant is plaintext for
  one 4-byte instant; string operations plaintext many bytes over many
  instructions. One breakpoint grabs the whole plaintext.

→ f64 fit as an "extension" because it is a fixed 8-byte value. The encrypted heap
breaks the premise — a "redesign" that forfeits ts2vault's reason to exist.
**Strengthening the cipher (XOR → real encryption) does not remove the plaintext
metadata or the unmask window, so it is unsolvable.**

### Option ② Compile-time sealing, extended — **GO (partial adoption, with a ceiling)**

**Gist**: hold no runtime heap; expand TS's high-level syntax into a
fixed-structure i32 **entirely at compile time**. Extend the principle M42's const
arrays proved (`const KEY: i32[]` folds to values).

**What it can accept (breaks none of the 6 layers)**:
- **String constants**: `const MSG = "WIN"` → "length constant + char slot bundle."
  `.length` folds to a constant; `MSG[i]` → the same selection as const arrays;
  `s === "WIN"` → a branch-free comparison chain; compile-time concatenation.
- **Fixed-shape objects**: `{x:1, y:2}` → a bundle of named i32s (`p.x` → `p$x`).
  Nesting can be flattened.
- **Tuples + destructuring**: the index-form of const arrays. Lowest cost/risk.
- **Function monomorphization/inlining**: optional, as an optimization.

**The essential ceiling (no amount of frontend cleverness can exceed it)**:
- Strings from user input (length is runtime-determined)
- `push`/growing arrays, dynamic `Array(n)`
- Dynamic-key objects / Map / Set
- First-class functions / closures (runtime-determined references)
- Recursive data structures, `JSON.parse`, regex, Promise

**Honest achievement estimate**:
- A general TS app running as-is: **effectively 0%** (it will use one of the above).
- Protection logic already confined to i32 numerics (game adjudication, license
  checks, score computation): **60–85%**. String-constant comparison and
  fixed-shape objects bring it much closer to "looks like ordinary TS."

**A mandatory pitfall found by self-critique (ASCII pattern leakage)**:
> Expanding `"WINNER"` to the char sequence `[87,73,78,78,69,82]` lines it up in
> the constant pool as consecutive ASCII — decrypt and the plaintext message is
> readable. Naive string expansion is a *weaker* protection than a number array.

→ Make the countermeasure a first-class part of the spec: (a) char-level constant
splitting **on by default** for strings; (b) compare on position-masked values
(`(s_i XOR m_i) == (87 XOR m_i)`, so `87` never appears in the pool); (c) don't lay
char slots out in declaration order (include them in MBA/dummy targeting);
(d) add "the constant pool decoded as ASCII yields no human words" as a **fuzzer
assertion**.

### Option ③ Indirection table + interning — **conditional rejection**

**Gist**: don't hold variable-length data as plaintext in the VM; the VM handles
only an i32 handle into a table the host (JS) keeps. String ops delegate to the host.

**Why rejected (breaks down outside the INVs)**:
- **Host plaintext exposure (fatal)**: if the protected string's body lives on the
  JS heap, a devtools Heap snapshot or a monkey-patch of `Map.prototype.set`
  **lifts all the plaintext instantly**. No plaintext in the VM does not help when
  whole-system secrecy is already broken. As a *secrecy mechanism* it is worthless.
- **Destroys purity/determinism/the fuzzer (INV-3/4)**: synchronous delegation to
  the host table demands a VM→JS callback, so a tick is no longer a pure mapping.
  The intern table becomes hidden state carried across ticks; the tick is no longer
  a function of the state window alone. The reference oracle would have to
  reproduce the same table, rebuilding the fuzzer foundation from scratch.

**The one narrowly valuable use**:
- Only for variable-length strings whose **content is not secret but whose
  surrounding logic is** (UI labels, echoes of user input), collapsed into an i32
  handle to bring the logic into the VM's obfuscation scope.
- And synchronous delegation must be forbidden — implement it as **a draw command
  + next-tick collection** to keep purity and the fuzzer (at the cost of "cannot
  branch on a handle within the same tick," a large loss of expressiveness).
- Not for arrays/objects (the existing fixed-length i32 arrays / field assignment
  are strictly better).

---

## 3. The conclusion all three options converged on (the key point)

The three were designed and critiqued separately, yet **all converged on one point**:

> **What we want to protect is not "the string itself" but "the decision logic that
> uses the string."** So a secret string (a license key, a quiz answer key, a
> hidden message) should be reduced to the form `hash(input) === constant` and
> protected with **a hashed i32 + the masked constant pool (layer ④)** — the only
> correct answer.

- ①: "A mutable heap is impossible. Fold string-constant decisions to a folded i32.
  What you protect is the decision, not the string body."
- ②: "`s === "WIN"` must not compare chars in plaintext; compare on position-masked
  values so no plaintext appears in the pool."
- ③: "Secret strings don't ride a handle — fold to an i32 hash. Handles are only for
  non-secret strings."

This is not a coincidence; it is the unique solution forced by §1's invariants.
**Convert the "handle strings in the VM" problem into the "reduce the decision to
i32" problem, and it is solved with zero sacrifice to obfuscation.**

> **Caveat (from ③)**: hash matching on the client alone is still "raised analysis
> cost," not a "lock." The hash function is visible on the client, so a
> low-entropy key is recoverable by brute force / dictionary. Real key checking
> belongs on the server. State this boundary in the README decision flow (PR #55).

---

## 4. Recommended path (in priority order)

The path that maximizes the user's "can be written as TS" *within the achievable
range*, sacrificing nothing of obfuscation:

1. **Ship the low-risk part of ② first**: tuples + destructuring (the index-form of
   the const-array machinery). Reuses the existing `constArrayRead`/`arrayDims` —
   low risk, high felt value.
2. **Fixed-shape object expansion**: add a "shape table (field → slot/constant)" to
   the scope and resolve `p.x` → `p$x`. Mechanizes what typeHint currently tells
   people to do by hand ("split the object into i32 slots").
3. **String constants + a hash-reduction utility**: the "length constant + char
   bundle" internal type, with the **ASCII-leakage countermeasures from §2-option②
   made mandatory**. Ship alongside a standard `hash(input) === constant` utility
   (§3) for secret strings.
4. **Honestly re-position the "same code as TS" promise**: not that general TS
   runs, but "a DSL for writing the i32 protection logic you want to guard, in TS
   syntax (with string constants, fixed objects, tuples); input moves in and out
   on the host JS side." State it in the README (consistent with PR #55). A promise
   you can't keep erodes trust.

**Unify the internal types (char bundle, object bundle, tuple) into one
"fixed-shape value" abstraction before starting** — building them separately bloats
the type system. Estimate verification cost at parity with implementation cost
(fuzzer syntax-generator extension + the ASCII-leakage assertion).

---

## 5. Record of the rejected path (why we do not put a heap in the VM)

Stated for the future, when someone re-proposes "surely TS would run if we added a
heap":

- **The moment a variable-length heap or variable-size value type enters the VM,
  the root premise of the 6 obfuscation layers (fixed-structure instruction stream
  + fixed-size values) collapses.** The constant mask ④ breaks (plaintext mutable
  data remains after decryption), and flattening ② / opcode polymorphism ① lose
  their bite.
- **Expressiveness and obfuscation strength trade off on this path**, and ts2vault
  deliberately gives up the former for the latter. Adding a heap makes it a
  general-purpose TS→wasm (like AssemblyScript), and the point of being ts2vault
  vanishes.
- By contrast, **f64 (adding a fixed-size value) coexists as an "extension"**
  ([f64-floats.en.md]). The boundary between "extension (add a fixed-size value)"
  and "redesign (introduce variable-length data)" is exactly here.

[security.en.md]: ../security.en.md
[f64-floats.en.md]: f64-floats.en.md
