# Roadmap / implementation history

日本語: **[ROADMAP.md](ROADMAP.md)**

The list of ts2vault implementation milestones. All are implemented. For details
of each layer, see [security.en.md](security.en.md) (obfuscation / defense),
[bytecode.en.md](bytecode.en.md) (VM spec), and [language.en.md](language.en.md)
(`.ts2`).

The bytecode is currently at **v6**. Many milestones add obfuscation or language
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

## Runtime, distribution, obfuscation hardening (M23–M35)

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
