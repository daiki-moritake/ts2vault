#!/usr/bin/env bash
# Build ts2vault's obfuscation plugin, then compile the VM to wasm32 with the
# plugin loaded into rustc's LLVM. Run INSIDE the ts2vault-obf container:
#
#   docker run --rm -v "$PWD":/work ts2vault-obf /work/tools/docker/build-obfuscated.sh
#
# Produces, under the mounted repo:
#   build/obf/libTs2VaultObfuscator.so          the pass plugin
#   crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm
#       (obfuscated: CFG-flattened + bogus control flow + substituted interpreter)
set -euo pipefail

REPO=/work
PLUGIN_BUILD="$REPO/build/obf"
PLUGIN_SO="$PLUGIN_BUILD/libTs2VaultObfuscator.so"
: "${TS2VAULT_OBF_SEED:=0}"   # 0 -> plugin's fixed default; set per build for variance

echo "== 1/3  Build the LLVM pass plugin (LLVM $(llvm-config --version)) =="
cmake -G Ninja -S "$REPO/tools/obfuscator-pass" -B "$PLUGIN_BUILD" \
  -DLLVM_DIR="${LLVM_DIR:-$(llvm-config --cmakedir)}" \
  -DCMAKE_BUILD_TYPE=Release
cmake --build "$PLUGIN_BUILD"
test -f "$PLUGIN_SO" || { echo "FATAL: plugin .so not produced"; exit 1; }
echo "   -> $PLUGIN_SO"

echo "== 2/3  Compile the VM to wasm32 with the plugin loaded =="
# -Zllvm-plugins loads our .so; -Cpasses appends our named passes to the
# optimization pipeline. -Cllvm-args threads tunables (flatten the whole VM
# crate, since every function in it is ours) and the per-build seed.
#
# Our passes apply to the VM crate's own codegen units; std is already built for
# the target, so we do NOT use -Z build-std (nothing to obfuscate there, and it
# avoids recompiling the world through the plugin). The crate's release profile
# has `lto = true`; the plugin's named passes are appended to each CGU's
# pipeline and still run before the fat-LTO link, so the interpreter is
# obfuscated either way. We DISABLE the crate's own flatten step clash by not
# touching the compiler-side flattener (that is bytecode, independent).
cd "$REPO/crates/ts2vault-vm"
# Disable LTO for the obfuscated build: our passes are appended to each codegen
# unit's pipeline and we do NOT want the fat-LTO link stage re-running
# SimplifyCFG/InstCombine and undoing the bogus branches / substitutions.
# (The normal, non-obfuscated build keeps lto=true for size.)
#
# Tunables go through the ENVIRONMENT, not -Cllvm-args: rustc's lightweight
# `--print` probe parses -Cllvm-args before the plugin's cl::opts are
# registered, which fails the probe. The plugin reads these env vars at
# pass-run time instead.
export TS2VAULT_OBF_SEED
export TS2VAULT_OBF_FLATTEN_ALL="${TS2VAULT_OBF_FLATTEN_ALL:-1}"
export TS2VAULT_OBF_BOGUS_PROB="${TS2VAULT_OBF_BOGUS_PROB:-70}"
export TS2VAULT_OBF_SUB_LEVEL="${TS2VAULT_OBF_SUB_LEVEL:-2}"
# Use the single MODULE-level pass name. rustc's -Cpasses resolves names in a
# ModulePassManager context, so the individual function-pass names
# (ts2vault-flatten, ...) are not reachable there; ts2vault-obfuscate wraps all
# three in a module->function adaptor (see Ts2VaultObfuscator.cpp).
#
# The seed is read from the environment by the plugin, but an env var is NOT
# part of cargo's rebuild fingerprint — so changing only the seed would reuse
# the cached artifact. We thread the seed into RUSTFLAGS as an inert --cfg
# (which IS fingerprinted) so a new seed forces a recompile and the obfuscation
# actually varies per build.
RUSTFLAGS="\
-Zllvm-plugins=$PLUGIN_SO \
-Cpasses=ts2vault-obfuscate \
--cfg ts2vault_obf_seed=\"${TS2VAULT_OBF_SEED}\" \
-A unexpected_cfgs" \
CARGO_PROFILE_RELEASE_LTO=false \
  cargo +nightly build --release --target wasm32-unknown-unknown

WASM="$REPO/crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm"
test -f "$WASM" || { echo "FATAL: wasm not produced"; exit 1; }

echo "== 3/3  Verify the obfuscated VM is still correct =="
ls -l "$WASM"
echo "   wasm size: $(wc -c < "$WASM") bytes"
# The e2e suite loads exactly this wasm path and drives real ticks (damage,
# branches, loops, logical ops, draw buffer, crypto/layout parity). If the
# obfuscation changed behavior, these fail. Node ships in the image's apt? No —
# so this step is best-effort: run it only if node is present.
if command -v node >/dev/null 2>&1; then
  # The runtime e2e imports the compiler, which imports `typescript`. The image
  # ships node but not npm, so the deps are installed on the HOST before
  # `docker run` (the repo is bind-mounted, so node_modules shows up here). If
  # they're still missing — e.g. someone runs this script by hand — try to
  # install, but only when npm is actually available.
  if [ ! -d "$REPO/packages/compiler/node_modules/typescript" ]; then
    if command -v npm >/dev/null 2>&1; then
      echo "   installing compiler deps (typescript) for the e2e..."
      ( cd "$REPO/packages/compiler" && (npm ci --silent || npm install --silent) )
    else
      echo "   WARNING: packages/compiler deps missing and npm not available;"
      echo "   install them on the host first: (cd packages/compiler && npm ci)"
    fi
  fi
  echo "   running e2e against the obfuscated wasm..."
  ( cd "$REPO/packages/runtime" && node --test ) && \
    echo "   e2e PASS on obfuscated wasm (behavior preserved)" || \
    { echo "FATAL: e2e FAILED on obfuscated wasm — obfuscation changed behavior"; exit 1; }
else
  echo "   (node not in image; skip in-container e2e — run it on the host:"
  echo "     cd packages/runtime && node --test )"
fi
echo "DONE. Obfuscated VM at: $WASM"
