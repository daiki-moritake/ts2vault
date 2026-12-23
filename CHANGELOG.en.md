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

Changes since the 0.1.0 snapshot (M1–M41). Bytecode VERSION is now **9** (M45's
`FUSE` superoperator bumped it 7→8, M47's `ISQRT` 8→9). The npm packages are
unpublished, so the next versioning promotes this section.

### Added — language (`.ts2`)

- **`const` array literals** `const K: i32[] = [...]` (length inferred;
  `const K: i32[N] = [...]` also works) = compile-time lookup tables. A constant
  index folds; a dynamic index lowers to a bounds-checked selection (no runtime
  slot, no new VM op). A TS `const [...]` table ports as-is. (M42)
- **`hash()` built-in** (FNV-1a + triple32). Reduce a secret string to an i32 and
  test `hash(input) === hash("literal")`, so no plaintext stays in the bundle or
  VM memory. `hash("literal")` folds at compile time; `hash(buf, N)` lowers to
  existing MUL/XOR/SHR. (M43)
- **i32 / fixed-point helpers `avg` / `tofp` / `fromfp` / `lerp`** (M46).
  `avg(a,b)` = overflow-safe floor mean; `tofp`/`fromfp` = integer⇔Q(shift)
  fixed-point conversion (`shift` a constant 0..31; `fromfp` rounds to nearest);
  `lerp(a,b,t,shift)` = fixed-point linear interpolation (reuses `mulfp`'s 64-bit
  intermediate). All lower to existing IR (no new VM op) and const-fold.
  **Breaking:** these names are now reserved built-ins, so a user function of the
  same name is no longer allowed.
- **Integer square root `isqrt(x)`** (M47). `floor(sqrt(x))`, with `x < 0`
  giving `0` (a branch-free sign mask; never traps over the whole domain).
  Unlike the M46 helpers the bit-by-bit method has no finite expression-tree
  form (it blows up exponentially), so it lowers to a **dedicated VM opcode
  `ISQRT`** (append-only, slot 43). Const-folds; its argument is evaluated once,
  so a function call is allowed. **Bytecode VERSION 8→9.** **Breaking:** `isqrt`
  is now a reserved built-in (no user function of the same name). (M47)

### Added — obfuscation & protection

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

### Added — diagnostics & design notes

- **Porting diagnostics** (M42): using `float`/`string`/`boolean`/`Math.*` in
  `.ts2` yields a compile error that teaches the fix.
- Design notes (GO/NO-GO with rationale): `docs/design/hash-reduction.md`,
  `mba-hardening.md`, `exotic-math-analogies.md` (applicability of inverse
  scattering and the Riemann Hypothesis), `numtheory-opaque-predicates.md`,
  `ts-compat-mechanisms.md`, `f64-floats.md`,
  `handler-semantic-merging.md` (the M45 GO/NO-GO and an implementation log of
  every step).

### Notes

- The obfuscation and helper changes are **value- and behavior-preserving**
  (obfuscation preserves values; `FUSE` is SMT-proven; `hash()`, the M46 helpers
  and `isqrt` are deterministic). Two changes add a VM op — `FUSE` (M45, 7→8) and
  `ISQRT` (M47, 8→9) — both append-only. A shipped module is a per-build
  artifact, so there is no operational impact.
- `hash()` is **obfuscation, not encryption**. Low-entropy secrets are breakable
  by dictionary/brute force. Real secret protection belongs on the server
  (`docs/design/hash-reduction.md` §6–§7).

## [0.1.0] - 2026-12-20

First public release. A Vite plugin + runtime that compiles `.ts2` (a strict
TypeScript subset) to custom bytecode and runs it on a Rust→wasm32 custom VM,
protecting client-side logic with heavy obfuscation (encryption, polymorphism,
control-flow flattening, tamper detection, key rotation). This consolidates
milestones M1–M41; the full implementation history is in
[docs/ROADMAP.en.md](docs/ROADMAP.en.md).

Bytecode VERSION: **7**.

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

### Added — obfuscation & protection

- Per-build opcode polymorphism (runtime-permuted `call_indirect` dispatch). (M2–M3)
- Control-flow flattening (dispatcher loop) + opaque predicates that keep decoy
  transitions "live". (M3, M26)
- Split-key decryption `K = key_schedule(seedA, seedB)` (`seedB` baked into the
  wasm) + per-session key rotation (nonce). (M7, M12)
- Always-encrypted memory, runtime re-verification (every 240 ticks), tamper-
  detection digest. (M4, M12)
- Data obfuscation: numeric-literal constant-pool interning with a per-index XOR
  keystream, and constant arithmetic splitting. (M27, M30)
- Instruction substitution / MBA: add/sub, XOR, multiply, and divide/modulo
  rewritten to identities (so the opcode no longer reveals the operation) +
  stack shuffles `OVER`/`SWAP`. (M28–M29, M32, M34)
- Dummy-op weaving (net-zero snippets threaded through instruction boundaries). (M33)

### Added — runtime & rendering

- `@ts2vault/runtime`: `loadVm` + `VaultModule` (the framework-agnostic core).
- Three-tier render fallback (WebGPU → WebGL2 → Canvas 2D). (M4–M5)
- Trap recovery and observability: `classifyTrap`, `onTrap`/`onError`/`getStats`,
  backend-fallback notification. (M4, M23)
- **Official framework bindings**: React (`useVault`/`useVaultCanvas`), Vue
  (composables), Svelte (store + action), all over one shared core
  (`VaultController`).
- `.d.ts` types for all three published packages (verified with `tsc --noEmit`).
  (M8, M25)

### Added — DX, tooling & distribution

- `@ts2vault/vite` as a standalone package, shipping the VM plain wasm (works
  without a crate build). (M4, M24)
- Compile errors surfaced as structured Vite/Rollup errors (file:line:column +
  code frame). (M35)
- Runtime traps' faulting pc resolved to a `.ts2` line/column (pc→source table +
  VM `j()` + a runtime binary search) and a dev source frame. Module bytes are
  unchanged; only line/column reach the client. (M36–M37)
- Per-tick real step count exposed (`lastTickSteps` / VM `k()`) + a benchmark. (M38)
- **Practical recipes** `examples/recipes/`: license-check, quiz-grading,
  rate-limit, fixed-point (each with a `verify.mjs` and a CI guard).
- **In-browser playground** `examples/playground/`: compile and run `.ts2` live.
  (M41)
- Demos: React / Vue / Svelte (the same game via each official binding).

### Added — quality & CI

- Differential fuzzing (an independent reference interpreter ⇄ the real VM) as a
  permanent CI job (many seeds per push, window rotation), build-determinism
  guarantees, and coverage of every trap kind. (M17, M20, M31)
- Real-browser E2E (React/Vue/Svelte demos + the playground via Playwright).
- Lint CI (JS: Prettier + ESLint; Rust: fmt + clippy `-D warnings`) and
  repo-wide Prettier formatting. (quality track)
- Public-facing hardening: a production build fails closed if `keyB` is left at
  the public default (`allowDefaultKeyB` to opt out; dev only warns). (M39)

### Security

- Client-side protection is **one layer of defense in depth**, not a replacement
  for server-side enforcement. Obfuscation **raises the cost of analysis; it does
  not make it impossible.** See [docs/security.en.md](docs/security.en.md) for the
  threat model.

[Unreleased]: https://github.com/daiki-moritake/ts2vault/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/daiki-moritake/ts2vault/releases/tag/v0.1.0
