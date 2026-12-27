# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/).

日本語: **[CHANGELOG.md](CHANGELOG.md)**

> **Two versions, kept distinct.**
> - **npm package version (SemVer)** — the published version of
>   `@ts2vault/compiler`, `@ts2vault/runtime`, and `@ts2vault/vite`. The headings
>   in this changelog (`0.1.0`, …) are this one. Currently **0.x** (the API is
>   pre-stable; a minor bump may carry breaking changes).
> - **Bytecode VERSION** — the wire-format version of a shipped module. The VM
>   and compiler ship and update together, so this is never a compatibility
>   problem, but when the format changes this number bumps and an old module is
>   rejected by a new VM with `bad-version` (a module is a per-build artifact, so
>   there is no operational impact). Currently **10**.
>
> The packages are not on npm yet (`private: true`). Install them from the
> tarballs of a [Release](https://github.com/daiki-moritake/ts2vault/releases), from tarballs
> that you pack from the repository, or use the repository's npm workspace (see
> [docs/quickstart.en.md](docs/quickstart.en.md)).

## [Unreleased]

Nothing yet.

## [0.2.0] - 2026-12-28

More of TypeScript works as you would write it: `Math.*` and `boolean` are new, and `&&` and `||` have the
value they have in TypeScript.

Bytecode VERSION: **10** (M84's `MULDIV`).

**Updating from 0.1.0**

1. Update the three packages to 0.2.0 together.
2. Build your `.ts2` files again. The new VM rejects a module that was built with 0.1.0 with `bad-version`.
   Make files from `ts2vault compile` again too, together with the VM wasm.
3. **If you build the VM with a key of your own (`TS2VAULT_KEY_B`), build it again too.** Switch your
   ts2vault source to v0.2.0 (`git fetch --tags && git checkout v0.2.0`),
   [build it](docs/quickstart.en.md#5-build-for-production) with the same key, and replace the
   `ts2vault_vm.wasm` in your app. With the old VM, `vite build` stops with `key mismatch or stale VM`.
4. **Go through your uses of `&&` and `||`.** Their values changed, and the build does not point out every
   place. "Changed" below says where to look and what to write.

### Added

- **More of TypeScript's own notation** (M84).
  - [`Math.*`](docs/language.en.md#math): `Math.max` and `Math.min` with any number of arguments,
    `Math.abs`, `Math.sign`, `Math.imul`, `Math.pow`, and `Math.floor`, `Math.ceil`, `Math.round` and
    `Math.trunc` to round a division. In a form such as `Math.round(cents * bps / 10000)` the product is
    computed in 64 bits, so the result is right whenever it fits in an i32 itself.
  - Powers of runtime values, `x ** 2` and `x **= 2` (the exponent is a constant of 0 or more).
  - The `.length` of an array and of a `const` array.
  - Rounding after the fraction is already gone, such as `Math.round(x)` without a division inside or
    `Math.floor(a / b / c)` with one too many, is a compile error that shows what to write instead. The
    error for an expression such as `x * 0.5` shows it in integers too: `* 5 / 10`.
- **`boolean` with `true` and `false`** (M85), for state, arrays, `const`, locals, parameters and return
  values ([Booleans](docs/language.en.md#booleans)). Putting a number in one is an error, as in TypeScript,
  that says what to write instead (`hp != 0`). The host's `set()` and `initial` take `true` and `false`
  too.
- **Logical assignment, `&&=` and `||=`** (M85).
- `?:` in constant expressions (M85), so that a flag can choose a constant:
  `const LIVES: i32 = HARD ? 1 : 3;`.
- **Presets for the strength of the protection, `profile`** (M83). `compile()` and the Vite plugin take
  `none`, `light`, `balanced` (the default, as strong as before) or `max`. The plugin's `overrides` change
  it per file. The plugin also takes `weave`, `fuse` and `splitDepth` one by one now (0.1.0 ignored them).

### Changed

- **`&&` and `||` have the value they have in TypeScript** (M85). It used to be 0 or 1 always, and is now
  that of the operand that decided: `x = limit || 10` is 5 if `limit` is 5, where it used to be 1. Between
  comparisons or `!` it is 0 or 1 as before, and as the condition itself of an `if` or a `?:` nothing changes.
  - **Where you need the 0 or 1 that you had, make the number a comparison**: `(flags & 4) != 0` for
    `flags & 4`, and `a > b && n != 0` for `a > b && n`.
  - **The build does not point out every place.** It is silent where two numbers are joined, and where the
    value goes into a calculation or a comparison, as in `100 * (a > b && n)`, `x += a > b && n` and
    `(a > b && n) === 1`. Look for `&&` and `||` anywhere but as a condition itself: in an assignment, the
    initializer of a `const` or an enum member, a `return`, an argument, an index, a calculation, a `switch`,
    or a comparison such as `=== 1`.
- **A value that can be a boolean or a number**, such as `a > b && n`, is a compile error in an `i32`
  variable, parameter, return value or index (M85). So is `as i32` on it, and comparing it by `===`, `!==`
  or `switch` where that could compare `false` with 0 or `true` with 1. TypeScript tells these apart and
  would give another result ([Booleans](docs/language.en.md#booleans)). For the 0 or 1 of 0.1.0, write
  `a > b && n != 0` as above. The `+(a > b && n)` that the error suggests has the value of `n`, as in
  TypeScript, which is not what 0.1.0 gave. In a comparison with 0, `==` instead of `===` gives the same
  result as before.
- A local or a `const` without a type is a `boolean` if its initializer is one, such as a comparison or
  `!` (M85). After `let hit = a > b;`, `hit = 5;` is an error, as in TypeScript. Give a variable that
  holds numbers the type `: i32`.
- A sign in front of a character literal, `+'A'`, `-'A'` or `~'A'`, is a compile error (M85). TypeScript
  does not use the code of the character there: `+'A'` is NaN.
- The editor marks a function that returns a value but can end without a `return`. It still compiles, and
  returns 0 as before.

### Fixed

- In `enum E { F = 1, B = F.X }`, TypeScript reads `F` as the member `E.F` and not as another `enum F`, so
  `F.X` is a compile error now. The compiler used to read the other enum.

### Security

- The seeds of a build come from the random numbers of Web Crypto. Seeds that you set yourself are used as
  before. (The module's bytes still differ from 0.1.0 for the same seeds, because the bytecode version
  changed.)
- One value of `layoutSeed` out of 2^32 left the opcodes almost in their original order. It no longer
  does.
- A module over 16 MiB is rejected with `truncated` before any memory is reserved for it, so that data
  of absurd size cannot crash the VM.

## [0.1.0] - 2026-12-27

First public release. A toolchain (compiler, runtime, Vite plugin, and CLI) that
compiles `.ts2` (a strict TypeScript subset) to custom bytecode and runs it on a
Rust→wasm32 custom VM. It protects client-side logic with obfuscation
(encryption, polymorphism, control-flow flattening, tamper detection, key
rotation), and the repository includes tools that measure and check that
protection. This consolidates milestones M1–M82; the full implementation history
is in [docs/ROADMAP.en.md](docs/ROADMAP.en.md).

Bytecode VERSION: **9** (7 with M40's `MULFP`/`DIVFP`, 8 with M45's `FUSE`, 9 with
M47's `ISQRT`).

### Added — language (`.ts2`, i32 only)

- Stack VM, encrypted bytecode, and a TypeScript Compiler API frontend (a real
  `.ts2` AST). (M1–M2)
- Control flow: `if`/`else`, ternary `?:`, `for`/`while`/`do-while`, `for-of`,
  `switch`, labeled `break`/`continue`. (M3, M11, M13–M16, M18)
- Operators: arithmetic, comparison, logical `&&`/`||`/`!` (true short-circuit),
  bitwise `& | ^ << >> >>>`, `++`/`--`, `~`, unary. (M10, M13, M16)
- Types/literals: `i32` only, `enum`, char literals `'A'`, decimal/hex/binary/octal
  literals, `_` separators, erased type assertions (`as i32` / `!` / `satisfies`).
  (M13–M15)
- `const` / state slots (`let x: i32;`) / fixed-size arrays (`let a: i32[N];`, 2-D),
  with per-dimension runtime bounds checks. (M4, M14, M16)
- User-defined functions (real `CALL`/`RET` call frames, recursion), local
  variables with block scope / TDZ. (M6, M18)
- Built-ins: `min`/`max`/`min3`/`max3`, `abs`/`sign`/`clamp`, constant-expression
  exponentiation `**`. (M14–M15)
- **Fixed-point built-ins `mulfp`/`divfp`** (dedicated VM ops `MULFP`/`DIVFP`,
  64-bit intermediate), so fraction-needing math (compound interest, easing,
  ratios) is exact in an i32-only world. → bytecode **VERSION 7**. (M40)
- Draw intrinsics `clear`/`rect`/`number` (`EMIT` + a draw buffer). (M3)
- **`const` array literals** `const K: i32[] = [...]` (length inferred;
  `const K: i32[N] = [...]` also works) = compile-time lookup tables. A constant
  index folds; a dynamic index lowers to a bounds-checked selection (no runtime
  slot, no new VM op). A TS `const [...]` table ports as-is, and
  `for (const v of TABLE)` walks it. A read with a dynamic index costs a few hundred
  instructions, however long the table is. (M42, M73, M78)
- **`hash()` built-in** (FNV-1a + triple32). Reduce a secret string to an i32 and
  test `hash(input) === hash("literal")`, so no plaintext stays in the bundle or
  VM memory. `hash("literal")` folds at compile time; `hash(buf, N)` lowers to
  existing MUL/XOR/SHR. It hashes UTF-16 code units (the values `charCodeAt()`
  gives), so non-ASCII text matches too. (M43, M73)
- **i32 / fixed-point helpers `avg` / `tofp` / `fromfp` / `lerp`** (M46).
  `avg(a,b)` = overflow-safe floor mean; `tofp`/`fromfp` = integer⇔Q(shift)
  fixed-point conversion (`shift` a constant 0..31; `fromfp` rounds to nearest);
  `lerp(a,b,t,shift)` = fixed-point linear interpolation (reuses `mulfp`'s 64-bit
  intermediate). All lower to existing IR (no new VM op) and const-fold.
  These names are reserved built-ins, so a user function cannot reuse them.
- **Integer square root `isqrt(x)`** (M47). `floor(sqrt(x))`, with `x < 0`
  giving `0` (a branch-free sign mask; never traps over the whole domain).
  Unlike the M46 helpers the bit-by-bit method has no finite expression-tree
  form (it blows up exponentially), so it lowers to a **dedicated VM opcode
  `ISQRT`** (append-only, slot 43). Const-folds; its argument is evaluated once,
  so a function call is allowed. **Bytecode VERSION 8→9.** `isqrt` is also
  a reserved built-in.
- A function call written inside a built-in's argument runs exactly once, in source
  order. (M73)
- Unsupported syntax (`async`, generics, `?.` and so on) and programs over a VM limit
  (64 KB of code, 992 stack slots and others) are compile errors with a position. They
  are not ignored or left to fail at run time. The limits are listed in
  [docs/language.en.md](docs/language.en.md). (M73)
- `x >>> 0`, which makes a number unsigned in TypeScript, would do nothing in `.ts2`. It
  is a compile error that shows what to write instead, and the language guide has sections
  on unsigned and random numbers. (M78)

### Added — obfuscation & protection

- Per-build opcode polymorphism (runtime-permuted `call_indirect` dispatch). (M2–M3)
- Control-flow flattening (dispatcher loop) + opaque predicates that keep decoy
  transitions "live". (M3, M26)
- Split-key decryption `K = key_schedule(seedA, seedB)` (`seedB` baked into the
  wasm) + per-session key rotation (nonce). (M7, M12)
- Masked code in memory, runtime re-verification (every 240 ticks), tamper-detection
  digest. Decrypted code is in memory only while a module loads and while a tick runs.
  (M4, M12, M73)
- Data obfuscation: numeric-literal constant-pool interning with a per-index XOR
  keystream, and constant arithmetic splitting. (M27, M30)
- Instruction substitution / MBA: add/sub, XOR, multiply, and divide/modulo
  rewritten to identities (so the opcode no longer reveals the operation) +
  stack shuffles `OVER`/`SWAP`. (M28–M29, M32, M34)
- Dummy-op weaving (net-zero snippets threaded through instruction boundaries). (M33)
- **Per-build keyed hash finalizer (M43-B).** Wrap the triple32 core, untouched,
  in a bijective shell `(triple32(x^K0)*M)^K1` (M odd) so the same secret hashes
  to a different i32 per build, breaking cross-build analysis reuse (constant
  identification, precomputed tables). `compile()` gains a `hashSeed` option
  (random per build by default; `hashSeed: 0` disables it = the bare triple32).
  It does **not** raise the brute-force unit cost (the ceiling on a client-only
  i32 VM; see `docs/security.md`).
- **Loki-style MBA hardening (M44).** Replace the fixed 7-identity, depth-1
  instruction substitution with a verified diverse pool (`src/mba.js`) applied
  recursively (depth 3), which gives the rewrites many more shapes.
- **Number-theoretic opaque predicates (M44-B).** Add quadratic-residue
  identities (squares mod 2ᵏ) to the CFG-flattening opaque predicates
  (3 algebraic + 4 number-theoretic = 7, chosen by seed). Verified exhaustively
  under the 2³² wrap. This is diversity against pattern matching; it does not stop an SMT
  solver.
- **Full-2³² SMT proof of the MBA pool (M44-H).** Prove each `mba.js` rewrite
  equivalent to its base op **over all 32-bit inputs** with Z3 (BitVec), an
  upgrade from sampled verification. DIV/MOD stay sample-covered (trap/wrap), a
  complementary gate; Z3 is a test-only devDependency.
- **Handler semantic merging `FUSE` (M45, Loki core 2).** Rewrite pure-arithmetic
  binary ops (ADD/SUB/MUL/BAND/BOR/BXOR/SHL/SHR) into an **opaque-keyed
  superoperator** `FUSE`, breaking the static "one opcode = one meaning" read
  (every FUSE is the same opcode; the meaning is picked by the key's arithmetic
  value). The key is a quadratic residue mod 8 (`k & 7 == idx`). The VM computes
  all 8 meanings every time. FUSE is proven equivalent over all inputs by the M44-H
  Z3 harness (M45-D). **Bytecode VERSION 7→8** (an append-only new opcode). (M45-A–E)
- **How dense the obfuscation is.** `FUSE` and dummy ops are dense in code that runs
  once per tick, and sparse in the loops of your source and in functions that are
  called many times. `weaveRate` / `fuseRate` (`--weave-rate` / `--fuse-rate` in the
  CLI) set the shares: lower ones give a smaller, faster and less obfuscated module.
  (M76)

### Added — measuring & checking the protection

- **De-obfuscation cost metric** (`npm run deobf-cost`). Builds the nine programs of
  the demos and recipes with the default options, and counts how many times longer
  `FUSE` and dummy ops make a module (2.3× on average). CI pins the baseline. It
  measures how much there is to strip, and is never converted to difficulty, time or
  money. (M53, M74, M76)
- **Protection report** (`npm run protection-report`, the Vite plugin's
  `report: true`, or `report` from `compile()`). Shows which obfuscation passes were
  applied to each module, and how often. The op counts include the dispatcher and the
  decoys. The emitted bytes do not change. (M54, M58, M74)
- **Equivalence certificate** (`npm run certify`, or `-- --file` for your own source).
  Checks in two ways that obfuscation did not change the logic: the whole module is
  compared with an independent reference interpreter (evidence from samples), and
  straight-line arithmetic kernels are proven for all inputs with Z3. It does not pass
  if a single kernel cannot be proven. Every run also confirms that a deliberately
  broken VM is caught. (M55, M58, M60, M62, M71)
- These are development tools and are not in the npm packages, apart from the
  protection report API. They do not measure resistance to dynamic tracing, which the
  obfuscation does not prevent.

### Added — runtime & rendering

- `@ts2vault/runtime`: `loadVm` + `VaultModule` / `VaultController` (the
  framework-agnostic core). The compiled VM is reused, so one `.ts2` can be loaded any
  number of times and from several places. One VM holds one module. (M72)
- When a module fails to load, the error says why (for example `bad-version` or
  `bad-digest`). A wrong key or seed cannot be told apart from bytes that are not a
  module. (M73)
- Three-tier render fallback (WebGPU → WebGL2 → Canvas 2D). All three paint the same
  picture, also with translucent colors and at display scales such as 125%. A WebGPU
  that runs in software, without a GPU, is not picked automatically. (M4–M5, M77)
- When the browser takes the GPU context away, the renderer is built again and the
  picture repainted. If that fails, `onError` is called. (M77)
- Trap recovery and observability: `classifyTrap`, `onTrap`/`onError`/`getStats`,
  backend-fallback notification. `getStats()` also gives the instructions of a tick and
  the limit (`lastSteps`, `peakSteps`, `stepLimit`), and in development the console
  warns once about a tick that uses more than a quarter of it. (M4, M23, M77)
- **Official framework bindings**: React (`useVault`/`useVaultCanvas`), Vue
  (composables), Svelte (store + action), all over one shared core
  (`VaultController`). They work under React StrictMode and across remounts, and the
  canvas loop can be paused and resumed. (M72)
- `.d.ts` types for all three published packages (verified with `tsc --noEmit`).
  (M8, M25)

### Added — DX, tooling & distribution

- `@ts2vault/vite` as a standalone package, shipping the VM plain wasm (works
  without a crate build). (M4, M24)
- Importing a `?vault` module fetches nothing by itself, so it is safe on a server
  (SSR). Types for `*.ts2?vault` are in `@ts2vault/vite/client`. (M72)
- `?vault` modules work without extra configuration in Vitest (node and jsdom), in web
  workers (Vite 4 to 8), and in development on a page that another server renders, such
  as Rails or Laravel ([docs/integration.en.md](docs/integration.en.md)). (M77)
- An import that lacks `?vault`, and a Content-Security-Policy that lacks
  `'wasm-unsafe-eval'`, give an error that says how to fix it. (M77)
- **VM check at build time**. The build opens its modules with the VM it ships. If the
  keys differ or the VM is stale, it stops and names the cause and the fix. (M72)
- Compile errors surfaced as structured Vite/Rollup errors (file:line:column +
  code frame). (M35)
- Runtime traps' faulting pc resolved to a `.ts2` line/column (pc→source table +
  VM `j()` + a runtime binary search) and a dev source frame. A production build leaves
  the table out, because it tells real code from decoys (`srcMap: true` adds it).
  (M36–M37, M74)
- Per-tick real step count exposed (`lastTickSteps` / VM `k()`) + a benchmark. (M38)
- **Seven practical recipes** in `examples/recipes/`: license-check, quiz-grading,
  secret-code, rate-limit, fixed-point, pricing-rules, and ab-bucketing. Each has a
  `verify.mjs`, and all seven are checked on the real VM in CI. (M66, M71 and earlier)
- **In-browser playground** `examples/playground/`: compile and run `.ts2` live,
  with nothing to install, on
  [GitHub Pages](https://daiki-moritake.github.io/ts2vault/). It has share links that
  carry the source in the URL (nothing is sent to a server), a Protection tab showing
  the obfuscation applied, and an English/Japanese UI. (M41, M48–M50, M57, M63–M64)
- Demos: React / Vue / Svelte (the same game via each official binding).
- **`ts2vault compile` CLI** (`@ts2vault/compiler`). Compiles `.ts2` to a JSON
  artifact, so Next.js, webpack, esbuild, or a plain `<script>` can use it without
  Vite. `--seed` gives a reproducible build and `--require-key-b` refuses the default
  key. The secret `keyB` is never written to the artifact. Source positions are in it
  only with `--src-map`, and the other seeds and the protection report only with
  `--diagnostics` ([docs/cli.en.md](docs/cli.en.md)). (M65, M74–M75)
- `@ts2vault/compiler` exports `serializeArtifact` / `deserializeArtifact` for reading
  and writing that artifact, and the bytecode `VERSION`. To only read an artifact in
  the browser, use `@ts2vault/compiler/artifact`, which leaves the compiler itself out.
  (M48, M65, M72)
- Every package has a LICENSE and a README. `@ts2vault/vite` depends on exactly the same
  version of `@ts2vault/compiler`, and packing it fails if the VM is missing, out of date
  or built with a private key. (M75)
- An editor setup for `.ts2`, with types for every built-in and for state arrays. (M75)

### Added — quality & CI

- Differential fuzzing (an independent reference interpreter ⇄ the real VM) as a
  permanent CI job (many seeds per push, window rotation), build-determinism
  guarantees, and coverage of every trap kind. (M17, M20, M31)
- Real-browser E2E (React/Vue/Svelte demos + the playground via Playwright). Loading,
  web workers, CSP and drawing of the packages are checked in Chromium, Firefox and
  WebKit (the engine of Safari). Drawing with WebGPU is checked in CI in Chromium only.
  (M77, M81)
- Lint CI (JS: Prettier + ESLint; Rust: fmt + clippy `-D warnings`) and
  repo-wide Prettier formatting. (quality track)
- Public-facing hardening: a production build fails closed if `keyB` is left at
  the public default (`allowDefaultKeyB` to opt out; dev only warns). Passing the
  default explicitly counts as no key, and a malformed key is an error. (M39, M72)
- **All CI runs on GitHub-hosted runners**. Pull requests from forks get the same
  jobs as every other change: lint, tests, a 2,000-seed fuzz run, browser E2E, and the
  install steps. (M68, M71, M75)
- **CI runs the code in the documentation** (`npm run test:install`). It takes the
  commands and the code from the quickstart and the CLI page, in Japanese and English,
  installs into fresh apps, and checks them in a real browser. (M75)
- The LLVM-obfuscated VM is checked weekly and on demand. (M71, M80)
- **Automatic releases**. Once a new version is merged into `main` and CI has passed,
  the tag and the GitHub Release appear. The Release has the tarballs of the three
  packages, checked to contain the VM wasm. Nothing is published to npm. (M70, M82)

### Added — diagnostics & documentation

- **Porting diagnostics** (M42): using `float`/`string`/`boolean`/`Math.*` in
  `.ts2` yields a compile error that teaches the fix.
- Design notes (GO/NO-GO with rationale): `docs/design/hash-reduction.md`,
  `mba-hardening.md`, `exotic-math-analogies.md` (applicability of inverse
  scattering and the Riemann Hypothesis), `numtheory-opaque-predicates.md`,
  `ts-compat-mechanisms.md`, `f64-floats.md`,
  `handler-semantic-merging.md` (the M45 GO/NO-GO and an implementation log of
  every step).
- A comparison with other tools ([docs/concepts.en.md](docs/concepts.en.md)), a guide to
  running the checks in CI and containers ([docs/ci.en.md](docs/ci.en.md)), and the
  release procedure ([docs/releasing.en.md](docs/releasing.en.md)). (M59, M69–M70)
- The README now leads with the three measurement tools and describes the project as
  stable and tested, but pre-1.0. (M56, M61, M67)

### If you used the source before this release

These changes need action if you used `main` before the first tag.

- `logic.wasm` of a `?vault` module is a function that returns a URL, not a fetch
  promise. `loadVm(logic.wasm)` and the framework bindings work unchanged. (M72)
- Creating a new `VaultModule` on a VM makes the earlier one throw. Call `loadVm()` once
  per module. (M72)
- The `rotateSeed` ledger no longer contains `keyB`. If you used it with your own key,
  delete old `ts2vault-build-manifest.json` files, and change the key if one was
  committed or deployed. (M72)
- Default builds are obfuscated more densely, and a module has 1.5 to 2.4 times the bytes
  it had. A tick of a program without loops executes 1.7 to 2.5 times the instructions;
  programs that spend their time in loops change little. For a lighter module, set
  `weaveRate: 1 / 64` and `fuseRate: 1 / 8`. The same seeds no longer give the same bytes
  as before. (M76)
- `x >>> 0`, `x >>>= 0`, and `>>>` by any other constant multiple of 32 are errors. (M78)
- A trap in a production build has no `.ts2` line and column. Set `srcMap: true` if you
  need them. (M74)
- CLI artifacts and the output of `serializeArtifact()` no longer contain source
  positions, `build`, `report` or `plaintextSize`. Use `--src-map` and `--diagnostics`
  (`srcMap` and `diagnostics` in the API) if you need them. (M74–M75)
- On the dev server, `logic.wasm()` returns the bytes of the VM instead of a URL.
  `loadVm()` takes both. (M77)
- On Canvas 2D, every tick now starts from an empty canvas, as WebGL and WebGPU always
  did. If your code relied on the picture of the tick before, draw it again. (M77)
- `@ts2vault/compiler/tsconfig.ts2.json` no longer sets `include`. Extend it from a
  tsconfig in the logic folder, not from the app's own. (M75)
- The `pricing-rules` recipe could be 1 or 2 cents off in the total. If you copied it,
  replace it with the new version. (M75)
- `hash("...")`, `hashString`, and `hashBytes` give different values for non-ASCII text.
  Recompute stored values. (M73)
- Unsupported syntax that used to be ignored, and two top-level declarations with the
  same name, are now errors. (M73)

### Notes

- `hash()` is **obfuscation, not encryption**. Low-entropy secrets are breakable
  by dictionary/brute force. Real secret protection belongs on the server
  (`docs/design/hash-reduction.md` §6–§7).

### Security

- Client-side protection is **one layer of defense in depth**, not a replacement
  for server-side enforcement. Obfuscation **raises the cost of analysis; it does
  not make it impossible.** See [docs/security.en.md](docs/security.en.md) for the
  threat model.

[Unreleased]: https://github.com/daiki-moritake/ts2vault/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/daiki-moritake/ts2vault/releases/tag/v0.2.0
[0.1.0]: https://github.com/daiki-moritake/ts2vault/releases/tag/v0.1.0
