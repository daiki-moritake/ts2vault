# Architecture

日本語: **[architecture.md](architecture.md)**

A build toolchain + runtime that takes the client-side logic you want to protect — written in a
TypeScript subset (`.ts2`) — and seals it inside a custom bytecode + a custom wasm VM, making it
hard to reverse-engineer and tamper with. This document covers the **internal structure** (role
split, pipeline, boundary, robustness, QA, distribution, type definitions). For the defense details
(obfuscation, tamper detection, keys) see [security.en.md](security.en.md); for the instruction spec
see [bytecode.en.md](bytecode.en.md); for the language spec see [language.en.md](language.en.md);
for the implementation history see [ROADMAP.en.md](ROADMAP.en.md).

## Role split

| Layer | Responsibility | Protection stance |
| --- | --- | --- |
| **View (thin UI)** | DOM / `<canvas>` (assumed exposed) | not protected |
| **Logic (what you protect)** | computation, thresholds, branches, answer data, state transitions | sealed inside the custom VM |

Rather than "compiling a UI framework to wasm," it pushes the UI down to a thin rendering layer and
moves **only the compute core you want to protect** into the custom VM, separating the DOM-exposure
problem from the logic-exposure problem. It is not a whole-app replacement but an auxiliary platform
for sealing in the part you want to keep secret ([concepts.en.md](concepts.en.md)).

## Pipeline

```text
 dev time              build time                      runtime
┌──────────┐   ┌─────────────────────────┐   ┌──────────────────────┐
│ *.ts2    │──▶│ compiler (parse AST via  │   │ UI (thin)            │
│ (TS      │   │   TS Compiler API)        │   │   │  ▲                │
│  subset) │   │   ↓                       │   │   ▼  │ raw byte array  │
└──────────┘   │ emit custom bytecode      │   │ runtime (linear mem) │
               │   ↓                       │   │   │  ▲                │
               │ encrypt + embed in .b2v   │──▶│   ▼  │                │
               │                           │   │ ts2vault-vm (.wasm)  │
               │ VM wasm: plain by default │   │   custom-ISA VM      │
               └─────────────────────────┘   └──────────────────────┘
```

- **compiler** (`packages/compiler/`): parses the `.ts2` AST with the TypeScript Compiler API and
  lowers it to custom bytecode. Anything outside the subset becomes a `CompileError` (with line,
  column, caret). The output goes through peephole optimization, control-flow flattening, and the
  obfuscation passes, is encrypted, and is embedded in `.b2v`.
- **runtime** (`packages/runtime/`): loads the wasm, manages the linear-memory boundary, classifies
  traps, provides framework integration (React, Vue, Svelte), and the drawing backends.
- **ts2vault-vm** (`crates/ts2vault-vm/`): the custom-ISA VM written in Rust (built for wasm32).

## Defense overview (details in security.en.md)

An analyst faces two walls.

1. **The wasm binary wall** — decompiling `.wasm` reveals only a generic VM interpreter. The logic
   itself never appears as an instruction stream. The interpreter dispatches through a table shuffled
   at runtime.
2. **The custom-ISA wall** — the logic is laid into linear memory as encrypted custom bytecode that
   only the custom VM can interpret. The byte of each instruction differs per build, control flow is
   flattened, and the data (constants) and operations are obfuscated as well.

There are two stages of obfuscation. The **bytecode stage** (on the compiler side; hides the flow and
data of the logic) is in every build. The **LLVM IR stage** (hides the VM interpreter implementation
itself) is **opt-in**: the VM bundled with `@ts2vault/vite` is a plain build, and only the Docker
build in `tools/`, used with `wasm: "obfuscated"`, goes through the LLVM passes. The two are driven by
independent seeds and stack when both are used. For the design and threat model of each layer
(control-flow flattening, opaque predicates, decoys, instruction substitution / MBA, constant
masking/splitting, dummy weaving, split key, nonce, tamper detection), see
[security.en.md](security.en.md).

> Obfuscation raises the cost of static analysis; it does not make analysis impossible. Dynamic
> tracing remains possible. The Docker build of the obfuscated wasm runs the runtime test suite on
> it, the same suite the plain VM has to pass.

## Boundary (JS ⇄ Wasm)

