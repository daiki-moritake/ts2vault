# Roadmap / implementation history

日本語: **[ROADMAP.md](ROADMAP.md)**

The list of ts2vault implementation milestones. All are implemented. For details
of each layer, see [security.en.md](security.en.md) (obfuscation / defense),
[bytecode.en.md](bytecode.en.md) (VM spec), and [language.en.md](language.en.md)
(`.ts2`).

The bytecode is currently at **v9** (M45's `FUSE` took it v7→v8, M47's `ISQRT` v8→v9). Many milestones add obfuscation or language
features without changing the VM or the bytecode format (compiler- or
runtime-only).

## Foundation (M1–M8)

| M | Contents |
| --- | --- |
| M1 | Custom VM (stack machine), encrypted bytecode, minimal compiler, working demo |
| M2 | Per-build opcode polymorphism; front end moved to the TypeScript Compiler API (real `.ts2` AST) |
| M3 | `<canvas>` draw driver (`EMIT` + draw buffer); dispatch obfuscation (runtime-permuted `call_indirect`); control-flow flattening; language growth; interpreter IR obfuscation via an in-house LLVM pass |
| M4 | `@ts2vault/vite` as its own package; trap recovery; structured compile errors; fixed-length arrays; tamper-detection digest; obfuscated-build CI; real-browser E2E; WebGL backend |
| M5 | WebGPU draw backend (3-stage fallback WebGPU → WebGL2 → 2D) |
| M6 | User-defined functions (real CALL/RET call frames, recursion allowed) and local variables |
| M7 | Split-key decryption (`K = key_schedule(seedA, seedB)`, with `seedB` baked into the wasm) |
| M8 | DX, types, packaging (ambient types for editor completion; package polish) |

## Language coverage and semantic correctness (M9–M22)

| M | Contents |
| --- | --- |
| M9 | Proven out in a real app (a game) |
| M10 | Language growth |
| M11 | Ternary `?:` (branch-free lowering) and more — no VM opcodes added |
| M12 | Four-layer hardening: runtime re-verification (every 240 ticks), per-session key rotation, dummy-op injection, always-encrypted memory |
| M13 | `++`/`--`, `do-while`, `~`, char literals, enums |
| M14 | `for-of`, labeled `break`/`continue`, empty-case fall-through, local `const`, type-assertion erasure, `abs`/`sign`/`clamp` |
| M15 | Const-expression `**`, `min3`/`max3`, binary/octal literals |
| M16 | Semantic correctness: real short-circuit `&&`/`||`, lazy `?:`, per-dimension array bounds checks, element-assignment evaluation order |
| M17 | Differential fuzzing (independent reference interpreter ⇄ real VM) found and fixed an evaluation-order bug |
| M18 | TS block scoping / TDZ, switch ergonomics, broader fuzzing surface |
| M19 | Fixed 3 pre-existing bugs found by fuzzing (`return` shape, evaluation order) |
| M20 | Fuzzing depth: split generated programs into safe/risky, raising compared ticks from ~32% to ~79% |
| M21 | Flattening runtime-cost reduction: binary-search dispatcher (O(log n)), straight-line statement block merging (obfuscation preserved) |
| M22 | Bytecode peephole optimization (constant folding, redundant-instruction removal; `/0` preserved) |

## Runtime, distribution, obfuscation hardening (M23–M44-B)

