# Design note: should `.ts2` gain floating point (f64)?

日本語: **[f64-floats.md](f64-floats.md)**

> **Decided (§3).** The **S2 (a separate stack)** this note preferred in §3 is **adopted** for the
> `"use vault"` design (protecting existing TS as it is) too. S3 (an f64 as two i32 words on the
> existing stack) was reconsidered, but S2 wins: value handling is clear and it avoids the
> 2-slot-accounting bug source (a higher implementation cost is acceptable). How it was decided is in
> [use-vault.en.md](use-vault.en.md) §3.
>
> **Status: proposal (not implemented).** This is a decision document for a
> GO/NO-GO call, not a finalized spec. If we decide to build it, this note is the
> starting point; if we decide not to, it's the record of *why we stay i32-only*.

See also: [language.en.md](../language.en.md) (current types), [bytecode.en.md](../bytecode.en.md)
(instruction spec), [security.en.md](../security.en.md) (obfuscation = the core),
[architecture.en.md](../architecture.en.md).

---

## 1. Why consider this

The user's ideal is "**the same code as TS should just work**." Today `.ts2` has
one value type, `i32`; math that needs fractions is written as fixed-point
(`mulfp`/`divfp`, [M40]). That works, but it is not "the same code as TS" — you
cannot write `let x: number = 1.5` directly.

