# CI & headless execution guide

A practical guide to running ts2vault's verification suite in **CI, containers,
and headless environments**. It covers what to run in what order so your machine
and CI agree, plus the prerequisites, environment variables, and pitfalls.

日本語: **[ci.md](ci.md)** / the contributor entry point is [../CONTRIBUTING.md](../CONTRIBUTING.md).

---

## 1. Two CI workflows

| Workflow | Runner | Trigger | Runs |
| --- | --- | --- | --- |
| **`ci.yml`** (primary) | **self-hosted** (Apple Silicon Mac) | push / PRs from a branch **in this repo** | gate → lint / test / **fuzz (2000 seeds)** / **browser e2e** |
| **`ci-public.yml`** (public / forks) | **GitHub-hosted ubuntu** | push / **all PRs (incl. forks)** | test / lint / **fuzz smoke (200 seeds)** |

- **Why two?** `ci.yml` runs on our own machine, so for safety it runs **nothing
  on a fork PR** (a fork must never execute code on our host). That would leave
  outside contributors with no feedback, so `ci-public.yml` runs the
  deterministic suite on GitHub-hosted runners (free for public repos) to give
  forks a green/red signal.
- `ci-public.yml` reads **no secrets**: `permissions: contents: read` only, and
  `pull_request` (not `pull_request_target`), so fork code runs unprivileged.
- The heavy **2000-seed fuzz** and **browser e2e** stay on the self-hosted side
  (`ci.yml`). Public CI is a fast gate anyone can reproduce with `npm test`, not
  a replacement for the primary CI.
- The heavy LLVM-pass validation (`obfuscated.yml`) runs **weekly + on demand
  only**, never on PRs.

---

## 2. Reproduce the whole thing (shortest path)

What CI sees is reproducible locally / in a container with the same commands.

```bash
# Prereqs: Node.js >= 20, Rust (stable) + the wasm32-unknown-unknown target
#          (with rustup, the target/clippy/rustfmt install automatically)

npm install          # set up the workspaces (once, at the root)
npm run build:vm     # build the VM to wasm32 (required before the JS suites)
npm test             # build:vm -> Rust tests -> JS suites (compiler/plugin/runtime)
npm run lint         # prettier --check + eslint + rustfmt --check + clippy -D warnings
```

`npm test` runs `build:vm` first. To run pieces individually, see §4.

---

## 3. Prerequisites and environment variables

### Tools

- **Node.js >= 20** (the workspaces use ESM + the built-in test runner `node --test`).
- **Rust (stable)** with the **`wasm32-unknown-unknown`** target (+ `clippy` / `rustfmt`).
  With `rustup` the target/components install automatically (same as
  `dtolnay/rust-toolchain@stable`).
- For browser e2e, **Playwright's Chromium** (`npx playwright install chromium`).

### The built VM wasm artifact

Runtime, e2e, fuzz, and the certificate (`certify`) load the built VM wasm
**from disk**:

```
crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm
```

This path is **gitignored** (not committed). On a clean clone it doesn't exist,
so always run `npm run build:vm` once before the JS suites. Running
`npm run certify` et al. without it stops early with a clear message from
`scripts/require-wasm.mjs`.

### `TS2VAULT_KEY_B` (split key) — do **NOT** set it in CI

- `TS2VAULT_KEY_B` overrides split-key B. Set it to your own secret **only for a
  production release** ([security.en.md](security.en.md)).
- **Leave it unset for CI, tests, and learning.** The default `keyB` makes the
  tests pass, and M39's fail-closed only trips on a **production build**, so
  ordinary CI is unaffected.
- A module built with a custom `keyB` cannot be decrypted by a default-built wasm
  (and vice versa). Setting it in CI just desyncs the default-built test assets
  and breaks things.

---

## 4. Individual commands cheat-sheet

```bash
# Build
npm run build:vm          # build the VM to wasm32

# Tests (the CI test job)
npm run test:vm           # Rust unit tests (host target, via --manifest-path)
npm run test:compiler     # compiler suite
npm run test:plugin       # Vite plugin suite
npm run test:runtime      # runtime (real-wasm e2e: proves JS and Rust agree byte-for-byte)
npm run test:js           # the three JS suites above together

# Lint (the CI lint job; must be green before a PR)
npm run lint              # prettier --check + eslint(0 warnings) + rustfmt --check + clippy -D warnings
npm run format            # auto-format JS/MJS with prettier --write

# Differential fuzzing (the CI fuzz job)
node packages/compiler/fuzz/run.mjs                 # default 400 seeds
FUZZ_COUNT=200 FUZZ_START=1 FUZZ_MIN_OK=0.4 \
  node packages/compiler/fuzz/run.mjs               # same as the public-CI smoke
#   on a mismatch it prints a reproducing seed -> node packages/compiler/fuzz/run.mjs 1 <seed>

# Browser e2e (the CI browser job; needs Playwright)
npm run test:e2e:all      # React + Vue + Svelte demos + the playground

# The measurement trilogy (verification reproducible in one command)
npm run certify           # equivalence certificate (independent-oracle differential + Z3 SMT). Needs build:vm
npm run deobf-cost        # de-obfuscation cost metric (expression node-count regression)
npm run protection-report # protection report (tally of applied obfuscation)
```

> **Rust test note:** `npm run test:vm` runs on the **host target** via
> `--manifest-path`. Running `cargo test` directly inside `crates/ts2vault-vm/`
> reports "0 tests" because `.cargo/config.toml` defaults the target to wasm32.
> Always use `npm run test:vm`.

---

## 5. Tuning the fuzzer (environment variables)

`packages/compiler/fuzz/run.mjs` is controlled by environment variables (CLI
args win):

| Variable | Default | Meaning |
| --- | --- | --- |
| `FUZZ_COUNT` | 400 | how many seeds to run (CLI arg 1 wins) |
| `FUZZ_START` | 1 | first seed (CLI arg 2 wins). The primary CI rotates the window by run number |
| `FUZZ_TICKS` | 150 | compared ticks per program |
| `FUZZ_MIN_OK` | (unset) | generator-shrink guard. **A ratio when < 1** (e.g. `0.4` = 40% of compared ticks), an absolute count when >= 1. Below it, exit 3 |

On a mismatch it prints the exact reproducing seed:
`node packages/compiler/fuzz/run.mjs 1 <seed>` re-runs just that one.

---

## 6. Contributing from a fork

- **`ci.yml` (self-hosted) does not run on fork PRs** (skipped for safety). This
  is expected, not a failure.
- Instead, **`ci-public.yml` (GitHub-hosted) does run on fork PRs** and attaches
  test / lint / fuzz-smoke results — get that green first.
- Also run `npm test` and `npm run lint` locally and paste the results in the PR;
  that smooths review until a maintainer re-runs the primary CI from a branch in
  this repo.

---

## 7. Common pitfalls

- **`npm run certify` fails with ENOENT** → VM wasm not built. Run `npm run build:vm` first.
- **`cargo test` reports "0 tests"** → the wasm32 default target. Use `npm run test:vm`.
- **Browser e2e fails with "no browser"** → `npx playwright install chromium`. On
  macOS self-hosted, don't use `--with-deps` (apt-based, Linux-only).
- **Tests break with a custom `TS2VAULT_KEY_B`** → leave it unset in CI/tests (§3).
- **Lint fails** → auto-fix with `npm run format` (JS) / `cargo fmt` (Rust), then
  re-run `npm run lint`.
