# ts2vault recipes (non-game, practical examples)

Copy-pasteable, runnable examples that seal **computation logic** inside `.ts2`.
The bundled [demo-react](../demo-react) is a real-time game, but ts2vault is a
**logic-protection toolkit** at heart, so these cover the non-game use cases.

Each recipe ships a Node script (`verify.mjs`) that checks how it behaves: it
builds with the real compiler, loads into the real VM, and `assert`s that the decisions
come out as documented.

日本語: **[README.md](README.md)** / for the big picture see
[../../docs/quickstart.en.md](../../docs/quickstart.en.md).

## Build the VM wasm first

The recipes load a prebuilt VM wasm. Once:

```bash
npm install        # at the repo root
npm run build:vm   # build the VM to wasm32
```

## Run a recipe

```bash
node examples/recipes/license-check/verify.mjs
node examples/recipes/quiz-grading/verify.mjs
node examples/recipes/rate-limit/verify.mjs
node examples/recipes/fixed-point/verify.mjs
node examples/recipes/secret-code/verify.mjs
node examples/recipes/pricing-rules/verify.mjs
node examples/recipes/ab-bucketing/verify.mjs
```

Each one checks itself with `assert` and ends with a line that says `OK` (`PASS` for
fixed-point) on success.

### Equivalence certificate (did obfuscation break the logic?)

quiz-grading also ships an **equivalence certificate**. Where `verify.mjs` shows it's
correct on specific inputs, this script runs the two halves of the measurement trilogy
(comparison with a separately written AST interpreter, and SMT) to check that the
obfuscated module still gives the results of the source, and prints the result and its
**limits**.

```bash
npm run build:vm   # once (builds the VM wasm; Z3 is a devDependency)
node examples/recipes/quiz-grading/certify.mjs
```

## Index

| Recipe | What it hides | State |
| --- | --- | --- |
| [license-check](license-check/) | A license key's checksum, expiry, and per-tier feature flags | stateless |
| [quiz-grading](quiz-grading/) | The answer key and the scoring algorithm (streak + speed bonus) | stateless |
| [rate-limit](rate-limit/) | A token bucket's capacity, refill rate, and abuse thresholds | **stateful** |
| [fixed-point](fixed-point/) | Fixed-point technique for fraction-needing math (compound interest, easing, ratios) | stateless |
| [secret-code](secret-code/) | A passphrase itself (matched via hash reduction, no plaintext shipped) | stateless |
| [pricing-rules](pricing-rules/) | Discount tiers, the coupon table, and the tax rate (integer-cents pricing) | stateless |
| [ab-bucketing](ab-bucketing/) | The hash, the salt, and the rollout percentages (deterministic A/B assignment) | stateless |

---

### 1. license-check — license / entitlement validation

The host passes a license key (four words packed into i32 slots), the current
day, and the requested feature; the VM decides **checksum validity, expiry, and
which tier's features are unlocked**. The checksum algorithm, the thresholds,
and the "secret pepper" never appear in the client as plaintext.

Host side (excerpt):

```js
import { loadVm, VaultModule } from "@ts2vault/runtime";
import logic from "./license.ts2?vault"; // via the Vite plugin

const vm = await loadVm(logic.wasm);
const m = VaultModule.create(vm, logic.module, logic.seed, logic.globalIndex, logic.nonce, logic.srcMap);

m.set("key0", key0); m.set("key1", key1); m.set("key2", key2); m.set("key3", key3);
m.set("today", currentDay);
m.set("wantFeature", FEAT_API);
m.tick();
if (m.get("ok") && m.get("allowed")) unlock();
```

> ⚠️ This is **one layer of defense in depth**. Keep the authoritative check on
> your server; client-side protection only makes key forgery and patching
> expensive.

### 2. quiz-grading — grading with a hidden answer key

The answer key (a `const KEY` lookup table) and the scoring formula (a streak
multiplier and a perfect-run speed bonus) are sealed inside the VM. The client
submits its answers (`answers[0..7]`) and elapsed time, and reads back the score, the
number of correct answers and whether all were correct. The key and the formula are not in
the bundle in plain form.

> ⚠️ Somebody can still work out the answers by trying many and comparing the scores. Use this
> for practice quizzes, and grade an exam on a server.

> The key is a `const KEY: i32[] = [...]` — **written exactly as in
> TypeScript**. A `const` array is immutable compile-time data: a constant index
> folds to its value and a dynamic index lowers to a bounds-checked selection, so
> no plaintext array sits in memory at rest, yet the source reads like ordinary
> TS (M42; earlier this had to be a hand-written `keyAt()` switch). `answers` is
> a mutable fixed-length array the host fills slot by slot (`answers[0]`,
> `answers[1]`, …).

### 3. rate-limit — rate limiting / abuse detection (token bucket)

A token bucket whose capacity, refill rate, and burst thresholds are hidden.
Call it once per action attempt with the current time; the VM refills, decides
whether to allow, and flags suspicious bursts (`abuse`). Because the parameters
aren't in the JS, a user can't read the limit out of the code or patch the threshold
there. How many actions are allowed can still be counted by trying.

> Unlike the other recipes this one is **stateful**: the bucket level and
> timestamps carry across ticks, so **one `VaultModule` instance is one
> session**. The VM fills the bucket on the first call. If the host wrote the
> starting value into `tokens`, that value (the hidden capacity) would be in the bundle.

### 4. fixed-point — fraction-needing math (fixed-point)

`.ts2` has no float. The standard way to do fractions
(compound interest, easing, ratios) is *fixed-point*: store `value * 2^FP` and
treat the low FP bits as the fraction. Multiply and divide use the dedicated VM
ops `mulfp(a, b, s)` / `divfp(a, b, s)`.