If fractions were real floating point (`f64`; TS's `number` is IEEE754 double),
then the bulk of TS code rejected today for "needs fractions" — easing, physics,
interest, statistics, coordinate transforms — would **just work**. This is the
heart of the learning/porting cost.

**The question: is this a "VM redesign," or an "extension" like M40?**
Up front: **it fits as an extension. No heap, no GC.** The rationale and design
follow.

---

## 2. The core constraint: don't break obfuscation

ts2vault exists to raise the cost of analyzing the constants and logic you want
to protect. Every design choice is subordinate to that core. Introducing f64
must preserve these invariants:

1. **The constant pool is masked even in memory** ([M27]). An f64 constant
   (`3.14`) is kept under the same XOR mask as i32 constants and unmasked
   transiently only while the PUSHC-equivalent runs. Plaintext f64 bit patterns
   must never sit in a resident array.
2. **The code region is masked between ticks** ([M12]). f64 opcodes are bytes under
   this mask like any other.
3. **Per-build dispatch permutation** (polymorphism). New opcodes ride the
   `handlers[dispatch[slot]]` permutation too; an f64 instruction must not be
   exposed at a fixed opcode number.

→ **f64 is an *extension of numeric operations*, not the introduction of a new
data structure.** That distinction is decisive. string/object demand
**heap-allocated, variable-sized, reference-identity** data, which forces
un-maskable plaintext to stay resident (= obfuscation collapses). f64 is a
fixed 8-byte **value**, maskable and foldable exactly like i32 — so it coexists
with the core.

---

## 3. The main design decision: how to put f64 on the stack

Today's VM ([vm.rs]):

```rust
stack:   Vec<i32>,   // operand stack
globals: Vec<i32>,   // state slots
consts:  Vec<i32>,   // constant pool (masked)
fn push(&mut self, v: i32) -> Result<(), Trap>
fn pop(&mut self)  -> Result<i32, Trap>
```

All `i32`. Three ways to mix in f64.

### Option S1: tagged union value (`enum Value { I32(i32), F64(f64) }`)
- Change the stack to `Vec<Value>`; each op checks the type at runtime.
- ✕ **A runtime type tag = type information resident in memory.** It makes the
  meaning of numbers easier to read — weakens obfuscation.
- ✕ Every handler grows a type branch. Verification surface spreads to all ops.
- ✕ A stack entry becomes 16 bytes (even i32-only programs get fatter).
- **Rejected.** Resident type tags violate the core.

### Option S2: separate stacks (one i32 stack, one f64 stack)
- Keep `stack: Vec<i32>` and add `fstack: Vec<f64>`. f64 ops touch `fstack`.
- ○ No type tags. i32-only programs leave `fstack` empty (zero added cost).
- ○ The compiler statically knows the type (`.ts2` requires type annotations),
  so which stack an op touches is fixed at compile time. No runtime check at all.
- △ CALL/RET frame bookkeeping doubles across two stacks; locals split into
  i32/f64.
- △ The differential fuzzer ([reference.js]) gains an f64-stack model.
- **Strong candidate.** Leveraging static typing avoids runtime tags entirely.

### Option S3: bit reinterpretation (push f64 as two i32s on the i32 stack)
- Split an f64 into high/low 32 bits on the i32 stack; f64 ops reassemble it.
- ○ Stack stays `Vec<i32>`. Minimal change.
- ✕ Stack-depth accounting becomes type-dependent (f64 takes two slots). A bug
  magnet; the fuzzer's depth math gets complex too.
- ✕ Lower readability, harder to add future instructions.
- **Held in reserve.** The fallback if S2 proves hard.

**Recommendation: Option S2 (separate stacks).** Because `.ts2` is statically
typed with mandatory annotations, the f64/i32 distinction resolves entirely at
compile time, so we can **avoid runtime type tags (S1) completely** — the best
fit with the core (obfuscation). S3's stack-accounting complexity rebounds as
verification cost.

---

## 4. Opcodes to add (proposed)

Add them the same way as M40 (`mulfp`/`divfp`): bump VERSION, grow `NUM_OPS`.
Compatibility with existing bytecode is handled by VERSION (existing bytecode
contains no f64 ops, so no impact).

| Class | Instruction (proposed) | Meaning |
| --- | --- | --- |
| const/move | `FPUSHC` | push an f64 constant to fstack (unmask from the masked pool) |
| load/store | `FLOADG` / `FSTOREG` | f64 global slot ↔ fstack |
| load/store | `FLOADL` / `FSTOREL` | f64 local slot ↔ fstack |
| arithmetic | `FADD` `FSUB` `FMUL` `FDIV` | f64 arithmetic (`FDIV` yields `Infinity`/`NaN` per spec) |
| comparison | `FEQ` `FLT` `FLE` ... | f64 compare → push 0/1 to the i32 stack (crosses the boundary) |
| convert | `I2F` / `F2I` | i32↔f64 (`F2I` matches TS `| 0` / truncation semantics) |
| builtin | `FSQRT` `FFLOOR` `FABS` ... | as needed (targets for `Math.sqrt` etc.) |

**Boundary instructions** (compare, convert) are the only places that span the
two stacks. Design just those with care.

> Semantics for divide-by-zero, NaN, Infinity follow **IEEE754 (= JS/TS)**.
> Unlike `divfp`, they return the TS value rather than trapping — otherwise it is
> not "the same code as TS."

---

## 5. Compiler side ([frontend-ts.js] / [codegen.js])

- Accept type `f64` (or `number`) as an annotation: `let x: f64`,
  `const PI: f64 = 3.14159`, parameter/return types, `f64[N]` arrays.
- Keep **mandatory annotations** (not inference) — the `.ts2` policy. Mixed
  expressions (`i32 + f64`) either promote to f64 as in TS, or require an
  explicit conversion (open question: TS promotes implicitly).
- Constant folding: f64 const-expressions (`3.14 * 2`) fold at compile time into
  the masked pool via `FPUSHC`. Provide an `f64.js` as the counterpart to the
  i32 folder ([i32.js]).
- **Keep** `mulfp`/`divfp`: fixed-point is still the best tool where determinism
  matters (financial math), so f64 adds a choice rather than replacing it.

---

## 6. Verification (the bulk of the implementation cost)

1. **Extend the differential fuzzer** ([reference.js] / [generate.js]).
   Implement the f64 stack and all f64 ops in the reference interpreter, and make
   `generate.js` emit programs with f64 variables, operations, and i32↔f64
   conversions. Put **NaN/Infinity/−0 equality** into the fuzzer's comparator
   (f64 equality may need bit comparison). Exercise the new special values
   exhaustively, the way M42 exercises `bad-global`.
2. **Confirm determinism.** wasm f64 arithmetic is IEEE754 and deterministic, but
   check whether NaN bit patterns and transcendental functions (`sqrt`, …) vary
   in the last ulp across platforms. If they do, implement transcendentals with
   our own polynomials or limit the supported ops. **Measure this with a PoC
   before building.**
3. Rust-side tests, f64 cases in compiler.test.js, and a new recipe (a physics or
   easing demo).

---

## 7. Impact and trade-offs (material for the GO/NO-GO call)

### What we gain
- The bulk of TS code that was "impossible, needs fractions" **just works.**
  Resolves the heart of the learning cost.
- No need to learn fixed-point conventions (`mulfp(a,b,8)`, Q8, …).

### What we lose / what grows
- **The mental model goes from "i32 only" to "i32 + f64."** The simplicity of
  explaining `.ts2` as "everything is an integer" is lost.
- **Verification surface grows.** Two stacks, boundary instructions, an f64-aware
  fuzzer, NaN/Infinity coverage, determinism checks. The center of the work is
  **this verification**, more than the compiler/VM code.
- **Obfuscation is preserved, just barely** (S2 + masked constant pool). But "the
  type of a number" leaks indirectly through which of the two stacks is used —
  more than with i32-only (far weaker than resident type tags, though).

### This is NOT a "redesign" (important)
- No heap, no GC, no references, no resident type tags. It changes none of the
  existing encryption, polymorphism, or tamper-detection machinery. **It is on
  the same line as M40 (add opcodes + bump VERSION).**
- By contrast string/object/class demand a **heap + GC + resident plaintext
  data**, which breaks obfuscation (the core) = a true "redesign" that would make
  ts2vault no longer ts2vault. Those are better handled not by "running the same
  code" but by the teaching diagnostics ([M42]) that guide "how to write it in
  i32."

---

## 8. Recommended path

1. **Measure determinism with a PoC first** (§6-2). Run f64 arithmetic + `sqrt`
   in wasm and confirm it matches the reference (JS) bit-for-bit. Kill this risk
   first, since the whole design rests on it.
2. If OK, implement a **minimal op set with S2 (separate stacks)**
   (FPUSHC/FLOADG/FSTOREG/FADD/FSUB/FMUL/FDIV/FEQ/FLT/I2F/F2I) and make the
   differential fuzzer f64-aware.
3. Nail down the compare/convert boundary and demo it with one recipe (physics or
   easing).
4. Add transcendentals (`sqrt`, …) only within the range where determinism is
   confirmed.

In that order the biggest risk (determinism) is verified first, and the work
proceeds safely in the same "extension + fuzzer verification" pattern as M40/M42.

[M12]: ../security.en.md
[M27]: ../security.en.md
[M40]: ../ROADMAP.en.md
[M42]: ../ROADMAP.en.md
[vm.rs]: ../../crates/ts2vault-vm/src/vm.rs
[reference.js]: ../../packages/compiler/fuzz/reference.js
[generate.js]: ../../packages/compiler/fuzz/generate.js
[frontend-ts.js]: ../../packages/compiler/src/frontend-ts.js
[codegen.js]: ../../packages/compiler/src/codegen.js
[i32.js]: ../../packages/compiler/src/i32.js
