//===- Ts2VaultObfuscator.cpp - ts2vault's own LLVM obfuscation plugin ----===//
//
// A from-scratch New-PassManager plugin that thickens the "Wasm wall": it
// rewrites the VM interpreter's own LLVM IR so that, after `.wasm` is
// decompiled, the interpreter dispatch and handlers no longer read as clean
// control flow. This is the OLLVM-style protection done at the LLVM IR stage
// and fully in our control — we do not depend on any third-party obfuscator
// fork; the three passes here (control-flow flattening, bogus control flow,
// instruction substitution) are implemented ourselves against stock LLVM.
//
// Build this as a shared library against the SAME LLVM major/minor version
// that the loading rustc uses (see tools/docker). Load it with:
//   rustc -Zllvm-plugins=/path/libTs2VaultObfuscator.so \
//         -Cpasses='ts2vault-flatten,ts2vault-bogus,ts2vault-substitute'
//
// Each pass is gated on a function attribute / name so we only obfuscate the
// VM interpreter, never every function LLVM happens to compile.
//
//===----------------------------------------------------------------------===//

#include "llvm/Passes/PassBuilder.h"
// NOTE: in LLVM 23 the plugin header lives under llvm/Plugins/, not llvm/Passes/.
#if __has_include("llvm/Plugins/PassPlugin.h")
#include "llvm/Plugins/PassPlugin.h"
#else
#include "llvm/Passes/PassPlugin.h"
#endif

#include "Ts2Vault.h"

#include <cstdlib>

using namespace llvm;

// Configuration is read from environment variables rather than LLVM cl::opt.
// rustc's lightweight `--print` probe parses -Cllvm-args before our plugin's
// cl::opt globals are necessarily registered, so passing tunables on the
// command line breaks the probe ("Unknown command line argument"). Env vars are
// read when the pass runs — no cl registration timing to fight — and they thread
// cleanly through `cargo`/`docker run -e`.
namespace {
unsigned envU(const char *name, unsigned dflt) {
  if (const char *s = getenv(name)) {
    char *end = nullptr;
    unsigned long v = strtoul(s, &end, 0);
    if (end != s) return (unsigned)v;
  }
  return dflt;
}
bool envB(const char *name, bool dflt) {
  if (const char *s = getenv(name))
    return !(s[0] == '0' && s[1] == '\0') && s[0] != '\0';
  return dflt;
}
} // namespace

namespace ts2vault {

unsigned bogusProb() { return envU("TS2VAULT_OBF_BOGUS_PROB", 70); }
unsigned subLevel() { return envU("TS2VAULT_OBF_SUB_LEVEL", 2); }
bool flattenAll() { return envB("TS2VAULT_OBF_FLATTEN_ALL", true); }

// A function is obfuscated when it carries our marker attribute, or always when
// flattenAll() is set (default true: the VM crate is entirely ours).
bool shouldObfuscate(const Function &F) {
  if (F.isDeclaration()) return false;
  if (flattenAll()) return true;
  return F.hasFnAttribute("ts2vault-obf");
}

} // namespace ts2vault

// -----------------------------------------------------------------------------
// Plugin registration (New Pass Manager).
// -----------------------------------------------------------------------------
llvm::PassPluginLibraryInfo getTs2VaultPluginInfo() {
  return {LLVM_PLUGIN_API_VERSION, "Ts2VaultObfuscator", LLVM_VERSION_STRING,
          [](PassBuilder &PB) {
            // Named passes usable from -Cpasses / -passes.
            PB.registerPipelineParsingCallback(
                [](StringRef Name, FunctionPassManager &FPM,
                   ArrayRef<PassBuilder::PipelineElement>) {
                  if (Name == "ts2vault-substitute") {
                    FPM.addPass(ts2vault::SubstitutePass());
                    return true;
                  }
                  if (Name == "ts2vault-bogus") {
                    FPM.addPass(ts2vault::BogusControlFlowPass());
                    return true;
                  }
                  if (Name == "ts2vault-flatten") {
                    FPM.addPass(ts2vault::FlatteningPass());
                    return true;
                  }
                  return false;
                });
            // Convenience: a single module pass that tags marked functions and
            // runs the whole obfuscation pipeline in a sensible order. Usable
            // as -passes=ts2vault-obfuscate.
            PB.registerPipelineParsingCallback(
                [](StringRef Name, ModulePassManager &MPM,
                   ArrayRef<PassBuilder::PipelineElement>) {
                  if (Name == "ts2vault-obfuscate") {
                    FunctionPassManager FPM;
                    FPM.addPass(ts2vault::SubstitutePass());
                    FPM.addPass(ts2vault::BogusControlFlowPass());
                    FPM.addPass(ts2vault::FlatteningPass());
                    MPM.addPass(createModuleToFunctionPassAdaptor(std::move(FPM)));
                    return true;
                  }
                  return false;
                });
          }};
}

// Must have DEFAULT visibility so the loader can dlsym it; the plugin is built
// with hidden visibility otherwise, which would hide this entry point and
// trigger "Plugin entry point not found".
extern "C" __attribute__((visibility("default"))) LLVM_ATTRIBUTE_WEAK
    ::llvm::PassPluginLibraryInfo
    llvmGetPassPluginInfo() {
  return getTs2VaultPluginInfo();
}
