# Design note: protect existing TypeScript as it is (`"use vault"` and `number`)

日本語: **[use-vault.md](use-vault.md)**

> **Status: proposal (not implemented).** The design for the first priority of
> [what we believe](../concepts.en.md) — "protect the skill and the work of the
> people who make things" — namely **removing the cost of moving off existing TypeScript**. It
> records the GO/NO-GO and where the line between "extension" and "rewrite" is. Not a final spec.

Related: [concepts.en.md](../concepts.en.md) (what we believe),
[f64-floats.en.md](f64-floats.en.md) (the earlier f64 study),
[ts-compat-mechanisms.en.md](ts-compat-mechanisms.en.md) (why variable-length data is a NO-GO),
[security.en.md](../security.en.md) (obfuscation is the core), [language.en.md](../language.en.md)
(today's types).

---

## 1. The problem

Today's adoption has walls a visiting developer hits (first-visit audit, 2026-12-28).

- **A rewrite into a separate language `.ts2`.** Move the function you want to protect into `.ts2`
  and rewrite it with only `i32` and booleans. An ordinary TS function does not compile.
- **No `number` (fractions).** You cannot write `let x = 1.5`, the fractional result of `a / b`, or
  the fractional value of `Math.sqrt`.
- **A production build needs Rust** (when you bake your own key in).

The top priority from what we believe is "reduce the cost of moving off existing TypeScript — let it
be used as it is". This note gives a design that solves two of these at once (the rewrite and
fractions). Removing the Rust requirement is a separate note (planned).

---

## 2. The approach: a `"use vault"` directive

**Protect a function inside an ordinary `.ts` / `.tsx` / `.js` file by adding one line.**

```ts
// game.ts — an ordinary TypeScript file
const GRAVITY = 0.5;

export function step(y: number, vy: number): number {
  "use vault";            // ← just this one line
  return y + vy + GRAVITY;
}
```

The Vite plugin extracts the **body** of a function that carries `"use vault"`, together with the
module-level `const`s and helper functions it uses, compiles it to bytecode, and **replaces the body
with a synchronous call into the VM**.

- The calling code, the types, `tsc` and editor completion **do not change at all** (still
  `step(y, vy)`).
- **It still runs as ordinary TS without the plugin** (`"use vault"`, like `"use strict"`, is a
  harmless string-expression statement). So staged adoption, debugging and an SSR fallback all work.
- You add it only to the part you want to protect. The whole file is not a separate language.

This follows the precedent of directives that **add meaning to existing syntax** — `asm.js`'s
`"use asm"`, React Server Components' `"use server"` / `"use client"`. No new file extension and no
new import syntax are needed (the existing `import logic from "./x.ts2?vault"` stays as a separate
path).

### 2-1. Which functions can be extracted (first version)

To keep the obfuscation invariants ([ts-compat-mechanisms.en.md](ts-compat-mechanisms.en.md) §1),
what we extract must stay within **a fixed instruction sequence + fixed-size values**. In the first
version:

- Parameters, return values and locals are `number` (f64), `i32`, `boolean`, and **fixed-length
  arrays** of those.
- The only outside references allowed are module-level `const`s (numbers, fixed-length arrays) in
  the same module and pure numeric helper functions that are themselves `"use vault"` or pure.
  Closure variables, imported values and `this` are **not** allowed.
- Strings, objects, variable-length arrays, dynamic allocation, `async` and exceptions are **not**
  allowed (the ceiling in §5).