```ts2
const FP: i32 = 8;              // Q8. 1.0 == 256
function mul(a: i32, b: i32): i32 { return mulfp(a, b, FP); }  // (a*b) >> FP
function div(a: i32, b: i32): i32 { return divfp(a, b, FP); }  // (a<<FP) / b
```

> Why dedicated ops: a fixed-point multiply `(a*b) >> FP` overflows the 32-bit
> intermediate product `a*b` for realistically large values and corrupts the
> result (e.g. 300.0 × 200.0 in Q8 needs 42 bits). `mulfp`/`divfp` compute the
> intermediate in **64 bits** before narrowing to i32, so the fraction is exact
> within i32's range. `divfp` traps `div-by-zero` on `b==0` (recoverable). See
> `MULFP`/`DIVFP` in [../../docs/bytecode.en.md](../../docs/bytecode.en.md).

### 5. secret-code — matching a hidden passphrase (hash reduction)

Check whether input matches the secret code `"OPEN-SESAME"` **without shipping the
plaintext in the bundle**. `hash("OPEN-SESAME")` folds to an i32 constant at compile
time (the string never reaches the bytecode); at runtime the input buffer is hashed
the same way and compared.

```ts2
if (len === 11 && hash(buf, 11) === hash("OPEN-SESAME")) {
  ok = true;   // reads like ordinary TS
}
```

> The idea is to hold no string in the VM and seal only the **decision logic**.
> `hash()` (FNV-1a + triple32) lowers to existing `MUL`/`XOR`/`SHR` instructions — no
> new VM opcode — so it melts into the obfuscation layers. **But it is obfuscation,
> not encryption**: the hash function is visible on the client, so a low-entropy code
> is brute-forceable. Do real key validation on the server. Full design in
> [../../docs/design/hash-reduction.en.md](../../docs/design/hash-reduction.en.md).

### 6. pricing-rules — discount + tax pricing engine (integer cents)

The host passes a cart (subtotal in cents, item count, a coupon code) and the VM
returns the **discount, tax, and final total**. The discount tiers, the coupon
table, and the tax rate never reach the client as plaintext, so a shopper can't
read off "spend $X for the next tier" or forge a coupon from the bundle.

```ts2
// Money is integer cents, and a percentage is in basis points (1 bp = 0.01%, so
// 15% is 1500 and 8.8% is 880).
function pctOf(cents: i32, bps: i32): i32 {
  return Math.round(cents * bps / 10000);   // reads like ordinary TS
}
```

> **Never hold money in a float** (the subset has none). A percentage in whole basis
> points is exact too. Binary fixed-point, as in [fixed-point](fixed-point/), cannot
> represent 15%: the same calculation in Q16, rounded down, gave a total that was one or two
> cents off for about half of all carts up to $1,000. On its own, `cents * bps` would
> overflow an i32 from about $14,316 at 15%, but a product that is divided inside
> `Math.round()` is computed in 64 bits. The result is **exact to the cent for every amount
> an i32 can hold**. It is rounded to the nearest cent, and half a cent goes up.
>
> Coupon and tier discounts stack and stop at 50% in total. (The shipped rates reach 15% + 12%
> = 27% at most, so the cap is a safety net for when somebody raises them.) `verify.mjs`
> compares the discount, the tax, the total and the tier with a BigInt reference that uses
> another formula: every amount up to $300 with three coupon choices (90,000 carts), plus the
> boundaries and the largest amount. It checks the cap with a copy of the rules that has a
> higher rate.
>
> ⚠️ This is **defense in depth**, not a billing authority. Charge from a price
> your server computes; use this to keep the displayed price honest and the rules
> private.

### 7. ab-bucketing — deterministic A/B (feature-flag) bucketing

The host passes a stable user id and an experiment id; the VM returns a stable
bucket 0..99 and the **variant**. The hash, the salt, and the rollout percentages
cannot be read in the bundle, and the same user always lands in the same bucket (no flicker,
no server round-trip to decide). The bucket and the variant are values that the page reads, so
the user can see them, and a user who changes the page can pick a variant. Decide billing and
access on a server.

```ts2
// The built-in hash() takes a string literal / named array, not a bare runtime
// i32, so we mix the scalar id ourselves (the same MurmurHash-style step as
// license-check). Pure i32, deterministic.
const h: i32 = mix(userId, SALT ^ experiment);
const bucket: i32 = (h & 0x7fffffff) % 100;   // clear the sign bit before the modulus
```

> `%` of a negative i32 can be negative, so normalize to 0..99 by clearing the
> sign bit first. Salting by experiment id buckets the same user independently per
> test. `verify.mjs` checks the VM's bucket against an i32 reference (negatives and
> INT_MIN/MAX included), plus determinism, the exact boundaries, and a roughly-even
> spread (landing near the configured 60%).
>
> ⚠️ This is **defense in depth**, not an entitlement authority. Gate anything
> that actually matters (billing, access) on the server.

## Where these fit

- All of them reduce to integer math (ts2vault's scope — see
  [../../docs/concepts.en.md](../../docs/concepts.en.md)).
- `const` array literals (`const K: i32[] = [...]`) are supported — immutable
  lookup tables. Mutable arrays are still fixed-length declarations only
  (`let a: i32[N]`). No strings or floats. Represent money as i32 minor units, or
  use fixed-point (the [fixed-point](fixed-point/) recipe) when you need fractions.
- Obfuscation **raises the cost of analysis; it does not make it impossible.**
  Threat model: [../../docs/security.en.md](../../docs/security.en.md).
