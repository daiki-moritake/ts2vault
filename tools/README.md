# tools/ — IR-stage interpreter obfuscation

This directory holds ts2vault's **own** LLVM obfuscation toolchain. It rewrites
the VM interpreter's LLVM IR (as rustc compiles the VM crate to wasm32) so the
decompiled `.wasm` no longer reveals the interpreter's real control flow. We do
**not** depend on any third-party OLLVM fork — the passes are implemented here
against stock LLVM, so we control the algorithms and the build end to end.

```
obfuscator-pass/     Our LLVM New-PassManager plugin (C++)
  CMakeLists.txt
  src/Ts2Vault.h
  src/Ts2VaultObfuscator.cpp   plugin registration + named passes
  src/Flattening.cpp           control-flow flattening (CFG -> switch dispatcher)
  src/BogusControlFlow.cpp     opaque-predicate junk branches
  src/SubstituteInstr.cpp      equivalent-but-noisier instruction rewriting
docker/
  Dockerfile           pinned LLVM 23.1.7 (Linux ARM64) + matching Rust nightly
  build-obfuscated.sh  build the plugin, compile the obfuscated VM, verify e2e
```

## Why Docker

The plugin must be built against the **same LLVM major.minor** that the loading
rustc embeds (LLVM's plugin ABI is version-specific). Our nightly rustc uses
**LLVM 23.1.x**, and there is no official macOS arm64 prebuilt for LLVM 23.1.7 —
only a Linux ARM64 one. Docker (native on an arm64 host, no emulation) gives a
reproducible toolchain that pins both sides and **asserts the versions match at
image-build time**, failing loudly otherwise.

## Usage

```bash
# From the repo root. One-time image build (~1.7GB LLVM download).
docker build --platform=linux/arm64 -t ts2vault-obf -f tools/docker/Dockerfile .

# Build the obfuscated VM (writes the wasm back into the mounted repo) and
# verify behavior is preserved by running the e2e suite against it.
docker run --rm -v "$PWD":/work ts2vault-obf /work/tools/docker/build-obfuscated.sh

# Per-build variance: a different seed yields different obfuscated output
# (verified: two seeds differ in ~54KB of ~58KB, both still pass e2e).
docker run --rm -e TS2VAULT_OBF_SEED=0xDEADBEEF -v "$PWD":/work \
  ts2vault-obf /work/tools/docker/build-obfuscated.sh
```

### Tunables (environment variables)

Passed via `docker run -e NAME=VALUE`. They are read by the plugin at
pass-run time (not via `-Cllvm-args`, which rustc's `--print` probe can't
parse before the plugin registers its options):

| Env var | Default | Meaning |
|---|---|---|
| `TS2VAULT_OBF_SEED` | fixed | per-build seed for id/layout scrambles |
| `TS2VAULT_OBF_FLATTEN_ALL` | `1` | obfuscate every function (the VM crate is all ours) |
| `TS2VAULT_OBF_BOGUS_PROB` | `70` | % of eligible blocks that get a bogus clone |
| `TS2VAULT_OBF_SUB_LEVEL` | `2` | instruction-substitution rounds |
| `TS2VAULT_OBF_DEBUG` | unset | if set, the plugin logs each function it flattens (seed, block count) to stderr |

The seed is also threaded into `RUSTFLAGS` as an inert `--cfg` so that changing
only the seed invalidates cargo's build fingerprint and forces a real recompile
(an env var alone is not fingerprinted, so the obfuscation would otherwise be
cached and not vary).

The output wasm replaces
`crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm`,
which is exactly the artifact the e2e suite loads — so a green e2e run on it is
proof that the IR obfuscation preserved semantics.

## How it plugs into rustc

`build-obfuscated.sh` sets:

```
RUSTFLAGS="-Zllvm-plugins=<plugin.so> \
           -Cpasses=ts2vault-substitute,ts2vault-bogus,ts2vault-flatten \
           -Cllvm-args=-ts2vault-flatten-all \
           -Cllvm-args=-ts2vault-bogus-prob=70 \
           -Cllvm-args=-ts2vault-sub-level=2 \
           -Cllvm-args=-ts2vault-obf-seed=<seed>"
```

Only the VM crate is compiled this way; `std` is the stock prebuilt target, so
nothing but our interpreter is touched. The passes are gated on a marker
(`ts2vault-obf` fn attribute) or the `-flatten-all` flag; since every function
in the VM crate is ours, we flatten all of them.

## CI validation

`.github/workflows/obfuscated.yml` runs this whole toolchain on a **self-hosted
Apple Silicon Mac** (labels `self-hosted, macOS, ARM64`) **weekly and on demand**
(`workflow_dispatch`) — not per PR, since the LLVM download alone is ~1.7GB. The
toolchain runs inside a `linux/arm64` Docker container (Docker Desktop's VM
executes it natively on Apple Silicon). It builds the image (the host's Docker
daemon keeps the LLVM layer across runs), runs `build-obfuscated.sh` (plugin
build → obfuscated VM → e2e), and checks per-build variance with a second seed.
A green run is the regression guard that the plugin still compiles against the
pinned LLVM and the obfuscation still preserves behavior.

Host setup:

1. **Docker Desktop must be installed and running** when the runner picks up
   the job — a macOS self-hosted runner does not provide Docker itself. The
   workflow's first step fails fast with a clear message if the daemon is down.
2. Register the runner on the Mac via GitHub's self-hosted runner setup
   (`Settings → Actions → Runners → New self-hosted runner`, macOS/arm64). The
   default labels `self-hosted, macOS, ARM64` already match `runs-on`.

The workflow has **no `pull_request` trigger** (only `schedule` +
`workflow_dispatch`), so a fork PR can never run code on the self-hosted
machine — only the repo's own branches via a maintainer-initiated run. Run the
runner in a dedicated/ephemeral environment where practical.

## Relationship to the bytecode-level flattening

The compiler already flattens the **bytecode** (hiding the game *logic*'s flow;
see `packages/compiler/src/flatten.js`). This toolchain flattens the
**interpreter** (hiding the VM *implementation*). They are independent, seeded
separately, and their effects stack. See `docs/architecture.md`.

## Honest limitation

This raises the cost of **static** analysis. Dynamic tracing of the running
wasm is still possible. Obfuscation hardens; it does not make analysis
impossible.