- No meaningful function names or JSON. Exports are a minimal ABI, like `a()`, `b()`, `c()`.
- Data is passed only as a **raw byte array in linear memory**. From the outside it looks like
  "some opaque number array is exchanged and the screen changes."
- What the two sides exchange in plain values is the state region (`num_globals` i32s) and the draw
  commands. Linear memory has no struct or field names ([bytecode.en.md](bytecode.en.md)); the names
  of the state variables are in the JS bundle, because the host reads and writes state by name.
- The module itself is in linear memory too, masked between ticks and unmasked while one runs
  ([security.en.md](security.en.md) §4).

## Runtime robustness and observability

The runtime (`packages/runtime/`) is production-hardened without changing the VM. `classifyTrap(name)`
classifies the trap name a tick returns into `{ kind, recoverable, message }`. `recoverable` means
whether `recover()` (rebuild the VM from the same bytes and re-seed state from scratch) is likely to
recover:

- **recoverable=true (logical traps)**: `step-limit`, `div-by-zero`, `bad-global`, `draw-overflow`,
  `call-overflow`, `stack-*`. These are an over-run or invalid access in one tick, so continuing from
  a clean state works.
- **recoverable=false (corrupt or incompatible module)**: `bad-magic`, `bad-version`, `truncated`,
  `bad-const`, `bad-digest`, plus `bad-jump`, `unknown-opcode`, `bad-frame`. Rebuilding from the same
  bytes yields the same failure (the compiler/key/seed are inconsistent, or the bytecode is broken).

Observability comes from the React hooks' `onTrap(info)`/`onError(err)` callbacks and a **re-render-
free** pull-style `getStats()` (`{ ticks, traps, lastTrap, fps, lastSteps, peakSteps, stepLimit }`).
fps keeps an exponential moving average of the rAF interval in a ref, and `getStats()` reads the ref
only when called, so it does not break the canvas hook's "do not re-render every frame" design. The rAF loop and `tick()` are wrapped
in try/catch; a JS exception that is not a VM trap (memory detach, a backend render failure) stops the
loop and surfaces via `error`/`onError`. The drawing backend's `createBackend` reports its
WebGPU→WebGL→2D fallback via `onBackendFallback({from,to,error})`. `"auto"` also passes over a WebGPU
that runs in software, without a GPU: in Chromium on Linux its canvas stays empty without an error.

A browser can take the drawing context away, for example when the GPU driver crashes. The canvas driver
then builds the same renderer again on the same canvas and repaints the last picture. Until that is
done, the loop stands still and the logic keeps its state; the app does not have to do anything. The
app gets an `error`/`onError` in two cases: when four attempts in a row fail or do not last five
seconds, and when the browser has not given a WebGL context back within ten seconds. In the second case
the picture still returns by itself if the context does.

## Quality assurance and CI

The more obfuscation layers are stacked, the more the practical quality hinges on mechanically and
continuously verifying the invariant "preserve the meaning, change only the shape."

For every push to main or develop and every pull request, forks included, GitHub-hosted runners run
these six jobs in parallel. On main, once all have passed, the `release` job creates the tag and the
GitHub Release of a version that has no tag yet ([releasing.en.md](releasing.en.md)). A separate workflow checks the obfuscated VM once a week. Details are in
[ci.en.md](ci.en.md).

| Job | What it runs |
| --- | --- |
| `lint` | Prettier, ESLint, rustfmt, clippy |
| `test` | the Rust unit tests, then the JS suites of compiler, plugin and runtime (real wasm) |
| `fuzz` | differential fuzzing of the reference interpreter against the real VM (2,000 seeds) |
| `browser` | the three demos and the playground, driven in headless Chromium; loading, workers, CSP and drawing of the packages, in Chromium, Firefox and WebKit |
| `install` | the commands and the code of [quickstart.en.md](quickstart.en.md) and [cli.en.md](cli.en.md), run as written |
| `package` | for a version that has no tag yet: packs the three tarballs, writes the text of the Release, and checks them |

