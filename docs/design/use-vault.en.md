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

**To the user it is "one line on an ordinary `.ts` function". On the implementation side it is a new
subsystem.** The one line is the *author's experience*; the plugin, compiler and runtime each need new
parts (made concrete in §4 and §6; larger than the f64 work). State this asymmetry up front — what
"fits as an extension" is f64 (§3), not the `"use vault"` integration itself.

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
accident where you think you protected it but did not. For the same reason, **warn on a misspelling**
(`"use vaul"` etc.): a bare string-expression statement is silently ignored in JS, so a typo would
ship "protected" code that was never compiled.

---

## 3. How to carry `number` = f64 (re-deciding [f64-floats.en.md])

"As it is" needs fractions. TS's `number` is an IEEE754 double. The earlier note
[f64-floats.en.md] compared three options and preferred **S2 (a separate f64 stack alongside the
i32 stack)**. This note **changes that to S3 (carry an f64 as two i32 words on the existing i32
stack)**, because of how it fits `"use vault"`.

| | S2: separate stack | S3: two i32 words (this note's choice) |
| --- | --- | --- |
| Reusing obfuscation machinery | needs **new** masked constants, digest and CALL/RET for f64 | reuses the i32 masking, const splitting, MBA, digest and CALL/RET **unchanged** |
| Stack-depth accounting (operands) | count two stacks separately | one stack; add each new f64 op's net effect (`I2F`=+1, `F2I`=−1, `F1`=0, `F2`=−3, `FCMP`=−4) to `STACK_EFFECT` in [limits.js] |
| Verification surface | implement a second stack in the reference interpreter | add "an f64 is 2 words" to the existing i32 stack model (but see 3-1 below) |
| Weakness | frame management becomes two systems | **the frame/locals slot layout becomes 2-wide** (see 3-1). Static typing does NOT remove this |

`.ts2` (and a `"use vault"` function) is **statically typed with required annotations**, so which
value is an f64 is fixed at compile time. No runtime type tag (S1) is needed. The deciding point is
that **S3 reuses the i32 obfuscation machinery (masked constants, digest, CALL/RET) where S2 would
need new machinery** — the constant mask ([M27]) and the digest both keep working unchanged if an f64
is treated as "two i32 words".

### 3-1. S3's real cost: the frame layout becomes 2-wide (as the earlier memo warned)

The operand-stack depth accounting is covered by adding to `STACK_EFFECT` (table above). But the
weakness the earlier [f64-floats.en.md] §3 flagged for S3 — "type-dependent accounting is a bug
source" — is **not the operand-depth problem but the frame/locals layout problem**, and static typing
does not remove it. Put this in §6 step 2's scope before implementing:

- **Locals and params become two slots.** Today a local is one slot per variable ([frontend-ts.js]
  `scope.count++`) and `LOADL`/`STOREL` move **one i32** with a single u16 index ([vm.rs]
  `h_loadl`/`h_storel`). An f64 local takes two slots and needs two `LOADL`/`STOREL` per access, with
  the compiler guaranteeing they stay adjacent and move as a pair.
- **`CALL`'s `nargs`/`nlocals` are u8.** An f64 param counts as 2 toward `nargs`, an f64 local as 2
  toward `nlocals` ([vm.rs] `h_call` reserves `nlocals` zero words and sets `new_fp = len − nargs`).
  The compiler can emit those, but the effective param/local budget halves and every `LOADL` offset
  must be recomputed in a 2-slots-per-f64 layout.
- **f64 state slots, params and returns are the same** (see 3-2).

So S3 makes "append opcodes" cheap but the frame-layout rework for **functions holding f64 in
locals/params/state** is not cheap. The earlier memo warned this was S3's core weakness.

### 3-2. `number` state slots and the boundary (missing from the first draft)

To use f64 in **state slots, parameters and return values**, the JS↔wasm boundary — not just the
operand stack — becomes 2-wide. Today the boundary is i32: the runtime views slots as an
`Int32Array` and `setSlot` does `v | 0` ([runtime]); the VM's `globals` is a `Vec<i32>`. One `number`
slot needs **two i32 slots + a Float64 reinterpretation** (`DataView`) on both sides. `"use vault"`
passes arguments/returns through state slots (§4), so this is mandatory. The differential fuzzer's
state comparison (i32 `!==`) and nudge generator must also become 2-word- and NaN/−0-aware.

### 3-3. New opcodes (append-only, VERSION 10→11)

As since [M40] (`MULFP`), we **append** and bump VERSION and `NUM_OPS`. Existing modules contain no
f64 opcode, so they are unaffected. The selector `k` (which unary/binary op) is **taken from the
stack, like FUSE**, so the opcode does not reveal which operation it is.

| Opcode (proposed) | Stack effect | Meaning |
| --- | --- | --- |
| `I2F` | `[.. i] -> [.. lo hi]` | i32 → f64 (1 word → 2 words) |
| `F2I` | `[.. lo hi] -> [.. i]` | f64 → i32 (JS `ToInt32` = `x \| 0`; NaN/Inf → 0) |
| `F1` | `[.. lo hi k] -> [.. lo hi]` | unary pool: neg, abs, floor, ceil, trunc, round, sqrt, sign (`k` selects) |
| `F2` | `[.. alo ahi blo bhi k] -> [.. lo hi]` | binary pool: add, sub, mul, div, rem, min, max |
| `FCMP` | `[.. alo ahi blo bhi k] -> [.. i]` | comparison → i32 0/1 (eq, ne, lt, le, gt, ge; a type-boundary op) |

- `0/0` and `1/0` do **not trap**; they return IEEE754 `NaN` / `Infinity` (unlike `DIVFP`), to give
  TS's value.
- Rounding matches JS exactly. Confirmed by a PoC: `Math.round(2.5) === 3`,
  `Math.round(-2.5) === -2` (ties go up, toward 0 on negatives). This **differs** from Rust's
  `f64::round` (ties away from zero), so `F1`'s round implements this rule itself. **There is already
  a precedent**: `MULDIV`'s `round` mode ([opcodes.js] `ROUNDING`, [vm.rs] `h_muldiv`) implements this
  JS rule (`2.5→3`, `-2.5→-2`) in i32 and is tested by `muldiv_rounds_like_javascript`. `F1`'s round
  is the same rule, only on f64.
- `F2I` (f64→i32, JS `ToInt32` = `trunc(x)` mod 2³², NaN/Inf→0) has **no existing path to reuse**:
  i32.js's `| 0` is i32 renormalization, not float→int truncation, so it must be implemented and
  tested on its own.
- `-0` and `NaN` are preserved. Truthiness (`if (x)`) is `x !== 0 && !isNaN(x)`. Equality is **TS's
  `===`**, not `Object.is` (`NaN === NaN` is false, `-0 === 0` is true).

### 3-4. Determinism (the biggest risk the earlier note §6-2 said to measure first)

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

The current plugin has no `transform` hook; `resolveId`/`load` only turn a whole `.ts2?vault` file
into a virtual module ([vite-plugin]). `"use vault"` needs a **new `transform` hook** that rewrites an
ordinary module in place — a new part in itself.

1. In `transform(code, id)`, parse the `.ts`/`.tsx`/`.js` with the TypeScript Compiler API and find
   functions whose body starts with `"use vault"` (`enforce: "pre"` lets it see the raw TS before
   esbuild's TS→JS; JSX, imports and other functions in a `.tsx` are left untouched).
2. Map the target function plus the reachable module-level `const`s and helpers to a **synthesized
   mini-program** the existing front end ([frontend-ts.js]) handles (i32 by the existing path, f64 by
   the new path in §3). If it is out of scope, the build error in §2-1.
3. Compile to bytecode with `compile()` (encryption, polymorphism, flattening, FUSE — all as today).
4. **Replace** the function body with a small piece of code that loads the VM, runs it synchronously
   and returns the result. Arguments are written to state slots, one `tick()` is run, and the
   return slot is read.
5. Emit the rewritten module. The callers are unchanged.

**A synthesized entry is needed (the front end is tick()-only today).** The front end is hard-wired
to "one paramless, void `tick()` + state-slot I/O" ([frontend-ts.js]; `tick()` takes no params,
returns void, and is the only export), and user functions (with params/returns) are **internal CALL
targets the host cannot invoke**. So making `step(y, vy): number` the protected unit needs a new
codegen layer that **generates a `tick()` which reads args from slots, CALLs the function, and writes
the result to a slot** (this is step 4's "args→slot / return→slot"). A host-callable-function VM ABI
is an alternative, but the synthesized `tick()` is smaller.

**Synchronous execution needs a new path.** The VM wasm is about 33 KB, and the limit for synchronous
wasm compilation on the main thread is **8 MiB** in current Chrome (`kWasmWireBytesLimit = 1 << 23`,
confirmed in the Chromium source), so synchronous instantiation is possible. But the current runtime's
`loadVm` is **async** (`WebAssembly.instantiate`/`compile` return Promises, [runtime]); it does not use
the synchronous constructors (`new WebAssembly.Module`/`Instance`). To keep `step()`'s signature
synchronous (the "callers unchanged" promise), a **new synchronous instantiate path + init ordering**
(the VM ready before the first call) is needed. Making `step()` async would change the callers and
break the promise, so we do not. Firefox/Safari have no explicit limit we confirmed (MDN only says
"large buffers may be rejected on the UI thread") — a portability risk that remains.

**Several `"use vault"` in one file.** One VM instance holds one module ([runtime] `loadedModule`), so
either each function gets its own instance (each ~33 KB + its own linear memory) or all functions are
compiled into one module behind a synthesized tick() dispatcher. Decide this in the first version.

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
2. **The f64 core** (§3; appending opcodes is light, the frame rework is the body):
   - Add `I2F`/`F2I`/`F1`/`F2`/`FCMP` append-only to the Rust VM and JS (VERSION 11). Update
     `STACK_EFFECT`, the `canonical` handler table, and `OP`/`NUM_OPS`/`LOGICAL` in lockstep (§3-1).
   - **Make f64 locals/params/state slots 2-wide** (§3-1/§3-2): two slots per variable, paired
     `LOADL`/`STOREL`, `nargs`/`nlocals` counted as 2, the boundary (`Int32Array`↔`DataView`), and the
     fuzzer's state comparison and nudge made 2-word- and NaN/−0-aware. This is f64's real cost.
   - f64 types/expressions/folding in [frontend-ts.js]/[codegen.js], and an f64 model in the
     differential fuzzer. `**` and transcendental functions are a build error. One recipe.
3. **The `"use vault"` transform** (§4; a new subsystem, larger than f64):
   - A new `transform` hook in the plugin (extract the function + referenced decls from the host
     module's AST and splice the replacement body back, without breaking .tsx/JSX/imports).
   - A synthesized-entry codegen layer (args→slot / CALL / return→slot; the front end is tick()-only).
   - A synchronous load path + init ordering in the runtime. A multi-function-per-file design.
   - A differential check with the original JS function as the **oracle** (before = the plain
     function, after = the VM, agreeing over many inputs).
4. **A production build without Rust** and a **one-line install** are separate notes.

This order kills the biggest risk (f64 determinism and frame accounting) in step 2 before step 3
takes on the main prize (the integration subsystem). Steps 2 and 3 are independent; step 3's cost is
not reduced by step 2.

[M27]: ../security.en.md
[M40]: ../ROADMAP.en.md
[M42]: ../ROADMAP.en.md
[opcodes.js]: ../../packages/compiler/src/opcodes.js
[vm.rs]: ../../crates/ts2vault-vm/src/vm.rs
[vite-plugin]: ../../packages/vite-plugin/src/index.js
[f64-floats.en.md]: f64-floats.en.md
[ts-compat-mechanisms.en.md]: ts-compat-mechanisms.en.md
[frontend-ts.js]: ../../packages/compiler/src/frontend-ts.js
[codegen.js]: ../../packages/compiler/src/codegen.js
[limits.js]: ../../packages/compiler/src/limits.js
[runtime]: ../../packages/runtime/src/index.js
