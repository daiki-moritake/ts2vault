//===- Flattening.cpp - control-flow flattening (OLLVM-style) -------------===//
//
// Rewrites a function so its original basic-block structure is replaced by a
// single dispatch loop: an i32 "state" variable in an alloca selects, via a
// switch, which original block runs next; each original block ends by storing
// the next state and branching back to the dispatcher. The reconstructed CFG
// is a star (dispatcher in the middle) instead of the readable original, so a
// decompiler can't recover the interpreter's real control flow by shape.
//
// This is the IR-stage sibling of the bytecode-level flattening we already do
// in the compiler. Here it hits the *interpreter itself* (the Rust VM compiled
// to wasm), thickening the Wasm wall.
//
// Correctness: we only flatten functions with a single-predecessor-safe shape
// after splitting the entry; blocks with PHI nodes are handled by demoting
// them to stack slots first (reg2mem-style) so no PHI crosses the dispatcher.
// Exception-handling / indirectbr / callbr blocks are left intact (we bail on
// such functions), which is fine for the VM.
//
//===----------------------------------------------------------------------===//

#include "llvm/ADT/DenseMap.h"
#include "llvm/ADT/Hashing.h"
#include "llvm/ADT/SmallVector.h"
#include "llvm/IR/BasicBlock.h"
#include "llvm/IR/Constants.h"
#include "llvm/IR/Function.h"
#include "llvm/IR/IRBuilder.h"
#include "llvm/IR/Instructions.h"
#include "llvm/Transforms/Utils/BasicBlockUtils.h"
#include "llvm/Transforms/Utils/Local.h"
#include "llvm/Support/raw_ostream.h"
#include "llvm/ADT/Twine.h"

#include "Ts2Vault.h"
#include <cstdlib>

using namespace llvm;

namespace {

// Demote every PHI and every register that is used outside its defining block
// to a stack slot, so that after we rewire control flow through the dispatcher
// no value needs to flow along edges we are about to delete.
void demoteToStack(Function &F) {
  // Collect PHIs.
  SmallVector<PHINode *, 32> phis;
  for (BasicBlock &BB : F)
    for (PHINode &P : BB.phis())
      phis.push_back(&P);
  for (PHINode *P : phis)
    DemotePHIToStack(P);

  // Demote cross-block register definitions.
  SmallVector<Instruction *, 64> regs;
  for (BasicBlock &BB : F)
    for (Instruction &I : BB)
      if (!I.isTerminator() && !isa<AllocaInst>(&I)) {
        for (User *U : I.users())
          if (auto *UI = dyn_cast<Instruction>(U))
            if (UI->getParent() != I.getParent()) {
              regs.push_back(&I);
              break;
            }
      }
  for (Instruction *I : regs)
    DemoteRegToStack(*I);
}

// Can we safely flatten this function?
bool flattenable(Function &F) {
  if (F.isDeclaration()) return false;
  for (BasicBlock &BB : F) {
    Instruction *T = BB.getTerminator();
    if (isa<IndirectBrInst>(T) || isa<CallBrInst>(T) || isa<InvokeInst>(T))
      return false; // leave exotic control flow alone
  }
  // Need at least a couple of blocks for flattening to mean anything.
  return F.size() > 1;
}

} // namespace