- **Differential fuzzing as a permanent CI job.** It generates random in-subset programs and, per
  tick, compares a reference interpreter (`fuzz/reference.js`, which shares no code with the compiler)
  against the real wasm VM on state/trap/draw (both codegens, all `flattenChunk`; after a trap it
  rebuilds the VM to continue, like the host's `recover`). `FUZZ_START` is derived from the GitHub run
  number, so every run gets another **seed window** and coverage accumulates. On a mismatch it prints
  a reproducing seed.
- **Build determinism.** Every obfuscation layer is seed-driven and uses no ambient randomness. Given
  the same source, the same seeds and keys (`seed`, `layoutSeed`, `flattenSeed`, `hashSeed`, `keyB`,
  `nonce`) and the same options (such as `flattenChunk`), `compile()` returns a **byte-identical**
  module (the basis for reproducible builds). Each of the four seeds is random unless it is given.
  Tests compile programs that touch every obfuscation layer twice with pinned seeds and confirm byte
  identity, and also confirm that moving any one seed always changes the bytes (so the output is a
  function of the input, not fixed).
- **Shrink detection.** To prevent generation from shrinking to the happy path only, observed traps
  are tallied by kind (`trapCounts`) and a lower bound asserts that `div-by-zero`, `bad-global`, etc.
  keep firing often enough. The CI sweep also demands, with `FUZZ_MIN_OK`, that at least 40% of the
  compared ticks run to completion.
- **Coverage of firing every trap kind.** Rust tests construct the minimal malformed module/code that
  reliably fires each trap, confirming that the VM actually returns it, not merely that the name
  exists in the classification.

## Distribution

`@ts2vault/vite` ships the plain VM wasm **bundled in the package**. At pack time
`scripts/copy-wasm.mjs` copies the crate's build output (`crates/.../release/ts2vault_vm.wasm`) into
the package's `wasm/` (included in `files`, run via `prepack`/`pretest`; the copy itself is gitignored
as a build artifact), and the plugin resolves this bundled wasm **relative to `import.meta.url`** by
default (`wasm:"plain"`). This way it does not depend on the app's cwd or a crate checkout, and
installing `@ts2vault/vite` alone (`npm install @ts2vault/vite` once published; a tarball or
workspace for now) makes the VM work out of the box. Inside the monorepo it uses the crate build
instead when the bundled copy is not there yet or cannot open modules encrypted with the build's
`keyB` (see [security.en.md](security.en.md) §5). So that the bundled VM and the compiler never come
from different releases, `@ts2vault/vite` depends on exactly its own version of `@ts2vault/compiler`.
`obfuscated` is a crate/Docker artifact that is not distributed, so it uses the crate path (or an
explicit `wasmPath`).

## Type definitions

The three public packages ship hand-written `.d.ts` files and make each `exports` entry in
`package.json` conditional (`{ "types": ..., "import": ... }`) so TypeScript consumers get real types.
The declarations are hand-maintained 1:1 with `src` (`.js`), not generated. Only the boundary is
typed; internals like AST/IR/codegen/flattening are not exposed.

- `@ts2vault/compiler` (`.`) → `types/index.d.ts`: `compile(source, opts?)`, `CompileOptions`,
  `CompileResult`, `CompileError`. Distinct from the language-subset ambient types
  `@ts2vault/compiler/ts2` (`types/ts2.d.ts`).
- `@ts2vault/runtime`: `.` → `index.d.ts` (`loadVm`, `VaultModule`, `classifyTrap`, `TRAP`/`TRAP_INFO`,
  `TrapClassification`/`TrapKind`/`Vm`); `./vue` and `./svelte` → their bindings; `./react` →
  `react.d.ts` (`useVault`/`useVaultCanvas` and
  their return types, `VaultLogic`, `VaultStats`; `react` is an optional peer, so types are checked
  against the dev dependency `@types/react`); `./backends` → `backends/index.d.ts` (`createBackend`,
  `Backend`, `DRAW`, `numberWidth`, `NUMBER_HEIGHT`); `./canvas` → `canvas.d.ts` (a compat shim).
- `@ts2vault/vite`: `.` → `src/index.d.ts` (default export `ts2vault(opts?)` returning a Vite
  `Plugin`, and `Ts2VaultOptions`); `./client` → `client.d.ts` (types of `?vault` imports).

Declaration validation lives in each package's test (`test/types.test.js`): it writes a realistic
consumer (`.ts`) and a `tsconfig` into a temp directory and type-checks with the bundled `tsc
--noEmit`. Deliberately wrong calls are lined up with `@ts-expect-error`, so the same run ensures both
that good usage passes **and** that misuse is rejected (i.e. the types have not collapsed to `any`).

