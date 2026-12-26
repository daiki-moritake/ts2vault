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
  Dockerfile           pinned LLVM 23.1.7 (Linux ARM64) + matching Rust nightly + Node 22
  build-obfuscated.sh  build the plugin, compile the obfuscated VM, run the tests on it
```

## Why Docker

The plugin must be built against the **same LLVM major.minor** that the loading
rustc embeds (LLVM's plugin ABI is version-specific). Our nightly rustc uses
**LLVM 23.1.x**, and there is no official macOS arm64 prebuilt for LLVM 23.1.7 —
only a Linux ARM64 one. Docker (native on an arm64 host, no emulation) gives a
toolchain that pins LLVM, takes the current Rust nightly (or the one you name), and
**asserts the versions match at image-build time**, failing loudly otherwise.

## Usage

```bash
# From the repo root, on an arm64 host. The tests need the npm packages.
npm ci

# One-time image build (~1.7GB LLVM download).
docker build --platform=linux/arm64 -t ts2vault-obf -f tools/docker/Dockerfile .

# Run the tests on a plain VM, then build the obfuscated VM (writes the wasm back
# into the mounted repo) and run the same tests on it.
docker run --rm -v "$PWD":/work ts2vault-obf /work/tools/docker/build-obfuscated.sh

# Per-build variance: a different seed yields different obfuscated output. The plain
# VM has already been checked, so skip that part.
docker run --rm -e TS2VAULT_OBF_SEED=0xDEADBEEF -e TS2VAULT_OBF_SKIP_BASELINE=1 \
  -v "$PWD":/work ts2vault-obf /work/tools/docker/build-obfuscated.sh
```

If the image build stops because the nightly's LLVM no longer matches, pick a dated
nightly that still ships LLVM 23.1.x: `--build-arg RUST_NIGHTLY=nightly-YYYY-MM-DD`.
`build-obfuscated.sh` uses whichever toolchain the image was built with.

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
| `TS2VAULT_OBF_SKIP_BASELINE` | `0` | `1` skips the run on the plain VM (read by the script, not the plugin) |

The seed is also threaded into `RUSTFLAGS` as an inert `--cfg` so that changing
only the seed invalidates cargo's build fingerprint and forces a real recompile
(an env var alone is not fingerprinted, so the obfuscation would otherwise be
cached and not vary).

The output wasm replaces
`crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm`,
which is exactly the artifact the tests load. The script runs two sets on it:

- the runtime suite, which loads modules and runs real ticks;
- the compiler's `memory.test.js`, which searches the VM's whole memory for decrypted
  code after loading, between ticks and after a trap. The passes also rewrite the code
  that wipes this memory, so the result on the plain VM does not carry over.

A green run shows that the obfuscated VM behaves as these tests expect. That is a test
result, not a proof that the passes preserve semantics.

## How it plugs into rustc

`build-obfuscated.sh` sets:

```
RUSTFLAGS="-Zllvm-plugins=<plugin.so> \
           -Cpasses=ts2vault-obfuscate \
           --cfg ts2vault_obf_seed=\"<seed>\" \
           -A unexpected_cfgs"
CARGO_PROFILE_RELEASE_LTO=false
```

`ts2vault-obfuscate` is a module-level pass that wraps the three function passes. The
tunables above reach the plugin through the environment. LTO is off because the LTO
stage would run LLVM's own clean-up passes again and could undo part of the work.

Only the VM crate is compiled this way; `std` is the stock prebuilt target, so
nothing but our interpreter is touched. The passes are gated on a marker
(`ts2vault-obf` fn attribute) or `TS2VAULT_OBF_FLATTEN_ALL`; since every function
in the VM crate is ours, we flatten all of them.

## CI validation

`.github/workflows/obfuscated.yml` runs this whole toolchain on a GitHub-hosted
arm64 runner (`ubuntu-24.04-arm`) **weekly and on demand** (`workflow_dispatch`),
not per PR, since the LLVM download alone is ~1.7GB. The runner starts empty, so
each run builds the image from scratch. The workflow then runs
`build-obfuscated.sh` (tests on a plain VM → plugin build → obfuscated VM → the same
tests again) and checks per-build variance with a second seed. A green run
is the regression guard that the plugin still builds against the pinned LLVM and
that the obfuscated VM still passes the tests.

The tests run on the plain VM first so that a failure can be placed. If the plain
VM fails, the environment, the nightly compiler or the VM itself is at fault. If only
the obfuscated one fails, the plugin is the only difference between the two builds.

The Dockerfile unpacks only the parts of LLVM the plugin needs. The full archive
takes 12GB, which does not fit the disk space a hosted runner guarantees.

## Relationship to the bytecode-level flattening

The compiler already flattens the **bytecode** (hiding the game *logic*'s flow;
see `packages/compiler/src/flatten.js`). This toolchain flattens the
**interpreter** (hiding the VM *implementation*). They are independent, seeded
separately, and their effects stack. See `docs/architecture.md`.

## Honest limitation

This raises the cost of **static** analysis. Dynamic tracing of the running
wasm is still possible. Obfuscation hardens; it does not make analysis
impossible.
