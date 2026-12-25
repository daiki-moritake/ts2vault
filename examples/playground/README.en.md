# ts2vault playground

Write `.ts2` (the strict TypeScript subset) in the browser, **compile it live**
to encrypted custom bytecode, and run it on the Wasm VM. This is the only example
that compiles **in the browser at runtime** (the demos compile at build time via
the Vite plugin). It is vanilla JS, so it also serves as the reference for the
framework-agnostic API (`loadVm` + `VaultModule`).

日本語: **[README.md](README.md)**

## Run it

Build the VM wasm first (once), then start the dev server.

```bash
npm install          # at the repo root
npm run build:vm     # build the VM to wasm32
npm run playground   # http://localhost:5180
```

Production build + preview:

```bash
npm -w ts2vault-playground run build
npm -w ts2vault-playground run preview
```

## Deploy (GitHub Pages)

`.github/workflows/pages.yml` builds the playground and deploys it to GitHub
Pages on every push to `main` (fully static, no backend). A project site is
served from a sub-path (`https://<owner>.github.io/<repo>/`), so the Pages build
sets that sub-path as its base; the wasm fetch follows it via
`import.meta.env.BASE_URL`.

Reproduce the Pages build locally:

```bash
PLAYGROUND_BASE=/ts2vault/ npm -w ts2vault-playground run build:pages
```

> **Prerequisite:** enable Pages with **Source: GitHub Actions** (Settings →
> Pages). Pages on a private repo needs a paid plan; once the repo is public it
> works on the free tier. Until it is enabled, only the deploy step fails
> ("Pages not enabled") — nothing else is affected.

## What it does

- Write `.ts2` in the left editor (one-click to switch examples — calculation,
  state, drawing, built-ins, fixed-point helpers, and integer `isqrt`).
- **Compile & Run** compiles with the real compiler in the browser, loads the
  module into the VM, and runs ticks.
- **Run** tab: paints `draw()` output on a `<canvas>`; step frames with Tick / Loop.
- **Bytecode** tab: the shape of the shipped module (**encrypted**, bytes differ
  every compile, opcode permutation) plus sizes and the per-build seeds.
- **Protection** tab: a report of the obfuscation this one compile actually applied
  (MBA substitutions, FUSE fusions, const splits, plaintext immediates = 0 — the
  measurement trilogy's pillar ②). It renders the `result.report` the compiler
  returns as a build-side channel, so the emitted bytes are unchanged. It also states
  the honest limit ("dynamic tracing is not prevented") and never prints a de-obf
  cost in money or hours.
- **State** tab: every state slot (`let x: i32;`) read back live from the VM.
- Compile errors show with line, column, and a code frame.
- **Share link 🔗**: copies a link that carries the current source, gzip-compressed,
  in the URL fragment (after `#`, so it is never sent to a server). Opening the link
  restores that source — no backend, nothing leaked.

## How it works / notes

- The only external dependency of `@ts2vault/compiler` is `typescript`, and it
  uses no Node APIs, so it **runs in the browser as-is**. That does mean the
  bundle ships `typescript` (~1MB gzipped). That is fine for a dev tool and is
  unrelated to the size of the published library itself.
- The VM wasm is emitted as a static asset at build time and `fetch`ed at runtime.
- Language reference: [../../docs/language.en.md](../../docs/language.en.md);
  bytecode / VM: [../../docs/bytecode.en.md](../../docs/bytecode.en.md).
