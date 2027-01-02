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
i32 stack)**. This note also **adopts S2**. (S3 — carry an f64 as two i32 words on the existing i32
stack — was reconsidered, but the user decided on S2: even at a higher implementation cost, S2 keeps
value handling clear and avoids the 2-slot-accounting bug source.)

| | S2: separate stack (adopted) | S3: two i32 words (rejected) |
| --- | --- | --- |
| Value handling | an f64 is **one entry** on the f64 stack; counting is straightforward | an f64 is **two slots**; locals/params/state slot allocation must be reworked to be 2-wide |
| Obfuscation machinery | **new** masked constants, digest and CALL/RET for f64 (high cost) | reuses the existing i32 machinery unchanged |
| Stack accounting | count the i32 stack and the f64 stack separately | one stack, but an f64 counts as 2 (type-dependent, a bug source) |
| Verification | implement a second stack in the reference interpreter | add "an f64 is 2 words" to the i32 stack model |

`.ts2` (and a `"use vault"` function) is **statically typed with required annotations**, so which
value is an f64 is fixed at compile time (no runtime type tag, S1, is needed). In S2 the f64 opcodes
touch only the f64 stack, and **one f64 value fits in one entry**, so there is no 2-slot frame/slot
allocation to get wrong. The cost instead is building the obfuscation machinery (masking, digest,
CALL/RET) a second time for f64, and the user chose S2 knowing this.

### 3-1. S2's cost: build f64's containers and obfuscation machinery anew

S2 keeps value handling clear at the price of providing **a second set** of the machinery built for
i32, this time for f64. Put this in §6 step 2's scope before implementing:

- **New f64 stack, f64 locals and f64 globals (state slots)** ([vm.rs] has `stack` and `globals` both
  `Vec<i32>` today). The f64 `FLOADL`/`FSTOREL`/`FLOADG`/`FSTOREG` touch the f64 containers one entry
  at a time. Which container an access touches is fixed at compile time by the type ([frontend-ts.js]
  carries the annotations).
