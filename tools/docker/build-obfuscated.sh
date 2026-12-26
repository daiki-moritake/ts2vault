#!/usr/bin/env bash
# Build ts2vault's obfuscation plugin, compile the VM to wasm32 with the plugin
# loaded into rustc's LLVM, and run the runtime suite and the compiler's memory
# test against the result. Run INSIDE the ts2vault-obf container, after `npm ci` at
# the repo root on the host:
#
#   docker run --rm -v "$PWD":/work ts2vault-obf /work/tools/docker/build-obfuscated.sh
#
# Produces, under the mounted repo:
#   build/obf/libTs2VaultObfuscator.so          the pass plugin
#   crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm
#       (obfuscated: CFG-flattened + bogus control flow + substituted interpreter)
#
# Environment: TS2VAULT_OBF_SEED and the tunables below, plus
#   TS2VAULT_OBF_SKIP_BASELINE=1   skip step 1 (when it already passed for this tree)
set -euo pipefail

REPO=/work
PLUGIN_BUILD="$REPO/build/obf"
PLUGIN_SO="$PLUGIN_BUILD/libTs2VaultObfuscator.so"
CRATE="$REPO/crates/ts2vault-vm"
WASM="$CRATE/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm"
: "${TS2VAULT_OBF_SEED:=0}"   # 0 -> plugin's fixed default; set per build for variance
: "${TS2VAULT_OBF_SKIP_BASELINE:=0}"

# The image's default toolchain is the one the Dockerfile installed and checked
# against the prebuilt LLVM, whatever RUST_NIGHTLY it was built with. It has to be
# named: the repo's rust-toolchain.toml would otherwise select stable.
TOOLCHAIN="$(rustup default | awk '{print $1}')"

# --- Check the test environment before spending time on the build ------------
# Anything missing here would later look like a failing VM.
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "FATAL: this image has no Node 20 or later. Rebuild it from tools/docker/Dockerfile."
  exit 1
fi
# The packages the runtime and the compiler declare; the tests need both.
MISSING="$(cd "$REPO" && node -e '
  const { existsSync, readFileSync } = require("node:fs");
  const missing = new Set();
  for (const dir of ["packages/runtime", "packages/compiler"]) {
    const pkg = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"));
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }))
      if (!existsSync(`node_modules/${name}`) && !existsSync(`${dir}/node_modules/${name}`))
        missing.add(name);
  }
  console.log([...missing].join(" "));
')"
if [ -n "$MISSING" ]; then
  echo "FATAL: npm packages missing: $MISSING"
  echo "Run 'npm ci' at the repo root on the host first (not in packages/*)."
  exit 1
fi

# The runtime suite loads exactly $WASM and drives real ticks through it (branches,
# loops, traps, draw buffer, crypto/layout parity). The memory test then searches the
# VM's memory for decrypted code: the plugin rewrites the code that wipes it, and may
# spill values where the plain VM does not.
run_suite() {
  ( cd "$REPO/packages/runtime" && node --test ) &&
    ( cd "$REPO/packages/compiler" && node --test test/memory.test.js )
}

# Both builds use the same compiler and turn LTO off, so the plugin is the only
# difference between them. (Why no LTO: our passes are appended to each codegen
# unit's pipeline, and we do NOT want the fat-LTO link stage re-running
# SimplifyCFG/InstCombine and undoing the bogus branches / substitutions. The
# normal, non-obfuscated build keeps lto=true for size.)
build_vm() {
  ( cd "$CRATE" && RUSTFLAGS="$1" CARGO_PROFILE_RELEASE_LTO=false \
      cargo "+$TOOLCHAIN" build --release --target wasm32-unknown-unknown )
  test -f "$WASM" || { echo "FATAL: wasm not produced"; exit 1; }
  echo "   wasm size: $(wc -c < "$WASM") bytes"
}

if [ "$TS2VAULT_OBF_SKIP_BASELINE" = 1 ]; then
  echo "== 1/4  Baseline skipped (TS2VAULT_OBF_SKIP_BASELINE=1) =="
else
  # Without this, a failure in step 4 could equally come from the environment, the
  # nightly compiler or a bug the plain VM has too.
  echo "== 1/4  Baseline: the plain VM, same compiler, no plugin ($TOOLCHAIN) =="
  build_vm ""
  run_suite || {
    echo "FATAL: the tests fail on the PLAIN VM built in this container."
    echo "The obfuscation was not involved. Fix this first."
    exit 1
  }
fi

echo "== 2/4  Build the LLVM pass plugin (LLVM $(llvm-config --version)) =="
cmake -G Ninja -S "$REPO/tools/obfuscator-pass" -B "$PLUGIN_BUILD" \
  -DLLVM_DIR="${LLVM_DIR:-$(llvm-config --cmakedir)}" \
  -DCMAKE_BUILD_TYPE=Release
cmake --build "$PLUGIN_BUILD"
test -f "$PLUGIN_SO" || { echo "FATAL: plugin .so not produced"; exit 1; }
echo "   -> $PLUGIN_SO"

echo "== 3/4  Compile the VM to wasm32 with the plugin loaded =="
# -Zllvm-plugins loads our .so; -Cpasses appends our named passes to the
# optimization pipeline. Our passes apply to the VM crate's own codegen units;
# std is already built for the target, so we do NOT use -Z build-std (nothing to
# obfuscate there, and it avoids recompiling the world through the plugin). The
# compiler-side flattener works on bytecode and is independent of this one.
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
build_vm "\
-Zllvm-plugins=$PLUGIN_SO \
-Cpasses=ts2vault-obfuscate \
--cfg ts2vault_obf_seed=\"${TS2VAULT_OBF_SEED}\" \
-A unexpected_cfgs"

echo "== 4/4  Run the tests against the obfuscated VM =="
if run_suite; then
  echo "   PASS: the tests pass on the obfuscated VM"
elif [ "$TS2VAULT_OBF_SKIP_BASELINE" = 1 ]; then
  echo "FATAL: the tests fail on the obfuscated VM (seed $TS2VAULT_OBF_SEED)."
  echo "The cause is not known from this run, because the baseline was skipped. Run again"
  echo "without TS2VAULT_OBF_SKIP_BASELINE to see whether the plain VM fails too."
  exit 1
else
  echo "FATAL: the tests fail on the obfuscated VM (seed $TS2VAULT_OBF_SEED)"
  echo "but passed on the plain VM from the same compiler (step 1). The plugin is the only"
  echo "difference between the two builds, so look there first."
  exit 1
fi
echo "DONE. Obfuscated VM at: $WASM"