## Developer experience: structured compile errors

The Vite plugin's `load()` wraps `compile()` in try/catch and maps a `CompileError` to the shape
Rollup/Vite reads (`message`, `id`, `loc.{file,line,column}`, `frame`), throwing it with
`this.error(obj)`. This surfaces **file:line:column plus a caret code frame** in the error overlay,
clickable to jump to the spot. Errors introduced during HMR go through the same path. A non-
`CompileError` does not fabricate a position and surfaces with just the message and file id. The
output for valid `.ts2` is unchanged.

## Developer experience: source positions for runtime traps (M36, M37)

The compiler returns a **table from code offsets to source positions** (`compile().srcMap`, an array
of `{pc, line, col}`, 1-based, ascending by `pc`) next to the module. The module bytes are the same
with and without it. When a tick traps, the VM exports the offset of the faulting instruction through
`j()`, and the runtime looks it up in the table given to `VaultModule.create()`. The bindings then put
`pc`, `line`, `col` and a printable `frame` on the trap they pass to `onTrap`.

The Vite plugin emits the table as the `srcMap` export of a `?vault` module:

- **In dev** each entry also carries the text of its source line, and the bindings print the line with
  a caret to `console.error`. The module also exports `file`, the path of the `.ts2` from the project
  root, which the bindings put into `frame`.
- **In a production build** the table is empty, because it tells code that came from the source apart
  from decoys and filler ([security.en.md](security.en.md) §7). A trap then has its name and `pc` but
  no line, and `frame` is one line with the name. `ts2vault({ srcMap: true })` puts the positions in,
  never the source text.

## Performance: steps per tick (M38)

The VM counts the instructions it executed in the last tick and exports the count as `k()`
(`VaultModule.lastTickSteps`). It is deterministic and independent of the machine, so the cost of each
layer can be compared: `node packages/compiler/bench/steps.mjs` prints it per program and layer.

A dummy op or a fused operation costs time every time it runs. Weaving and fusion therefore apply their
full rate to code that runs once per tick, divide it by n in a function called from n places, and use
**an eighth of it** in loops, in functions that a loop calls, and in recursion. They do not leave loops
free of them, which would itself be a hint.

What counts is the loops of the source. Flattening turns every program into a dispatcher loop, so the
emitted code cannot tell; the flattener passes on how often each instruction can run (`runs`). The
dispatcher itself does get the low rate. In a `flatten: false` build the straight-line generator does the
same: it finds the loops in its own code (`loopBodyMask`: every span closed by a backward jump) and the
calls of each function in the call graph (`runsPerTick`).

At the full rate code takes two to three times the bytes it takes at the loop rate. A module that would
have more than about 32 KB of code gets a lower rate outside loops, down to the loop rate, so that
programs near the 64 KB limit still fit. How much obfuscation this gives, and what it costs, is
measured in
[design/deobf-cost-metric.en.md](design/deobf-cost-metric.en.md).

## Repository layout

```text
crates/ts2vault-vm/     the custom-ISA VM in Rust (built for wasm32)
packages/compiler/      TS subset → custom bytecode compiler
packages/runtime/       JS runtime (wasm load, linear-memory boundary, React hooks, drawing backends)
packages/vite-plugin/   @ts2vault/vite (.ts2 → encrypted bytecode, also serves the VM wasm)
examples/               demos (React / Vue / Svelte), the playground, and non-game recipes
scripts/                running the quickstart and the CLI page (test:install), preparing and checking a release
tools/                  in-house LLVM pass plugin + Docker (opt-in obfuscation of the VM itself)
docs/                   documentation
```

## Instruction-set overview

A stack machine on 32-bit integers. An instruction is one opcode byte, followed by its operands if
it has any. [bytecode.en.md](bytecode.en.md) is normative for all opcodes,
encoding, and layout. Key points:

- Values are i32 only. I/O goes through globals (state slots); the stack is internal to the VM.
- Physical opcodes are polymorphed per build by `layout_seed` and differ from the logical slots.
- Arithmetic wraps (`MUL` is 32-bit = `Math.imul`, shifts are `& 31`). `DIV`/`MOD` trap on a zero
  divisor.
- User functions use real call frames (`CALL`/`RET`/`LOADL`/`STOREL`). Output uses `EMIT` (a
  structured channel whose contents the VM does not interpret).
