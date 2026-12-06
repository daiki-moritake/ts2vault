//===- Ts2Vault.h - shared declarations for the obfuscation passes --------===//
#ifndef TS2VAULT_OBFUSCATOR_H
#define TS2VAULT_OBFUSCATOR_H

#include "llvm/IR/PassManager.h"

namespace ts2vault {

// Config, read from environment variables (see Ts2VaultObfuscator.cpp for why
// env vars rather than cl::opt / -Cllvm-args):
//   TS2VAULT_OBF_BOGUS_PROB   percent chance a block gets a bogus clone (def 70)
//   TS2VAULT_OBF_SUB_LEVEL    instruction-substitution rounds (def 2)
//   TS2VAULT_OBF_FLATTEN_ALL  obfuscate every function, not just marked (def 1)
//   TS2VAULT_OBF_SEED         per-build seed for the scrambles (def fixed)
unsigned bogusProb();
unsigned subLevel();
bool flattenAll();

// True if function F should be obfuscated (marked, or flattenAll() forces it).
bool shouldObfuscate(const llvm::Function &F);

// A tiny, deterministic PRNG so builds are reproducible given a seed. We key it
// off the function name + an env/arg seed so two builds differ but one build is
// stable. (Seed plumbing lives in each pass; this is the engine.)
class Rng {
  uint64_t s;

public:
  explicit Rng(uint64_t seed) : s(seed ? seed : 0x9E3779B97F4A7C15ULL) {}
  uint64_t next() {
    // splitmix64
    uint64_t z = (s += 0x9E3779B97F4A7C15ULL);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
    return z ^ (z >> 31);
  }
  unsigned pct() { return (unsigned)(next() % 100); }
  bool chance(unsigned p) { return pct() < p; }
};

// Control-flow flattening: turn a function's CFG into a single dispatch loop
// driven by a switch on a state variable (the classic OLLVM flattening).
struct FlatteningPass : llvm::PassInfoMixin<FlatteningPass> {
  llvm::PreservedAnalyses run(llvm::Function &F,
                              llvm::FunctionAnalysisManager &AM);
  static bool isRequired() { return true; }
};

// Bogus control flow: clone basic blocks behind opaque predicates that always
// take the real path at runtime but can't be resolved statically, so a
// decompiler sees twice the blocks and junk branches.
struct BogusControlFlowPass : llvm::PassInfoMixin<BogusControlFlowPass> {
  llvm::PreservedAnalyses run(llvm::Function &F,
                              llvm::FunctionAnalysisManager &AM);
  static bool isRequired() { return true; }
};

// Instruction substitution: replace simple arithmetic/logic with equivalent
// but noisier instruction sequences (a+b -> a-(-b), a^b -> (a|b)&~(a&b), ...).
struct SubstitutePass : llvm::PassInfoMixin<SubstitutePass> {
  llvm::PreservedAnalyses run(llvm::Function &F,
                              llvm::FunctionAnalysisManager &AM);
  static bool isRequired() { return true; }
};

// Seed read once from the TS2VAULT_OBF_SEED env var (0 -> a fixed default).
uint64_t obfSeed();

} // namespace ts2vault

#endif // TS2VAULT_OBFUSCATOR_H
