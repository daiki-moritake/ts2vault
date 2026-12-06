//===- BogusControlFlow.cpp - opaque-predicate junk branches -------------===//
//
// For each eligible basic block, inserts a branch guarded by an *opaque
// predicate* — a condition that is always true at runtime but whose value a
// static analyzer cannot fold. The "false" edge targets a garbled clone of the
// block, so a decompiler sees extra blocks and conditional branches that never
// actually diverge. The runtime always takes the real path, so behavior is
// unchanged; only the recovered CFG gets noisier.
//
// Opaque predicate used:  for any 32-bit x,  (x*x) & 1  is 0 iff x is even and
// 1 iff x is odd — not constant. We instead use the classic always-true form
//     (y < 10) || (y*(y-1) % 2 == 0)
// where y*(y-1) is always even, so the right disjunct is always true; built
// from two global volatile-ish loads so LLVM can't constant-fold it. To keep
// things self-contained and wasm-friendly we synthesize the operand from the
// function's own state rather than globals, using a value LLVM treats as
// unknown (a freeze of an undef is foldable, so we read an incoming argument or
// a loaded alloca when available, else fall back to a module-level mutable
// global seeded once).
//
//===----------------------------------------------------------------------===//

#include "llvm/ADT/Hashing.h"
#include "llvm/ADT/SmallVector.h"
#include "llvm/IR/Constants.h"
#include "llvm/IR/Function.h"
#include "llvm/IR/GlobalVariable.h"
#include "llvm/IR/IRBuilder.h"
#include "llvm/IR/Instructions.h"
#include "llvm/IR/Module.h"
#include "llvm/Transforms/Utils/BasicBlockUtils.h"
#include "llvm/Transforms/Utils/Cloning.h"
#include "llvm/Transforms/Utils/ValueMapper.h"

#include "Ts2Vault.h"

using namespace llvm;

// --- seed -------------------------------------------------------------------
uint64_t ts2vault::obfSeed() {
  static uint64_t cached = 0;
  static bool init = false;
  if (!init) {
    init = true;
    if (const char *s = getenv("TS2VAULT_OBF_SEED"))
      cached = strtoull(s, nullptr, 0);
    if (!cached) cached = 0xC0FFEE1234567ULL;
  }
  return cached;
}

namespace {

// Get (or create) a module-level mutable i32 that LLVM must treat as unknown,
// used to build opaque predicates that survive constant folding. It's written
// once in a global ctor-free way: we just never prove its value statically.
GlobalVariable *opaqueGlobal(Module &M) {
  const char *Name = "ts2vault.opaque.x";
  if (auto *G = M.getNamedGlobal(Name)) return G;
  IntegerType *I32 = Type::getInt32Ty(M.getContext());
  auto *G = new GlobalVariable(M, I32, /*isConstant=*/false,
                               GlobalValue::InternalLinkage,
                               ConstantInt::get(I32, 0), Name);
  // Mark it so later optimization can't assume its contents.
  G->setExternallyInitialized(false);
  return G;
}

// Build an always-true i1: let x = load opaqueGlobal; then x*(x+1) is even, so
//   ((x*(x+1)) & 1) == 0  is always true, but depends on an unknown load.
Value *alwaysTrue(IRBuilder<> &B, Module &M) {
  IntegerType *I32 = Type::getInt32Ty(M.getContext());
  // A *volatile* load so LLVM may not fold it to the global's initializer and
  // then collapse the predicate; the value is opaque to the optimizer even
  // though at runtime it is simply 0.
  LoadInst *X = B.CreateLoad(I32, opaqueGlobal(M), "ts2.opq");
  X->setVolatile(true);
  Value *Xp1 = B.CreateAdd(X, ConstantInt::get(I32, 1));
  Value *Prod = B.CreateMul(X, Xp1);              // always even for any x
  Value *Lsb = B.CreateAnd(Prod, ConstantInt::get(I32, 1));
  return B.CreateICmpEQ(Lsb, ConstantInt::get(I32, 0)); // always true
}

} // namespace

PreservedAnalyses ts2vault::BogusControlFlowPass::run(Function &F,
                                                      FunctionAnalysisManager &) {
  if (!shouldObfuscate(F))
    return PreservedAnalyses::all();
  if (F.isDeclaration())
    return PreservedAnalyses::all();

  Module &M = *F.getParent();
  Rng rng(obfSeed() ^ (uint64_t)hash_value(F.getName()) ^ 0x5151515151515151ULL);
  unsigned prob = bogusProb() > 100 ? 100 : bogusProb();

  // Snapshot original blocks; don't process ones we create.
  SmallVector<BasicBlock *, 32> originals;
  for (BasicBlock &BB : F)
    originals.push_back(&BB);

  bool changed = false;
  for (BasicBlock *BB : originals) {
    // Only split blocks that have a non-terminator body and a simple
    // terminator; skip landing pads and the like.
    if (BB->isEHPad()) continue;
    // Need at least one real (non-PHI, non-debug, non-terminator) instruction
    // to sit in the split-off body; otherwise there is nothing to clone.
    bool hasBody = false;
    for (Instruction &I : *BB) {
      if (isa<PHINode>(&I) || I.isDebugOrPseudoInst() || I.isTerminator())
        continue;
      hasBody = true;
      break;
    }
    if (!hasBody) continue;
    if (!rng.chance(prob)) continue;

    // Split the block just before its terminator into: head -> body.
    Instruction *Term = BB->getTerminator();
    BasicBlock *Body = BB->splitBasicBlock(Term->getIterator(), "ts2.body");
    // `BB` now ends in an unconditional branch to Body. Replace it with a
    // conditional branch on an opaque-true predicate: true -> Body, false ->
    // a junk clone of Body.
    BB->getTerminator()->eraseFromParent();

    // Clone Body as the junk block. It will be unreachable at runtime.
    ValueToValueMapTy VM;
    BasicBlock *Junk = CloneBasicBlock(Body, VM, ".ts2junk", &F);
    // Remap any intra-clone references.
    for (Instruction &I : *Junk)
      RemapInstruction(&I, VM,
                       RF_NoModuleLevelChanges | RF_IgnoreMissingLocals);
    // The junk block's terminator may reference successors; make it simply
    // branch back into the real Body so even if reached it stays correct.
    Instruction *JT = Junk->getTerminator();
    JT->eraseFromParent();
    BranchInst::Create(Body, Junk);

    IRBuilder<> B(BB);
    Value *Cond = alwaysTrue(B, M); // always true
    B.CreateCondBr(Cond, Body, Junk);
    changed = true;
  }

  return changed ? PreservedAnalyses::none() : PreservedAnalyses::all();
}
