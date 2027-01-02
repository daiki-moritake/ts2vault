# ts2vault

[![CI](https://github.com/daiki-moritake/ts2vault/actions/workflows/ci.yml/badge.svg)](https://github.com/daiki-moritake/ts2vault/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Protect the skill and the work of the people who make things.** ts2vault protects the logic
you came up with, and keeps it correct while it does.

🎮 **[Try it in your browser (playground)](https://daiki-moritake.github.io/ts2vault/)** —
no install. Write `.ts2`, compile and run it live, and inspect the obfuscated
bytecode (Japanese / English toggle; locally, `npm run playground`).

**A client-side logic-protection toolchain that mechanically checks its
obfuscation did not break your logic.** It seals the integer logic you want to
protect inside an encrypted custom bytecode + a homegrown wasm VM. This repository's CI
checks that obfuscation does not change what the code computes, by comparing it with a
separately written implementation and by using an SMT solver. It also measures how much
obfuscation was added. It fails if a result differs or if that amount drops.

Write the logic you want to protect in a subset of TypeScript (`.ts2`). It compiles to a
custom bytecode that is encrypted, polymorphized, and control-flow-flattened, and a custom
wasm VM runs it. **It has 32-bit integers and booleans only.** You cannot pass in existing JS or
TS as it is: the part you want to protect has to be rewritten in `.ts2`.

A production build does not contain the `.ts2` source (the dev server does send source lines, to
show errors). The rest of your app's JS, the VM's `.wasm`, the names of the state variables, and
the input and output values stay visible in devtools.

> **Why check it.** Every obfuscator makes code harder to read, but you
> normally cannot tell whether it quietly broke your logic. ts2vault compares the
> results with an implementation written separately from the compiler (testing). It also uses
> an SMT solver (a tool that checks a formula for every possible input) to prove that
> obfuscating additions, subtractions, multiplications, bit operations and shifts does not
> change their value. Division, branches and loops are not covered by the proof, only by the
> tests. Obfuscation **raises the cost of analysis; it does not make analysis impossible**, and
> logic that can live on a server belongs on the server ([threat model](docs/security.en.md),
> [comparison with other tools](docs/concepts.en.md#how-it-compares-honestly)).

---

> **Not just for games.** The target is any client-side computation you want to
> keep but not expose — license checks, anti-cheat, scoring logic, pricing rules,
> and so on. Games (physics, collision, state transitions) are one representative
> application, and a working demo ships with the repo. It is for web apps, games,
> desktop apps (Electron, etc.), and WebViews inside native apps. Browser
> extensions submitted to a store are out of scope (the stores ban obfuscated code).
> → [docs/concepts.en.md](docs/concepts.en.md) (what it solves, use cases, limits)

---

## 🔬 The measurement trilogy — obfuscation measured & checked, not asserted

Every obfuscator makes code harder to read. But **how do you know it didn't
quietly break your logic?** Answering that first is the heart of ts2vault. It
also measures, on programs in this repository, how much obfuscation a default build
contains. This repository's CI fails if either answer gets worse.

ts2vault **checks that its obfuscation did not break the logic, with a differential fuzzer
(testing) and the Z3 SMT solver (proofs for some operations).** This is the project's core
value. The checks are development tools of this repository; the packages do not contain them. To
check your own `.ts2`, run `npm run certify -- --file mine.ts2` in the repository. The
differential test runs on your file; the SMT proof covers the same 24 small calculations
whatever the file.

| | Question | How it answers |
| --- | --- | --- |
| **① De-obfuscation cost** | How much is there to strip? | Builds nine real programs with the default options and counts VM instructions: handler fusion (FUSE) and dummy ops make a module **2.3× on average** as long as without them. CI fails if that drops. It is an amount of code, not a measure of difficulty |
| **② Protection report** | What was applied? | Per-module tally of the obfuscation that fired (MBA substitutions, FUSE fusions, const splits, plaintext immediates = 0). A **byte-identical side channel** |
| **③ Equivalence certificate** | Did it break the logic? | **Differential testing** (an AST interpreter written separately from the compiler vs the real VM, N seeds) + **SMT** (for 24 one-operation calculations, proves over all inputs that obfuscation keeps the value; no division) |

Certificate ③ reproduces verbatim from one command on your machine (this is the real
full output, not an excerpt; only the last paragraph has line breaks added):

```console
$ npm run build:vm        # first time only (builds the VM to wasm32)
$ npm run certify

ts2vault equivalence certificate — PASS

[1] DIFFERENTIAL (independent oracle vs shipped VM) — PASS
      oracle           : independent AST reference interpreter (fuzz/reference.js)
      config           : shipping (flatten on, fuse on)
      seeds agreed     : 10 / 10
      ticks compared   : 2400 (0 trapped & recovered)
      traps exercised  : none
      coverage floor   : 120 ok ticks/seed (low-coverage seeds: none)
      sensitivity      : PASS — planted-miscompile VM caught at tick 0

[2] SMT (arithmetic-obfuscation layers preserve value) — PASS
      domain           : straight-line pure-i32 arithmetic kernels, flatten off
      kernels proven   : 24 / 24 (floor: 24, skipped: 0)
      kernels tried    : ADD, SUB, MUL, BAND, BOR, BXOR, SHL, SHR

--- honest limit ---
Limits (honest, per docs/security.md §7): the SMT half PROVES equivalence only for
straight-line pure-i32 arithmetic kernels (no div/mod, comparisons, control flow,
calls, locals, draw or state) and only for a flatten-off compile — it does NOT cover
the shipped flattened module or the frontend lowering. The differential half is
TESTING, not proof: agreement over N seeds x T ticks samples the input/state space and
cannot prove the absence of a divergence on an input or branch it did not reach (ticks
too long to line up are reported as skipped). This certificate attests semantic
preservation to the extent tested/proven above; it does NOT claim the program is proven
equivalent, and it says nothing about resistance to dynamic instruction-level tracing.
```

**Honesty is the design.** Every tool states its limit — "dynamic tracing is not
prevented ([security.en.md](docs/security.en.md) §7)", "evidence (sampling), not
proof", "SMT proves emission ≡ emission, not the shipped module body". It never
prints a **made-up number** like a de-obfuscation cost in money or hours. Details →
[deobf-cost-metric](docs/design/deobf-cost-metric.en.md) (①),
[security.en.md §8/§9](docs/security.en.md) (①③),
[equivalence-cert](docs/design/equivalence-cert.en.md) (③).

## Is this a fit for you? (30-second check)

| A good fit ✅                                                 | Not a fit ❌                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------ |
| A compute core that **reduces to integer math** (checks, scoring, physics, rules) | Code whose main job is strings, crypto, or network I/O       |
| Logic that **must live on the client** but whose internals you don't want exposed | Logic you could put on the server (then put it on the server) |
| Sealing **part** of an app (just the core you want to protect) | Replacing a whole app wholesale                              |
| Raising the **cost** of static analysis and tampering         | Wanting a guarantee that it "can never be broken" (none exists) |

> Client-side protection is **one layer of defense in depth**, not a replacement
> for server-side enforcement. Use it as a layer that makes analysis expensive,
> not as your only line of defense.

日本語: **[README.md](README.md)**

## What you get

- **Logic secrecy** — formulas, thresholds, branches, and answer keys never ship in
  plaintext, and the instructions in linear memory are masked between ticks. While a
  tick runs they are not: someone who stops the VM in the middle of one sees them all
  ([what is and is not hidden](docs/security.en.md#4-tamper-detection)).
- **Tamper detection** — a self-verifying digest is embedded in the module and
  checked at load and every 240 ticks. Changed instructions are rejected unless the
  digest is rebuilt to match.
- **Key rotation** — a `nonce` can change the decryption key per build (off by default; per
  session it needs a server of your own that encrypts again). The `nonce` is in the bundle
  in plain text, so it is no protection once somebody knows the key of one module.
- **A type-safe input language** — `.ts2` is a real TypeScript subset. `Math.max(a, b)` and
  `Math.round(a * b / c)` are written as in TypeScript, and give the same number as long as
  it fits in an `i32`. Anything outside the subset becomes a compile error with line/column
  and a caret. In VS Code, [two small files](docs/language.en.md#editor-completion-setup)
  give you completion.
- **Obfuscation measured & checked** — strength is not argued in prose: the project
  counts what the obfuscation adds to a default build and guards it in CI (①),
  surfaces what was applied (②), and checks that it did not break the logic, by proof
  for some operations and by testing for the whole module (③). See the
  **🔬 measurement trilogy** above.
- **One plugin does the wiring** — `@ts2vault/vite` takes care of everything from
  compiling to serving the VM's wasm. The packages are not on npm yet, so you install them
  from the tarballs of a [Release](https://github.com/daiki-moritake/ts2vault/releases), or from
  tarballs you make from the repository ([quickstart.en.md](docs/quickstart.en.md), whose
  commands and code CI runs on every change).
- **Rust is for building the VM** — you need it to install from the repository, and to put
  a key of your own into the VM for production. Once you have a built VM, developing and
  building your app does not need it
  ([when exactly](docs/quickstart.en.md#0-what-you-need)).

## Try it on your machine

You need **Node.js 20 or newer** and **Rust** ([rustup](https://rustup.rs/)). To try it without
Rust, use the [playground](https://daiki-moritake.github.io/ts2vault/). To add ts2vault to an app
of your own, follow [quickstart.en.md](docs/quickstart.en.md).

```bash
git clone https://github.com/daiki-moritake/ts2vault.git
cd ts2vault
npm install          # install all dependencies
npm run build:vm     # build the VM to wasm32 (once, before the commands below)
npm run demo         # the working demo (open the URL it prints in a browser)
npm run playground   # write .ts2 in the browser, compile and run it live
npm test             # the Rust, compiler, plugin and runtime tests

# 🔬 the measurement trilogy, right now (= feel the project's core value)
npm run deobf-cost         # ① count what the obfuscation adds to a default build
npm run protection-report  # ② tally what this one compile obfuscated (no wasm/Z3 needed)
npm run certify            # ③ check that obfuscation didn't break the logic — equivalence certificate (needs build:vm)
```

> `certify`/`deobf-cost` use Z3 (a devDependency), and `certify` needs the VM wasm
> built (`build:vm`). All three are dev-only tools that never ship, and every output
> carries its honest limit (e.g. "dynamic tracing is not prevented"). Check your own
> source with `npm run certify -- --file mine.ts2`.

Write the logic you want to protect in `.ts2`. A top-level `let x: i32;` is a state slot, where the
app and the logic exchange values, and `tick()` is one run. A value you want to hide goes into a
`const`, not into a slot:

```ts
// src/logic/score.ts2
const ANSWER: i32 = 3776; // the answer; do not write it anywhere else

let guess: i32; // input: written by the app
let score: i32; // output: read by the app

function grade(g: i32): i32 {
  return g === ANSWER ? 100 : max(90 - abs(ANSWER - g), 0);
}

export function tick(): void {
  score = grade(guess);
}
```

Anything outside the subset (floats, strings, undeclared variables, …) is a **build error** that
names the line and the column:

```text
ts2vault: only integer literals are allowed (no floats); write `* 0.5` as `* 5 / 10`, inside Math.round() (line 12:25)

12 |   score = grade(guess * 0.5);
                             ^
```

## Documentation

| Document                                            | Contents                                                          |
| --------------------------------------------------- | ----------------------------------------------------------------- |
| [concepts.en.md](docs/concepts.en.md)               | What it solves, general use cases, limits, glossary               |
| [quickstart.en.md](docs/quickstart.en.md)           | From install to production build (React / Vue / Svelte / none)    |
| [getting-started.en.md](docs/getting-started.en.md) | Writing `.ts2`, build errors, plugin options, trap recovery       |
| [integration.en.md](docs/integration.en.md)         | Testing (Vitest), web workers, server settings such as CSP        |
| [cli.en.md](docs/cli.en.md)                         | Using it without Vite (Next.js, webpack, a server, …)             |
| [examples/recipes/](examples/recipes/README.en.md)  | 7 practical examples you can use as they are                      |
| [security.en.md](docs/security.en.md)               | Layered obfuscation, tamper detection, key rotation, threat model |
| [language.en.md](docs/language.en.md)               | `.ts2` language reference (source of truth for allowed syntax)    |
| [bytecode.en.md](docs/bytecode.en.md)               | Custom bytecode / VM specification                                |
| [architecture.en.md](docs/architecture.en.md)       | Internal structure (roles, pipeline, boundary)                    |
| [ci.en.md](docs/ci.en.md)                           | CI & headless execution (commands, env vars, fork CI)             |
| [ROADMAP.en.md](docs/ROADMAP.en.md)                 | What comes next, and the implementation history (milestones)      |
| [CHANGELOG.en.md](CHANGELOG.en.md)                  | Per-release changes (Keep a Changelog)                            |
| [design/](docs/design/)                             | Design notes (GO/NO-GO evaluations, rejection rationale)          |

Japanese versions are the plain `*.md` files (e.g. [concepts.md](docs/concepts.md)).

## Layout

```text
crates/ts2vault-vm/     custom-instruction-set VM (Rust → wasm32)
packages/compiler/      TS subset → custom bytecode (polymorphism + encryption)
packages/vite-plugin/   @ts2vault/vite — .ts2 → encrypted bytecode, auto-serves VM wasm
packages/runtime/       wasm loading / linear-memory boundary / framework integration
examples/demo-react/    Vite + React working demo (a game application of the toolchain)
examples/demo-vue/      Vite + Vue working demo (the same game via the official Vue binding)
examples/demo-svelte/   Vite + Svelte working demo (the same game via the official Svelte binding)
examples/playground/    in-browser playground: write .ts2, compile and run it live
examples/recipes/       7 non-game practical recipes (license, grading, rate limit, prices, …) + verify scripts
tools/                  in-house LLVM pass plugin + Docker (opt-in obfuscation of the VM itself)
docs/                   documentation
```

## Status

**Stable and tested, but pre-1.0 (not yet on npm).** 300+ compiler + 60+ Rust VM
tests pass, and CI differential-fuzzes the reference implementation against the
VM on every run. The browser tests of the packages run in Chromium, Firefox and WebKit
(the engine of Safari). The bytecode is currently at **v10**. It is usable in
production, but the public API may change before 1.0. See
[docs/ROADMAP.en.md](docs/ROADMAP.en.md).

The code and the documents are written together with AI (Claude). The reference
implementation behind the checks is separate code from the compiler, but not the work of a
different person or team. To show that the check can find a mistake, every `npm run certify`
also compares a VM whose results were altered on purpose, and has to reject it (CI's tests run
this too).

<details>
<summary>Implemented milestones (M1–M85)</summary>

VM, layered obfuscation, tamper detection, key rotation, the `.ts2` language,
CI with differential fuzzing, distribution, type definitions, DX. M36 resolves a
runtime trap to its `.ts2` line/col, M37 shows a source frame in dev, M38 makes
per-tick steps measurable and optimizes hot-loop obfuscation cost, M39 adds
public-release key hardening, M40 fixed-point arithmetic, M41 an in-browser
playground, M42 `const` array literals + porting diagnostics, M43 the
plaintext-free `hash()` reduction + a per-build keyed finalizer (M43-B), M44
Loki-style MBA hardening + number-theoretic opaque predicates (M44-B) and its
deep-dive (M44-C…H, up to a full-i32 SMT/Z3 proof), M45 handler semantic merging
`FUSE` (an opaque-keyed superoperator, bytecode v8), M46 i32 / fixed-point
helpers, M47 integer square root `isqrt` (bytecode v9), M48–M50 playground polish
(shareable links, static GitHub Pages deploy), and the **measurement trilogy**
(M53 de-obfuscation cost metric, M54 protection report, M55 equivalence
certificate) that turns obfuscation from asserted to measured & checked. Since then
the work has been about getting ready for a release: the `ts2vault compile` CLI for use
without Vite (M65), more recipes (M66), CI on GitHub-hosted runners and automatic
releases (M68–M71, M82), a more robust runtime and compiler (M72, M73), protection claims
that match what a default build really ships (M74), a quickstart that CI runs and
checks (M75), denser obfuscation by default (M76), and fixes for problems found in real
apps (M77, M78). Since the release: presets for the strength of the protection (M83), and
more of TypeScript's own notation, such as `Math.*` (M84, bytecode v10) and `boolean` (M85).

</details>

> Obfuscation raises the cost of static analysis; it does not make it impossible
> (dynamic tracing is still possible). Threat model: [docs/security.en.md](docs/security.en.md).
>
> 🔑 **Set `TS2VAULT_KEY_B` to your own secret before a public release.** The
> default `keyB` is in the source in the clear — public to anyone once the repo
> is published — so a production build left at the default has no split-key
> protection; a production build **fails closed** on the default (M39). On what
> publishing the source does and does not weaken, see
> [docs/security.en.md](docs/security.en.md) ("Does publishing the source weaken it?").

## Contributing & security

- Setup, tests, and the PR flow: [CONTRIBUTING.md](CONTRIBUTING.md).
- Code of conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Report vulnerabilities privately, not as a public issue — [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © daiki-moritake