PreservedAnalyses ts2vault::FlatteningPass::run(Function &F,
                                                FunctionAnalysisManager &) {
  if (!shouldObfuscate(F))
    return PreservedAnalyses::all();
  if (!flattenable(F))
    return PreservedAnalyses::all();

  LLVMContext &Ctx = F.getContext();
  IntegerType *I32 = Type::getInt32Ty(Ctx);
  Rng rng(obfSeed() ^ (uint64_t)hash_value(F.getName()));

  if (getenv("TS2VAULT_OBF_DEBUG"))
    errs() << "[ts2vault] flatten " << F.getName() << " seed=0x"
           << Twine::utohexstr(obfSeed()) << " blocks=" << F.size() << "\n";

  // 1) Remove PHIs / cross-block regs so no value rides a deleted edge.
  demoteToStack(F);

  // 2) Split the entry so its (possibly conditional) terminator becomes an
  //    ordinary block we can route through the dispatcher.
  BasicBlock *Entry = &F.getEntryBlock();
  // Move any allocas stay in entry; split after them.
  BasicBlock::iterator ip = Entry->getFirstInsertionPt();
  // Ensure we split *after* the leading allocas so they remain in the entry
  // block (required by LLVM for static allocas).
  while (ip != Entry->end() && isa<AllocaInst>(&*ip))
    ++ip;
  if (ip == Entry->end()) return PreservedAnalyses::all();
  BasicBlock *First = Entry->splitBasicBlock(ip, "ts2.first");

  // 3) Collect the blocks to flatten: everything except the entry stub.
  SmallVector<BasicBlock *, 32> blocks;
  for (BasicBlock &BB : F)
    if (&BB != Entry)
      blocks.push_back(&BB);
  if (blocks.size() < 2) return PreservedAnalyses::all();

  // 4) Assign each block a scrambled i32 state id.
  SmallVector<uint32_t, 32> ids(blocks.size());
  for (size_t i = 0; i < blocks.size(); ++i) ids[i] = (uint32_t)rng.next();
  // Ensure uniqueness (collisions astronomically unlikely but be safe).
  for (size_t i = 0; i < ids.size(); ++i)
    for (size_t j = 0; j < i; ++j)
      if (ids[i] == ids[j]) { ids[i] ^= (uint32_t)(rng.next() | 1); j = (size_t)-1; }

  DenseMap<BasicBlock *, uint32_t> idOf;
  for (size_t i = 0; i < blocks.size(); ++i) idOf[blocks[i]] = ids[i];

  // 5) Build the state slot + dispatcher skeleton in the entry block.
  //    Create the alloca via IRBuilder at the entry's first insertion point
  //    (stable API across LLVM versions; keeps the alloca static in entry).
  IRBuilder<> AB(&*Entry->getFirstInsertionPt());
  AllocaInst *State = AB.CreateAlloca(I32, nullptr, "ts2.state");
  // entry stub currently branches to `First`; redirect it to store First's id
  // then jump to the dispatcher.
  IRBuilder<> EB(Entry->getTerminator());
  EB.CreateStore(EB.getInt32(idOf[First]), State);

  // Dispatcher block.
  BasicBlock *Disp = BasicBlock::Create(Ctx, "ts2.disp", &F, First);
  BasicBlock *Dflt = BasicBlock::Create(Ctx, "ts2.dflt", &F);

  // Rewire entry stub's terminator to jump to the dispatcher.
  Entry->getTerminator()->eraseFromParent();
  BranchInst::Create(Disp, Entry);

  // Dispatcher: load state, switch on it.
  IRBuilder<> DB(Disp);
  LoadInst *Cur = DB.CreateLoad(I32, State, "ts2.cur");
  SwitchInst *Sw = DB.CreateSwitch(Cur, Dflt, (unsigned)blocks.size());
  for (BasicBlock *BB : blocks)
    Sw->addCase(ConstantInt::get(I32, idOf[BB]), BB);

  // Default block: loop back to the dispatcher (unreachable in practice).
  BranchInst::Create(Disp, Dflt);

  // 6) Rewrite each original block's terminator to set the next state and
  //    branch back to the dispatcher instead of to successors directly.
  for (BasicBlock *BB : blocks) {
    Instruction *T = BB->getTerminator();

    if (auto *Br = dyn_cast<BranchInst>(T)) {
      if (Br->isUnconditional()) {
        BasicBlock *Succ = Br->getSuccessor(0);
        auto it = idOf.find(Succ);
        IRBuilder<> B(Br);
        if (it != idOf.end()) {
          B.CreateStore(B.getInt32(it->second), State);
          B.CreateBr(Disp);
          Br->eraseFromParent();
        }
        // else: successor is the entry stub or unknown; leave as-is.
      } else {
        // Conditional: pick next state with a select, then jump to dispatcher.
        BasicBlock *T0 = Br->getSuccessor(0);
        BasicBlock *T1 = Br->getSuccessor(1);
        auto i0 = idOf.find(T0), i1 = idOf.find(T1);
        if (i0 != idOf.end() && i1 != idOf.end()) {
          IRBuilder<> B(Br);
          Value *Next = B.CreateSelect(Br->getCondition(),
                                       B.getInt32(i0->second),
                                       B.getInt32(i1->second));
          B.CreateStore(Next, State);
          B.CreateBr(Disp);
          Br->eraseFromParent();
        }
      }
    }
    // `ret` / `unreachable` / `switch` are left intact: a function may return
    // from any state, and leaving ret in place ends the dispatch loop cleanly.
  }

  return PreservedAnalyses::none();
}
