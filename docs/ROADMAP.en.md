# Roadmap / implementation history

日本語: **[ROADMAP.md](ROADMAP.md)**

[What comes next](#what-comes-next) for ts2vault, and the list of implementation milestones.
Everything in the tables with an "M" is implemented. For details of each layer, see [security.en.md](security.en.md) (obfuscation / defense),
[bytecode.en.md](bytecode.en.md) (VM spec), and [language.en.md](language.en.md)
(`.ts2`).

The bytecode is currently at **v10** (M45's `FUSE` took it v7→v8, M47's `ISQRT` v8→v9, M84's `MULDIV` v9→v10). Many milestones add obfuscation or language
features without changing the VM or the bytecode format (compiler- or
runtime-only).

## What comes next

The goal is [what we believe](concepts.en.md#what-we-believe): protect the skill and the work of the
people who make things, and keep their logic correct. **Nothing in this section is implemented yet.**

### First priority: use existing TypeScript as it is

| Goal | Contents |
| --- | --- |
| No rewrite | Add one line to a function in an ordinary `.ts` file to protect it. Ordinary `number`s, with fractions, work, and the code that calls it does not change |
| Easy to add to Vite | One install and one line in `vite.config`. A production build no longer needs Rust |
| 10 seconds, 1 minute, 5 minutes | See what it does in 10 seconds, try it in the browser in 1 minute, have it in your own project in 5 minutes |

### Later extensions

These are ideas. Neither the design nor the time is decided.

| Extension | Purpose |
| --- | --- |
| Watermark | Put the author's mark into protected logic, so that they can show it is theirs |
| Fingerprint | Put a different mark into each copy handed out, so that a leak can be traced to its source |
| Licence management | Let the protected logic itself check until when and where it may be used |
| Tamper detection | Today's digest (checked at load and every 240 ticks) passes again once somebody recomputes it. Make that stronger |
| Digital signature | Let whoever receives protected logic check that its author built it |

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
| M51–M52 | Bring the docs and the README in line with the code (the description of `FUSE`, v9, M45–M50) |
| M53 | **De-obfuscation cost metric** `npm run deobf-cost`: puts a number on how much the obfuscation adds and fails CI when it drops ([design note](design/deobf-cost-metric.en.md)) |
| M54 | **Protection report** `npm run protection-report`: counts the obfuscation applied to each module; `report: true` in the plugin. The emitted bytes do not change |
| M55 | **Equivalence certificate** `npm run certify`: checks that obfuscation did not change the logic, by comparison with an independent reference interpreter (testing) and by SMT proofs of arithmetic kernels ([design note](design/equivalence-cert.en.md)) |
| M56–M62 | Finishing the measurement trilogy: at the centre of the README (M56, M61), a Protection tab in the playground (M57), one command each (M58), a comparison with other tools (M59), a certificate for the grading recipe (M60), a self-check that a VM broken on purpose is caught (M62) |
| M63–M64 | Playground: published from a GitHub-hosted runner (M63), Japanese and English UI (M64) |
| M65 | **CLI** `ts2vault compile`: compiles `.ts2` to a JSON artifact, for use without Vite ([cli.en.md](cli.en.md)) |
| M66 | Two more recipes: `pricing-rules` and `ab-bucketing`, which makes seven |
| M67–M69 | A more careful README (M67), CI that also runs for fork PRs (M68), the CI guide [ci.en.md](ci.en.md) (M69) |
| M70 | A workflow that packs the release tarballs, and [releasing.en.md](releasing.en.md). It does not publish to npm |
| M71 | All of CI on GitHub-hosted runners: 2,000 fuzzing seeds per run, and a weekly check of the obfuscated VM |
| M72 | A more robust runtime and plugin: the compiled VM is reused, React StrictMode and SSR work, the build checks that the shipped VM can open the module, and `?vault` imports have types (`@ts2vault/vite/client`) |
| M73 | A more robust compiler and VM: arguments of built-ins are evaluated once and in order, programs beyond the VM's limits are refused at build time, a reworked tamper check, and a reason when loading fails |
| M74 | Protection claims corrected to what a default build really ships: the amount of obfuscation is measured again with the default options, and so is the CI baseline. A production build and the CLI's artifact no longer hold the table of source positions, which helps an analyst (`srcMap: true` / `--src-map` adds it). The CLI's artifact no longer holds the obfuscation seeds and the protection report either (`--diagnostics` adds them) |
| M75 | Installing and getting started: CI runs the commands and the code of [quickstart.en.md](quickstart.en.md) and [cli.en.md](cli.en.md) on every change, the CLI's `--copy-wasm` checks that the VM can open the module, a working editor setup, a licence and a README in every package, and a check that a tag matches the package versions |
| M76 | Denser obfuscation in default builds: handler fusion and dummy ops go easy only on the loops of your source and on functions that are called many times (length 1.2× → 2.3× on average). New options `weaveRate` and `fuseRate` set the shares |
| M77 | Problems of real apps fixed: loading in Vitest, in web workers and on pages from another server, differences between the three renderers, recovery from a lost GPU context, instruction counts in `getStats()`, [integration.en.md](integration.en.md) |
| M78 | `x >>> 0`, which gives other results than TypeScript, is a build error, and [language.en.md](language.en.md) shows how to write unsigned and random numbers. A read of a const array no longer costs more the longer the array is |
| M79 | Causes of CI failures unrelated to the change removed: the fuzzer no longer puts a fragment where TypeScript itself misreads it, and the check in `memory.test.js` is corrected |
| M80 | The weekly check of the obfuscated VM also searches its memory for decrypted code |
| M81 | The browser tests of the packages (loading, workers, CSP, drawing) also run in Firefox and WebKit |
| M82 | Automatic releases: once a new version is merged into main and CI has passed, CI creates the tag and the GitHub Release with the three tarballs and the changelog. `npm run release:prepare` prepares it ([releasing.en.md](releasing.en.md)) |
| M83 | Presets for the strength of the protection, `profile` (`none`, `light`, `balanced`, `max`), and `overrides` to change it per file. A build that names none gets `balanced`, which is as strong as before |
| M84 | More of TypeScript's own notation: [`Math.*`](language.en.md#math) such as `Math.max` and `Math.round(a * b / c)`, `x ** 2` for a runtime value, and the `.length` of an array. Rounding that would not give TypeScript's number is a build error that says what to write. A dedicated opcode, `MULDIV`, rounds the divisions. → bytecode **v10** |
| M85 | [`boolean`](language.en.md#booleans) with `true` and `false`, for state, arrays, parameters, return values and the rest. Putting a number in one is a build error that says what to write. `&&` and `||` have TypeScript's value, that of the operand that decided, and `&&=` and `||=` are added. No new instruction: the bytecode stays at v10 |

## Public prep & ecosystem (in parallel with M40 onward)

Non-milestone-numbered tracks toward a public release:

| Track | What |
| --- | --- |
| Code quality | lint CI (JS: Prettier + ESLint; Rust: fmt + clippy `-D warnings`), repo-wide Prettier formatting, safe React/VM cleanups |
| Docs | all docs rewritten for general (non-game) use in English + Japanese, per-stack quickstart, an "AI-era VM protection" repositioning |
| Bindings | official Vue / Svelte bindings alongside React (one shared core), real-browser E2E for every demo |
| Examples | seven non-game recipes (license-check, quiz-grading, rate-limit, fixed-point, secret-code, pricing-rules, ab-bucketing) |
| Release | CHANGELOG (Keep a Changelog), packages at 0.1.0, bytecode VERSION vs npm version made explicit |
