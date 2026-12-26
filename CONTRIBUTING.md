# Contributing to ts2vault

Thanks for your interest. This document covers how to set up, build, test, and
propose changes. For what the project _is_ and how it is structured, start with
the [README](README.md) and [docs/architecture.md](docs/architecture.md).

## Prerequisites

- **Node.js ≥ 20** (the workspaces use ES modules and the built-in test runner).
- **Rust (stable)** with the `wasm32-unknown-unknown` target plus `clippy` and
  `rustfmt`. The toolchain is pinned in [`rust-toolchain.toml`](rust-toolchain.toml);
  with `rustup` installed, the target and components install automatically.

This is an npm **workspaces** monorepo; there is no separate bootstrap step
beyond `npm install` at the root.

```bash
git clone https://github.com/daiki-moritake/ts2vault.git
cd ts2vault
npm install
```

## Build & test

The VM is a Rust crate compiled to wasm; the compiler/runtime/plugin are JS.

```bash
npm test            # build the VM wasm, run Rust tests, then all JS suites
```

Finer-grained:

```bash
npm run build:vm        # compile the VM to wasm32 (needed before JS suites run)
npm run test:vm         # Rust unit tests (host target, via --manifest-path)
npm run test:compiler   # compiler suite
npm run test:runtime    # runtime suite
npm run test:plugin     # Vite plugin suite
npm run test:e2e        # real-browser end-to-end for the React demo (Playwright)
npm run test:e2e:all    # every E2E suite: React + Vue + Svelte demos + the playground
npm run test:install    # follow docs/quickstart and docs/cli word for word, both languages (Playwright)
npm run demo            # run the Vite + React demo locally
```

The JS-only suites need the VM wasm to already exist at
`crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm`
(run `npm run build:vm` once, or `npm test`, which does it first).

## Lint & format

CI checks these, so run them before opening a PR:

```bash
npm run lint        # prettier --check + eslint + rustfmt --check + clippy -D warnings
npm run format      # auto-fix JS/MJS formatting (prettier --write)
```

Rust is formatted with `cargo fmt` and must pass `clippy` with no warnings.

## Making a change

1. **Branch** from `main` (e.g. `feat/…`, `fix/…`, `docs/…`).
2. Keep the **bytecode VERSION** in mind: adding/removing/reordering VM opcodes,
   or changing the module wire format, is a version bump and must land in the VM
   crate **and** the JS compiler together (they are version-locked). Export-only
   additions to the VM (new wasm exports) do not bump the version.
3. **Add or update tests** for the behavior you change. The differential fuzzer
   (`packages/compiler/fuzz/`) compares a reference interpreter against the real
   VM and runs in CI — if you touch codegen, the assembler, or the VM, make sure
   it still agrees.
4. If you change `docs/quickstart.md` or `docs/cli.md`, change the English page
   (`docs/quickstart.en.md`, `docs/cli.en.md`) with it, and run `npm run test:install`.
   It follows the pages in both languages; the `<!-- smoke: … -->` comment above a code
   block says which step it is.
5. If users will notice the change, describe it under `[Unreleased]` in `CHANGELOG.md`
   (Japanese) and `CHANGELOG.en.md`. One language is enough; a maintainer adds the other.
   Leave the version numbers alone: merging a new version publishes a release
   ([docs/releasing.en.md](docs/releasing.en.md)).
6. Run `npm test` and `npm run lint` locally until green.
7. Open a PR against `main`. CI (`ci.yml`) runs the lint / test / fuzz / browser /
   install / package jobs on GitHub-hosted runners. All six should pass before the PR is merged.
   GitHub does not enforce this yet, so whoever merges has to check.

> **CI on fork PRs:** a PR from a fork gets the same six jobs as any other. On a
> first contribution, GitHub may hold the run until a maintainer approves it; a
> waiting run is not a failure.
>
> Running the suite in CI / headless / a container: see [docs/ci.md](docs/ci.md).

### Obfuscation changes

Obfuscation passes must be **value-preserving** and **seed-deterministic**. A new
or changed pass should:

- leave the computed result identical for all inputs (prove it with the
  differential fuzzer and, where applicable, a byte-identical / net-zero test),
- stay reproducible for a fixed seed (same source + seeds → same bytes),
- and keep the module bytes independent of diagnostics (e.g. the source map is
  never written into the module — see M36).

See [docs/security.md](docs/security.md) for the threat model each layer serves.

## Commit messages

This project uses [Conventional Commits](https://www.conventionalcommits.org/):

```
feat(runtime): resolve a trap's pc to its .ts2 source position (M36)
fix(compiler): …
docs(security): …
```

Common scopes: `vm`, `compiler`, `runtime`, `plugin` (or `vite`), `perf`, `dx`,
`docs`. Reference the milestone (e.g. `(M36)`) when the change belongs to one.

## Reporting bugs & security issues

- **Bugs / ideas:** open a GitHub issue (templates provided).
- **Security vulnerabilities:** do **not** open a public issue — see
  [SECURITY.md](SECURITY.md).