- **Masking the f64 constant pool** (the f64 counterpart of [M27]'s i32 constant mask). An f64
  constant such as `3.14` is masked while resident and made transparent only at the moment of use,
  like i32 constants.
- **Extending the digest (tamper detection) to the f64 region** (today it seals the i32 byte range).
- **A two-system CALL/RET.** Manage separate i32-frame and f64-frame bases (fp), passing f64
  arguments/locals/returns through the f64 containers.
- **A second stack in the differential fuzzer** ([fuzz/reference.js]), including NaN/−0/Inf equality.

In short, S2 avoids the "2-slot accounting" trouble at the price of **duplicating obfuscation, tamper
detection and the calling convention for f64**. To make ts2vault's value (obfuscation) apply to f64
values with the same strength, this is not skipped.

### 3-2. `number` state slots and the boundary

To use f64 in **state slots, parameters and return values**, the JS↔wasm boundary must also carry
f64. Today the boundary is i32: the runtime views slots as an `Int32Array` and `setSlot` does `v | 0`
([runtime]); the VM's `globals` is a `Vec<i32>`. In S2 the f64 state slots live in **a separate f64
global region** and the boundary carries them with a `Float64Array` (or `DataView`). i32 slots and
f64 slots are distinguished by a name map on the host side. `"use vault"` passes arguments/returns
through state slots (§4), so this is mandatory. The differential fuzzer's state comparison and nudge
generation also widen to f64 (NaN/−0-aware).

### 3-3. New opcodes (append-only, VERSION 10→11)

As since [M40] (`MULFP`), we **append** and bump VERSION and `NUM_OPS`. Existing modules contain no
f64 opcode, so they are unaffected. The selector `k` (which unary/binary op) is **taken from the
stack, like FUSE** (the i32 stack), so the opcode does not reveal which operation it is.

Below, `i:[..]` is the i32 stack and `f:[..]` is the f64 stack (new in S2). An f64 value is one entry
on the f64 stack. Only the type-boundary opcodes (`I2F`/`F2I`/`FCMP`) cross the two stacks.

| Opcode (proposed) | Stack effect | Meaning |
| --- | --- | --- |
| `I2F` | `i:[.. x] → f:[.. x]` | i32 → f64 (pop one i32, push one f64) |
| `F2I` | `f:[.. x] → i:[.. x]` | f64 → i32 (JS `ToInt32` = `trunc(x)` mod 2³²; NaN/Inf → 0) |
| `F1` | `i:[.. k]→[..]`, `f:[.. x] → f:[.. y]` | unary pool: neg, abs, floor, ceil, trunc, round, sqrt, sign (selected by the i32 `k`) |
| `F2` | `i:[.. k]→[..]`, `f:[.. a b] → f:[.. y]` | binary pool: add, sub, mul, div, rem, min, max |
| `FCMP` | `i:[.. k]→[.. r]`, `f:[.. a b]→[..]` | comparison → 0/1 on the i32 stack (eq, ne, lt, le, gt, ge; a type-boundary op) |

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

By contrast **`Math.pow` / `**`, `sin`/`cos`/`tan`, `exp`/`log` are implementation-defined**. The
ECMAScript spec lets them be "an approximation" and does **not require correct rounding (agreement to
the last bit)**. So the last ulp can differ across V8, SpiderMonkey and JavaScriptCore — even between
two builds of V8 or two OSes (one measurement found 543 `sin` and 627 `cos` disagreements between two
V8 builds). Using plain `Math` directly would break both "the same result in every environment" and
"bit-identical with the differential oracle".

### 3-5. Transcendentals get their own deterministic implementation too (this is ts2vault's selling point)

`sin`/`cos`/`tan`/`exp`/`log`/`pow` are **a build error for now** to hold shipping, and we solve them
head-on with **our own deterministic implementation**. The technique is established: **give the VM an
fdlibm-style port written with only `+ − × ÷ sqrt`**. Those five operations are correctly rounded per
IEEE754 and bit-identical in every environment (wasm gives the same guarantee), so a transcendental
built only from them is **bit-identical across every browser, OS and server** (V8/JavaScriptCore/
SpiderMonkey agreement over hundreds of thousands of points has been reported).

- `sin`/`cos`/`tan`/`exp`/`log`: implement the fdlibm-style polynomial approximations as VM opcodes
  (`+−×÷sqrt` only).
- `x ** n` (integer power): repeated squaring. Already implemented ([codegen.js] `emitPower`).
- `Math.pow(x, y)` (fractional power): reduce to `exp(y * log(x))` (deterministic, via our own
  `exp`/`log` above).

**The implementation cost is high, but that is what becomes this library's selling point.** A generic
obfuscator does not guarantee "the computed result is unchanged". ts2vault brings a **deterministic,
bit-identical-in-every-environment implementation** even for transcendentals, and can verify with the
differential fuzzer and SMT that it "did not break" — spending the cost here is the differentiation.
The easy road of calling plain `Math` via a host import is unverifiable and out of protection scope,
so we do not take it.

**The honest line (important):** the reference is "**the value of ts2vault's own deterministic
implementation**", and we do **not** aim to match plain `Math.sin(x)` to the last bit — chasing it is
impossible in principle because the other implementation is environment-dependent. So after protection
the value is not "*exactly the same as the browser's* `Math.sin`" but "*ts2vault's* deterministic
`sin`". For this reason a transcendental inside a `"use vault"` function may differ in the last bit
between plain-TS execution (no plugin) and protected execution — this one point is the exception to
"never change a result silently", and it is noted at build time.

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
2. **The f64 core** (§3; appending opcodes is light, building f64's containers and obfuscation
   machinery is the body):
   - Add `I2F`/`F2I`/`F1`/`F2`/`FCMP` append-only to the Rust VM and JS (VERSION 11). Update
     `STACK_EFFECT` ([limits.js]), the `canonical` handler table ([vm.rs]), and
     `OP`/`NUM_OPS`/`LOGICAL` in lockstep (§3-1).
   - **Build a new f64 stack/locals/globals** (§3-1/§3-2): a second set of containers alongside the
     i32 ones, masking for the f64 constant pool (the [M27] counterpart), an f64 extension of the
     digest, a two-system CALL/RET, and the boundary's I2F/F2I (`Int32Array`↔`Float64Array`/
     `DataView`). Model **a second stack** in the differential fuzzer ([fuzz/reference.js]) and make
     the state comparison and nudge NaN/−0/Inf-aware. This is f64's real cost.
   - f64 types/expressions/folding in [frontend-ts.js]/[codegen.js], and an f64 model in the
     differential fuzzer. `**` and transcendental functions get **their own deterministic
     implementation** (§3-5; this is the selling point). One recipe.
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
[fuzz/reference.js]: ../../packages/compiler/fuzz/reference.js
[runtime]: ../../packages/runtime/src/index.js
