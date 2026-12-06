//===- SubstituteInstr.cpp - equivalent-but-noisier instruction rewriting -===//
//
// Replaces simple integer arithmetic/logic with equivalent sequences that are
// semantically identical but syntactically noisier, so the decompiled IR no
// longer maps one-to-one onto readable `+`, `-`, `^`, `&`, `|`. All rewrites
// are pure identities over fixed-width two's-complement integers, so behavior
// is unchanged on every input.
//
//   a + b  ->  a - (-b)
//   a - b  ->  a + (-b)
//   a ^ b  ->  (a | b) & ~(a & b)
//   a & b  ->  (a ^ ~b) ... no; we use  (~(~a | ~b))            (De Morgan)
//   a | b  ->  (~(~a & ~b))                                     (De Morgan)
//
//===----------------------------------------------------------------------===//

#include "llvm/ADT/SmallVector.h"
#include "llvm/IR/Function.h"
#include "llvm/IR/IRBuilder.h"
#include "llvm/IR/InstIterator.h"
#include "llvm/IR/Instructions.h"

#include "Ts2Vault.h"

using namespace llvm;

namespace {

// Rewrite one BinaryOperator into an equivalent sequence. Returns the new value
// (already inserted before I) or nullptr if we don't handle this opcode.
Value *substitute(BinaryOperator *BO, IRBuilder<> &B) {
  Value *A = BO->getOperand(0);
  Value *C = BO->getOperand(1);
  switch (BO->getOpcode()) {
  case Instruction::Add: // a + b -> a - (-b)
    return B.CreateSub(A, B.CreateNeg(C));
  case Instruction::Sub: // a - b -> a + (-b)
    return B.CreateAdd(A, B.CreateNeg(C));
  case Instruction::Xor: { // a ^ b -> (a | b) & ~(a & b)
    Value *Or = B.CreateOr(A, C);
    Value *AndN = B.CreateNot(B.CreateAnd(A, C));
    return B.CreateAnd(Or, AndN);
  }
  case Instruction::And: // a & b -> ~(~a | ~b)
    return B.CreateNot(B.CreateOr(B.CreateNot(A), B.CreateNot(C)));
  case Instruction::Or: // a | b -> ~(~a & ~b)
    return B.CreateNot(B.CreateAnd(B.CreateNot(A), B.CreateNot(C)));
  default:
    return nullptr;
  }
}

} // namespace

PreservedAnalyses ts2vault::SubstitutePass::run(Function &F,
                                                FunctionAnalysisManager &) {
  if (!shouldObfuscate(F))
    return PreservedAnalyses::all();

  unsigned rounds = subLevel() > 0 ? subLevel() : 1;
  bool changed = false;

  for (unsigned r = 0; r < rounds; ++r) {
    // Snapshot candidate instructions first: we insert new ones as we go.
    SmallVector<BinaryOperator *, 64> work;
    for (Instruction &I : instructions(F))
      if (auto *BO = dyn_cast<BinaryOperator>(&I))
        if (BO->getType()->isIntegerTy())
          work.push_back(BO);

    for (BinaryOperator *BO : work) {
      IRBuilder<> B(BO);
      if (Value *Rep = substitute(BO, B)) {
        BO->replaceAllUsesWith(Rep);
        BO->eraseFromParent();
        changed = true;
      }
    }
  }

  return changed ? PreservedAnalyses::none() : PreservedAnalyses::all();
}
