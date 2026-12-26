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
>   there is no operational impact). Currently **9**.
>
> The packages are not on npm yet (`private: true`). Install via tarball / npm
> workspace / Vite `resolve.alias` (see [docs/quickstart.en.md](docs/quickstart.en.md)).

## [Unreleased]

Nothing yet.

## [0.1.0] - 2026-12-26

First public release. A toolchain (compiler, runtime, Vite plugin, and CLI) that
compiles `.ts2` (a strict TypeScript subset) to custom bytecode and runs it on a
Rust→wasm32 custom VM. It protects client-side logic with obfuscation
(encryption, polymorphism, control-flow flattening, tamper detection, key
rotation), and the repository includes tools that measure and check that
protection. This consolidates milestones M1–M70; the full implementation history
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
  `for (const v of TABLE)` walks it. (M42, M73)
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
  recursively (depth 3), thickening resistance to automated simplifiers
  (GAMBA/MBA-Blast).
- **Number-theoretic opaque predicates (M44-B).** Add quadratic-residue
  identities (squares mod 2ᵏ) to the CFG-flattening opaque predicates
  (3 algebraic + 4 number-theoretic = 7, chosen by seed). Verified exhaustively
  under the 2³² wrap. SMT/Z3-stressing diversity.
- **Full-2³² SMT proof of the MBA pool (M44-H).** Prove each `mba.js` rewrite
  equivalent to its base op **over all 32-bit inputs** with Z3 (BitVec), an
  upgrade from sampled verification. DIV/MOD stay sample-covered (trap/wrap), a
  complementary gate; Z3 is a test-only devDependency.
- **Handler semantic merging `FUSE` (M45, Loki core 2).** Rewrite pure-arithmetic
  binary ops (ADD/SUB/MUL/BAND/BOR/BXOR/SHL/SHR) into an **opaque-keyed
  superoperator** `FUSE`, breaking the static "one opcode = one meaning" read
  (every FUSE is the same opcode; the meaning is picked by the key's arithmetic
  value). The key is a quadratic residue mod 8 (`k & 7 == idx`). The VM computes
  all 8 meanings (Loki: program-synthesis resistance). FUSE is proven equivalent
  over all inputs by the M44-H Z3 harness (M45-D). On by default, rate-limited in
  hot loops via loopBodyMask (~1.1× per-tick step increase). **Bytecode VERSION
  7→8** (an append-only new opcode). (M45-A–E)

### Added — measuring & checking the protection

- **De-obfuscation cost metric** (`npm run deobf-cost`). Lifts the obfuscated
  arithmetic to a Z3 expression and counts how large an expression an automated
  simplifier must reduce to get back to the original operation. CI pins the baseline
  and fails if it weakens. It measures resistance to static simplification and is
  never converted to time or money. (M53)
- **Protection report** (`npm run protection-report`, the Vite plugin's
  `report: true`, or `report` from `compile()`). Shows which obfuscation passes were
  applied to each module, and how often. The emitted bytes do not change. (M54, M58)
- **Equivalence certificate** (`npm run certify`, or `-- --file` for your own source).
  Checks in two ways that obfuscation did not change the logic: the whole module is
  compared with an independent reference interpreter (evidence from samples), and
  straight-line arithmetic kernels are proven for all inputs with Z3. Every run also
  confirms that a deliberately broken VM is caught. (M55, M58, M60, M62)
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
- Three-tier render fallback (WebGPU → WebGL2 → Canvas 2D). (M4–M5)
- Trap recovery and observability: `classifyTrap`, `onTrap`/`onError`/`getStats`,
  backend-fallback notification. (M4, M23)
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
- **VM check at build time**. The build opens its modules with the VM it ships. If the
  keys differ or the VM is stale, it stops and names the cause and the fix. (M72)
- Compile errors surfaced as structured Vite/Rollup errors (file:line:column +
  code frame). (M35)
- Runtime traps' faulting pc resolved to a `.ts2` line/column (pc→source table +
  VM `j()` + a runtime binary search) and a dev source frame. Module bytes are
  unchanged; only line/column reach the client. (M36–M37)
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
  key. The secret `keyB` is never written to the artifact
  ([docs/cli.en.md](docs/cli.en.md)). (M65)
- `@ts2vault/compiler` exports `serializeArtifact` / `deserializeArtifact` for reading
  and writing that artifact, and the bytecode `VERSION`. To only read an artifact in
  the browser, use `@ts2vault/compiler/artifact`, which leaves the compiler itself out.
  (M48, M65, M72)

### Added — quality & CI

- Differential fuzzing (an independent reference interpreter ⇄ the real VM) as a
  permanent CI job (many seeds per push, window rotation), build-determinism
  guarantees, and coverage of every trap kind. (M17, M20, M31)
- Real-browser E2E (React/Vue/Svelte demos + the playground via Playwright).
- Lint CI (JS: Prettier + ESLint; Rust: fmt + clippy `-D warnings`) and
  repo-wide Prettier formatting. (quality track)
- Public-facing hardening: a production build fails closed if `keyB` is left at
  the public default (`allowDefaultKeyB` to opt out; dev only warns). Passing the
  default explicitly counts as no key, and a malformed key is an error. (M39, M72)
- **All CI runs on GitHub-hosted runners**. Pull requests from forks get the same four
  jobs as every other change: lint, tests, a 2,000-seed fuzz run, and browser E2E.
  (M68, M71)
- The LLVM-obfuscated VM is checked weekly and on demand. (M71)
- **Release artifacts workflow**. On a `v*` tag or by hand, it packs the three
  packages, checks that the VM wasm is included, and stores the tarballs. It does not
  publish to npm. (M70)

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

[Unreleased]: https://github.com/daiki-moritake/ts2vault/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/daiki-moritake/ts2vault/releases/tag/v0.1.0