| M | Contents |
| --- | --- |
| M23 | Runtime robustness / observability: `classifyTrap`, `onTrap`/`onError`/`getStats`, backend-fallback notification |
| M24 | Distribution: the VM's plain wasm ships inside `@ts2vault/vite` (works out of the box, no crate build) |
| M25 | `.d.ts` type definitions for the 3 public packages (verified by `tsc --noEmit`) |
| M26 | Obfuscation hardening: opaque predicates make decoy transitions "live" (defeating static pruning) |
| M27 | Data obfuscation: number literals interned into a constant pool and XOR-masked with a per-index keystream (no plaintext constants at rest) |
| M28 | Instruction substitution / MBA: rewrite add/sub to forms like `a+b == a-(-b)` (opcode no longer reveals add vs. sub) |
| M29 | XOR MBA (`a^b == (a+b)-2*(a&b)`) plus stack-shuffle `OVER`/`SWAP` → **v6** |
| M30 | Constant arithmetic splitting: expand an immediate `k` to `k1 op k2` (no `k` appears in the pool) |
| M31 | Differential fuzzing made a standing CI job (2000 seeds per push, rotating window); build determinism guaranteed; all-trap-kinds coverage test |
| M32 | Multiplication MBA: hide the shape of `*` via sign cancellation (`a*b == (-a)*(-b)`, etc.) |
| M33 | Dummy-op weaving: insert net-zero short sequences at instruction boundaries (breaking the disassembler's "every instruction is live" assumption) |
| M34 | Division/modulo MBA: hide the shape of `/` and `%` while preserving the divide-by-zero trap (one variant removes the MOD opcode) |
| M35 | DX: surface `.ts2` compile errors as structured Vite/Rollup errors (file:line:column + code frame) |
| M36 | DX: resolve a runtime trap's faulting pc to a `.ts2` line/column (compiler pc→source table + VM `j()` export + a runtime binary search). Module bytes are unchanged. Only line/column can reach the client, and a production build leaves them out as well unless `srcMap: true` |
| M37 | DX: trap source frames (a dev build attaches the source line to the srcMap and `formatTrapFrame` renders a code frame, with an automatic `console.error` in dev). Production ships no source and is behavior-identical |
| M38 | Performance: expose the real per-tick step count via the VM `k()` export (`lastTickSteps`) + a benchmark. Using it, suppress weaving inside hot loops (loop bodies weave at rate/8, cutting hot-loop weave cost ~80% while keeping obfuscation) |
| M39 | Public hardening: a production build fails closed if `keyB` is left at the public default (`allowDefaultKeyB` to opt out; dev only warns). security.md gains a "does publishing the source weaken it?" note |
| M40 | Fixed-point ops `MULFP`/`DIVFP` (64-bit intermediate) + built-ins `mulfp`/`divfp`, making fraction math (compound interest, easing, ratios) exact in an i32-only world. Adds a fixed-point recipe. → bytecode **v7** |
| M41 | In-browser playground (compile and run `.ts2` live — the first path that runs the real compiler in the browser) |
| M42 | `const` array literals (`const K: i32[] = [...]`) = compile-time lookup tables (no runtime slot, no new VM op) + porting diagnostics (using `float`/`string`/`boolean`/`Math.*` yields an error that teaches the fix). Lets a TS `const [...]` table port as-is |
| M43 | `hash()` reduction (FNV-1a + triple32): reduce a secret string to an i32 and test `hash(input) === constant`, so no plaintext stays in the bundle or VM memory. `hash("literal")` folds at compile time; `hash(buf, N)` lowers to existing MUL/XOR/SHR (no new VM op). The crypto research is recorded as a design note (naive hash + obfuscation is the practical ceiling) |
| M43-B | Per-build keyed finalizer: wrap the triple32 core, untouched, in a bijective shell (`(triple32(x^K0)*M)^K1`, M odd) so the same secret hashes to a different i32 per build. Breaks cross-build analysis reuse (does not raise the brute-force unit cost). `hashSeed:0` disables it = the bare triple32 (dev/default and all goldens unchanged) |
| M44 | Loki-style MBA hardening: replace the fixed 7-identity, depth-1 instruction substitution with a verified diverse pool (`mba.js`, `verifyPool`; each rewrite value/trap/stack-neutral equivalent) applied recursively (depth 3). Thickens resistance to automated simplifiers (GAMBA/MBA-Blast). No new VM op |
| M44-B | Number-theoretic opaque predicates: add quadratic-residue identities (squares mod 2ᵏ) to the CFG-flattening opaque predicates (3 algebraic + 4 number-theoretic = 7, chosen by seed). Verified exhaustively under the 2³² wrap (only low bits of s*s, which the wrap leaves exact). Diversity against pattern matching. Implements the PARTIAL lever from the exotic-math evaluation |
| M44-C…H | MBA deep-dive (nonlinear BAND/BOR, multi-level constant splitting, opaque predicates 7→11, dummy-op pool expansion, bounded translation-validation, full-i32 SMT/Z3 proof). All compiler-only — no new VM op, VERSION unchanged |
| M45 | Handler semantic merging `FUSE` (Loki core 2): rewrite pure-arithmetic binary ops (ADD/SUB/MUL/BAND/BOR/BXOR/SHL/SHR) into an **opaque-keyed superoperator** `FUSE`, breaking the static "one instruction = one meaning" read (every FUSE is the same opcode; the meaning is chosen at runtime by a quadratic-residue key). The whole pure pool is computed (unselected semantics too), so it is deterministic. Proven equivalent over all inputs with the M44-H Z3 harness. On by default (rate-suppressed in hot loops). → bytecode **v8** (append-only new opcode; staged across A…E) |
| M46 | i32 / fixed-point helpers `avg`/`tofp`/`fromfp`/`lerp` (expression macros over existing IR — e.g. an overflow-safe midpoint. No new VM op) |
| M47 | Integer square root `isqrt(x)`: `floor(sqrt(x))`, `0` for `x < 0` (branch-free, total over the whole domain, never traps). The bit-by-bit method has no finite expression-tree form (exponential blow-up), so it earns a dedicated opcode. → bytecode **v9** |
| M48–M50 | In-browser playground polish: fix the stale version display + add fixed-point/`isqrt` examples (M48), shareable links that gzip the source into the URL fragment (M49), static auto-deploy to GitHub Pages (no backend, M50) |

## Public prep & ecosystem (in parallel with M40 onward)

Non-milestone-numbered tracks toward a public release:

| Track | What |
| --- | --- |
| Code quality | lint CI (JS: Prettier + ESLint; Rust: fmt + clippy `-D warnings`), repo-wide Prettier formatting, safe React/VM cleanups |
| Docs | all docs rewritten for general (non-game) use in English + Japanese, per-stack quickstart, an "AI-era VM protection" repositioning |
| Bindings | official Vue / Svelte bindings alongside React (one shared core), real-browser E2E for every demo |
| Examples | non-game recipes (license-check, quiz-grading, rate-limit, fixed-point) |
| Release | CHANGELOG (Keep a Changelog), packages at 0.1.0, bytecode VERSION vs npm version made explicit |