Anything outside these is a **build error that says what to write instead** (the same approach as
[M42]'s porting diagnostics). We do **not** silently let it through as plain TS — that would be an
accident where you think you protected it but did not.

---

## 3. How to carry `number` = f64 (re-deciding [f64-floats.en.md])

"As it is" needs fractions. TS's `number` is an IEEE754 double. The earlier note
[f64-floats.en.md] compared three options and preferred **S2 (a separate f64 stack alongside the
i32 stack)**. This note **changes that to S3 (carry an f64 as two i32 words on the existing i32
stack)**, because of how it fits `"use vault"`.

| | S2: separate stack | S3: two i32 words (this note's choice) |
| --- | --- | --- |
| Reusing obfuscation machinery | needs **new** masked constants, digest and CALL/RET for f64 | reuses the i32 masking, const splitting, MBA, digest and CALL/RET **unchanged** |
| Stack-depth accounting | count two stacks separately | one stack; an f64 just counts as 2 slots (add to `STACK_EFFECT` in [limits.js]) |
| Verification surface | implement a second stack in the reference interpreter | add "an f64 is 2 words" to the existing i32 stack model |
| Weakness | frame management becomes two systems | depth accounting is type-dependent (solved mechanically by static typing) |

`.ts2` (and a `"use vault"` function) is **statically typed with required annotations**, so which
value is an f64 is fixed at compile time. No runtime type tag (S1) is needed, and S3's weakness
("depth is type-dependent") the compiler resolves statically. The deciding point is that **S3
reuses the i32 obfuscation machinery where S2 would need new machinery**. The constant mask ([M27])
and the digest both keep working unchanged if an f64 is treated as "two i32 words".

### 3-1. New opcodes (append-only, VERSION 10→11)

As since [M40] (`MULFP`), we **append** and bump VERSION and `NUM_OPS`. Existing modules contain no
f64 opcode, so they are unaffected. The selector `k` (which unary/binary op) is **taken from the
stack, like FUSE**, so the opcode does not reveal which operation it is.

| Opcode (proposed) | Stack effect | Meaning |
| --- | --- | --- |
| `I2F` | `[.. i] -> [.. lo hi]` | i32 → f64 (1 word → 2 words) |
| `F2I` | `[.. lo hi] -> [.. i]` | f64 → i32 (JS `ToInt32` = `x | 0`; NaN/Inf → 0) |
| `F1` | `[.. lo hi k] -> [.. lo hi]` | unary pool: neg, abs, floor, ceil, trunc, round, sqrt, sign (`k` selects) |
| `F2` | `[.. alo ahi blo bhi k] -> [.. lo hi]` | binary pool: add, sub, mul, div, rem, min, max |
| `FCMP` | `[.. alo ahi blo bhi k] -> [.. i]` | comparison → i32 0/1 (eq, ne, lt, le, gt, ge; a type-boundary op) |

- `0/0` and `1/0` do **not trap**; they return IEEE754 `NaN` / `Infinity` (unlike `DIVFP`), to give
  TS's value.
- Rounding matches JS exactly. Confirmed by a PoC: `Math.round(2.5) === 3`,
  `Math.round(-2.5) === -2` (ties go up, toward 0 on negatives). This **differs** from Rust's
  `f64::round` (ties away from zero), so `F1`'s round implements this rule itself.
- `-0` and `NaN` are preserved. Truthiness (`if (x)`) is `x !== 0 && !isNaN(x)`. Equality is **TS's
  `===`**, not `Object.is` (`NaN === NaN` is false, `-0 === 0` is true).

### 3-2. Determinism (the biggest risk the earlier note §6-2 said to measure first)

wasm's f64 add/sub/mul/div, `sqrt`, and `floor`/`ceil`/`trunc`/`nearest` are **correctly rounded per
IEEE754 and platform-independent** (the wasm spec requires it). A PoC confirmed that the JS-side
results of these are **deterministic within one engine** (bit-identical on recomputation) and that
the bit patterns of `-0`, NaN and `Infinity` are as expected. So add/sub/mul/div, comparison,
conversion, `sqrt`, `floor`/`ceil`/`trunc`/`round`, and `abs`/`sign`/`min`/`max` should be made
**bit-identical between the VM and the differential oracle**.

By contrast **`Math.pow` / `**`, `sin`/`cos`/`tan`, `exp`/`log` are implementation-defined** (the
last ulp can differ between engines). Those violate "never change a result silently", so they are a
**build error for now** (with the fix shown). A future `host import` that "calls the browser's Math
directly" could be added, but that is a computation outside the protection — decided separately.

---

## 4. The Vite transform

1. Parse the `.ts`/`.tsx`/`.js` with the TypeScript Compiler API and find functions whose body
   starts with `"use vault"`.
2. Map the target function plus the reachable module-level `const`s and helpers to the internal
   representation the existing front end ([frontend-ts.js]) handles (i32 by the existing path, f64 by
   the new path in §3). If it is out of scope, the build error in §2-1.
3. Compile to bytecode with `compile()` (encryption, polymorphism, flattening, FUSE — all as today).
4. **Replace** the function body with a small piece of code that loads the VM, runs it synchronously
   and returns the result. Arguments are written to state slots, one `tick()` is run, and the
   return slot is read.
5. Emit the rewritten module. The callers are unchanged.

Is synchronous execution possible? The VM wasm is about 33 KB. The limit for synchronous wasm
compilation on the main thread is **8 MiB** in current Chrome (`kWasmWireBytesLimit = 1 << 23`,
confirmed in the Chromium source), so synchronous instantiation is fine. Firefox/Safari have no
explicit limit we confirmed; MDN only says in general that "large buffers may be rejected on the UI
thread". The first version **compiles the module synchronously once and caches it** (like the
existing `compiledByUrl` / `compiledBySource` in the [runtime]).

---

## 5. The essential ceiling (honestly)

The conclusion of [ts-compat-mechanisms.en.md] is unchanged. **Variable-length, runtime-determined
data (the contents of a string, a growing array, a dynamic-key object, a closure, a first-class
function) cannot live in the VM** (it breaks the core of the obfuscation). `"use vault"` does not
protect "any TS function"; it protects **a function closed over numeric computation**, with no
rewrite. Outside that, a build error says so honestly.

So what this note widens is the **way you write the target** (a separate language → ordinary TS plus
one line; i32 only → fractions too), not the **kind** of target (numeric logic). It maximizes "use
it as it is" within promises we can keep.

---

## 6. How to proceed (split into small PRs)

1. **This note** (design, made reviewable). ← this
2. **The f64 core**: add `I2F`/`F2I`/`F1`/`F2`/`FCMP` append-only to the Rust VM and JS (VERSION
   11), f64 types/expressions/folding in [frontend-ts.js]/[codegen.js], and an f64 model in the
   differential fuzzer (with NaN/Inf/−0 equality). `**` and transcendental functions are a build
   error. One recipe (easing or physics).
3. **The `"use vault"` transform**: extraction + replacement in the Vite plugin. A differential
   check with the original JS function as the **oracle** (before = the plain function, after = the
   VM, agreeing over many inputs).
4. **A production build without Rust** and a **one-line install** are separate notes.

This order kills the biggest risk (f64 determinism and stack accounting) in step 2 before step 3
takes on the main prize, the way it is written.

[M27]: ../security.en.md
[M40]: ../ROADMAP.en.md
[M42]: ../ROADMAP.en.md
[f64-floats.en.md]: f64-floats.en.md
[ts-compat-mechanisms.en.md]: ts-compat-mechanisms.en.md
[frontend-ts.js]: ../../packages/compiler/src/frontend-ts.js
[codegen.js]: ../../packages/compiler/src/codegen.js
[limits.js]: ../../packages/compiler/src/limits.js
[runtime]: ../../packages/runtime/src/index.js
