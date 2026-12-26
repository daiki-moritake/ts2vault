// Control-flow flattening generator.
//
// Thickens the "instruction-set wall": even after an analyst recovers the
// opcode encoding, the program no longer reads as a straight line with a few
// jumps. The statements are lowered to a control-flow graph of basic blocks,
// then emitted as a dispatcher loop driven by a state variable — the classic
// OLLVM flattening, done at the bytecode level and fully in our control (LLVM
// never sees it, so it can't be optimized away).
//
// No new VM opcodes are needed. The dispatcher keeps the current block's state
// id on the *bottom of the operand stack* for the whole tick; each block runs
// stack-balanced above it, then pushes the next state id and jumps back to the
// dispatcher. Block ids are seed-shuffled, so the id constants do not reveal
// the original order.
//
// Cost (M21). The dispatcher was a linear chain of `state == id` tests, and
// every statement was its own block, so a transition cost O(blocks) steps and
// a straight run of N statements O(N^2) — flattened ticks used 5-9x the steps
// of straight-line code and large ticks neared STEP_LIMIT. Now:
//   - the dispatcher is a seed-randomized binary search over the arm ids
//     (decoys included): O(log n) per transition. Split points and which half
//     is laid out first are random, so the layout still varies per seed;
//   - a block reached only by a plain goto from one predecessor is merged into
//     it, up to a random 1..`chunk` statements per block. Fragments stay
//     short, so recovering the order still means following the state machine;
//     `chunk: 1` keeps one statement per block (the pre-M21 shape).
//
// Every instruction also carries `runs`, at most how often one tick executes it
// (Infinity in a loop of the source, and in the dispatcher). The assembler weaves
// and fuses code that runs often more sparsely, and it cannot tell from the emitted
// stream: every arm jumps back to the dispatcher, so all of it looks like one loop.

import {
  emitExpr,
  emitLinearStmt,
  functionTable,
  resolveCalls,
  fnLabel,
  resolveLoop,
  peephole,
  bindSrcMarkers,
  runsPerTick,
} from "./codegen.js";

// Default max statements per merged block (M21); see mergeChains.
export const DEFAULT_CHUNK = 3;

/**
 * Flatten the whole program: the tick() body and every user function, each into
 * its own dispatcher loop with a seed-scrambled id space and emission order.
 * Functions get a fresh dispatcher per build, so the control-flow obfuscation
 * covers them too. Each function's frame (args/locals) lives below its own
 * dispatcher state id, so LOADL/STOREL (fp-relative) and flattening coexist:
 * the state id is pushed on top of the frame and the frame indices are unchanged.
 *
 * @param {{ stmts: any[], functions?: any[] }} program
 * @param {number} seed  flattening seed (u32); controls id + layout scramble
 * @param {{ chunk?: number }} [opts]  `chunk`: max statements merged into one
 *   block (>= 1; default DEFAULT_CHUNK)
 * @returns {Array} instruction list for the assembler, every entry with its `runs`
 */
export function flatten(program, seed, { chunk = DEFAULT_CHUNK } = {}) {
  if (!Number.isInteger(chunk) || chunk < 1)
    throw new Error(`flattenChunk must be an integer >= 1, got ${chunk}`);
  const rng = xorshift(seed >>> 0);
  const fnTable = functionTable(program);
  const instrs = [];
  const runs = runsPerTick(program);
  let labelSeq = 0;
  const fresh = (p) => `${p}${labelSeq++}`;

  // Flatten the tick() body: a dispatcher ending in HALT (the entry never RETs).
  // tick() has fp=0 and no CALL to reserve its frame, so we zero-fill its local
  // slots here, below the dispatcher state id.
  flattenBody(program.stmts, instrs, rng, fresh, {
    retOnFallthrough: false,
    reserveLocals: program.tickLocals || 0,
    chunk,
    runs: 1,
  });

  // Flatten each user function behind its own label. A function's dispatcher
  // falls through to a RET of 0 if an id is unmatched (mirrors codegen's
  // safety trailer) so a value is always returned. Its locals are already
  // reserved by the caller's CALL, so reserveLocals is 0 here.
  for (const fn of program.functions || []) {
    instrs.push({ label: fnLabel(fn.name), runs: runs.get(fn.name) });
    flattenBody(fn.stmts, instrs, rng, fresh, {
      retOnFallthrough: true,
      reserveLocals: 0,
      chunk,
      runs: runs.get(fn.name),
    });
  }

  resolveCalls(instrs, fnTable);
  return instrs;
}

// Flatten one statement list into `instrs` as a self-contained dispatcher loop.
// `retOnFallthrough`: when true, an unmatched dispatcher state returns 0 (for a
// function body); when false, it HALTs (for the tick entry).
function flattenBody(
  stmts,
  instrs,
  rng,
  fresh,
  { retOnFallthrough, reserveLocals = 0, chunk = DEFAULT_CHUNK, runs },
) {
  // Enclosing-loop targets for break/continue (innermost last).
  const loops = [];
  const blocks = []; // { index, id, code, term, runs }

  // A loop's own blocks (header, update, test) are created before the loop is
  // entered, or after it, so they pass `inLoop` themselves.
  function newBlock(inLoop = loops.some((l) => !l.breakOnly)) {
    const b = { index: blocks.length, code: [], term: null, runs: inLoop ? Infinity : runs };
    blocks.push(b);
    return b;
  }

  // Terminal block: HALT for tick, RET-0 for a function.
  const END = newBlock();
  END.term = retOnFallthrough ? { kind: "ret0" } : { kind: "halt" };

  function lowerSeq(seq, next) {
    let cont = next;
    for (let k = seq.length - 1; k >= 0; k--) cont = lowerStmt(seq[k], cont);
    return cont;
  }

  function lowerStmt(node, next) {
    switch (node.kind) {
      case "assign":
      case "local-store":
      case "store-index":
      case "emit":
      case "call-stmt": {
        const b = newBlock();
        emitLinearStmt(b.code, node);
        b.term = { kind: "goto", target: next };
        return b.index;
      }
      case "return": {
        // Evaluate the return value, then RET — control does not reach `next`.
        const b = newBlock();
        emitExpr(b.code, node.expr);
        b.term = { kind: "ret" };
        return b.index;
      }
      case "halt": {
        // `return;` in tick(): end the tick — control does not reach `next`.
        const b = newBlock();
        b.term = { kind: "halt" };
        return b.index;
      }
      case "break": {
        const target = resolveLoop(loops, node.label, "break");
        // An empty block that just jumps to the loop exit.
        const b = newBlock();
        b.term = { kind: "goto", target: target.brk };
        return b.index;
      }
      case "continue": {
        const target = resolveLoop(loops, node.label, "continue");
        const b = newBlock();
        b.term = { kind: "goto", target: target.cont };
        return b.index;
      }
      case "block":
        return lowerSeq(node.stmts, next);
      case "breakable": {
        // A switch with a mid-case `break` (M18): break -> next; not a
        // continue target (resolveLoop skips breakOnly entries for continue).
        loops.push({ brk: next, cont: null, label: undefined, breakOnly: true });
        const id = lowerStmt(node.body, next);
        loops.pop();
        return id;
      }
      case "if": {
        const thenId = lowerStmt(node.then, next);
        const elseId = node.els ? lowerStmt(node.els, next) : next;
        const b = newBlock();
        emitExpr(b.code, node.cond);
        b.term = { kind: "branch", nonzero: thenId, zero: elseId };
        return b.index;
      }
      case "while": {
        const header = newBlock(true);
        // continue -> header (re-test cond); break -> next.
        loops.push({ brk: next, cont: header.index, label: node.label });
        const bodyId = lowerStmt(node.body, header.index);
        loops.pop();
        emitExpr(header.code, node.cond);
        header.term = { kind: "branch", nonzero: bodyId, zero: next };
        return header.index;
      }
      case "dowhile": {
        // Body runs once, then a test block re-enters the body while cond holds.
        // continue -> the test block; break -> next. The body's fallthrough goes
        // to the test, and the test branches back to the body or out to `next`.
        const test = newBlock(true);
        loops.push({ brk: next, cont: test.index, label: node.label });
        const bodyId = lowerStmt(node.body, test.index);
        loops.pop();
        emitExpr(test.code, node.cond);
        test.term = { kind: "branch", nonzero: bodyId, zero: next };
        return bodyId;
      }
      case "for": {
        const header = newBlock(true);
        // The update block runs the increment then loops back to the header.
        // continue -> update block (so the update always runs); break -> next.
        const update = newBlock(true);
        if (node.update) emitLinearStmt(update.code, node.update);
        update.term = { kind: "goto", target: header.index };
        loops.push({ brk: next, cont: update.index, label: node.label });
        const bodyId = lowerStmt(node.body, update.index);
        loops.pop();
        emitExpr(header.code, node.cond);
        header.term = { kind: "branch", nonzero: bodyId, zero: next };
        return header.index;
      }
      default:
        throw new Error(`cannot flatten stmt kind: ${node.kind}`);
    }
  }

  const entry = lowerSeq(stmts, END.index);

  // Merge straight-line chains (M21), then work only with the live blocks.
  mergeChains(blocks, entry, chunk, rng);
  const live = blocks.filter((b) => !b.dead);

  // Peephole each real block's body (M22): fold constant sub-sequences and drop
  // redundant 0/1 normalization left by lowering, cutting the per-tick step
  // count. Only real bodies are touched — never the decoy arms or the dispatcher
  // emitted below — so the control-flow obfuscation is preserved. A block body
  // is self-contained and stack-balanced above fp, and the pass is stack-neutral
  // and label-safe, so the balance the dispatcher relies on is unchanged.
  // Bind M36 source markers per real block BEFORE peephole (same reason as the
  // straight-line path: peephole then sees a marker-free, byte-identical stream).
  // Only REAL blocks carry markers — decoys/dispatcher are emitted without
  // program nodes — so the pc->src table never references obfuscation bytes.
  for (const b of live) b.code = peephole(bindSrcMarkers(b.code));

  // Scrambled ids, independent per body.
  const idSpace = shuffle(
    Array.from({ length: live.length }, (_, i) => i),
    rng,
  );
  for (let i = 0; i < live.length; i++) live[i].id = idSpace[i];

  const DISPATCH = fresh("disp");
  const UNMATCHED = fresh("um");
  const idOf = (index) => blocks[index].id;

  // --- decoy dispatcher arms (M12: fake control flow; M26: opaque edges) ---
  // Inject dispatcher arms for state ids disjoint from the real id range
  // ([0, live.length)). A decoy's body never executes at runtime (its id is
  // never actually the current state). M12 left them statically PRUNABLE: no
  // real transition pushed a decoy id, so a reachable-state analysis could drop
  // them. M26 (emitOpaqueConsume, below) makes a seed-chosen subset of real
  // arms push a decoy id on an OPAQUE always-dead edge, so decoy ids now appear
  // as reachable `PUSHI` targets — an analyst must prove the guarding predicate
  // constant to rule them out, not just follow reachability. Decoy ids sit in
  // the search tree like any other arm; the disjoint range means no collision
  // can shadow a real arm even when one is referenced by a guard.
  const realIds = new Set(live.map((b) => b.id));
  const decoys = makeDecoys(live.length, realIds, rng);
  const arms = [
    ...live.map((b) => ({ id: b.id, real: true, b })),
    ...decoys.map((d) => ({ id: d.id, real: false, d })),
  ].sort((x, y) => x.id - y.id);

  // Reserve frame-local slots below the dispatcher state id (tick entry only;
  // a called function's locals are reserved by its CALL).
  for (let i = 0; i < reserveLocals; i++) instrs.push({ op: "PUSHI", i: 0, runs });

  instrs.push({ op: "PUSHI", i: idOf(entry), runs }); // initial state
  instrs.push({ label: DISPATCH, runs: Infinity });

  // Binary search over the sorted arm ids (M21). An inner node tests
  // `state < pivot` and sends each half to its own subtree; the split point is
  // random near the middle (depth stays O(log n)) and which half is laid out
  // first is random too, so the layout varies per seed. A leaf still checks
  // `state == id` exactly, so a state that is no arm's id (only a corrupt one)
  // falls to UNMATCHED as before rather than running a neighbouring block.
  // Every arm ends in a jump (to the dispatcher, RET or HALT), so a subtree
  // never falls through into the next one.
  const emitTree = (lo, hi) => {
    const len = hi - lo;
    if (len === 1) {
      emitArm(arms[lo]);
      return;
    }
    const q = Math.max(1, len >> 2);
    const mid = lo + q + (rng() % (len - 2 * q + 1)); // left half: [lo, mid)
    const node = (ins) => instrs.push({ ...ins, runs: Infinity });
    node({ op: "DUP" });
    node({ op: "PUSHI", i: arms[mid].id });
    node({ op: "LT" }); // 1 iff state < pivot (left half)
    const other = fresh("t");
    if (rng() & 1) {
      node({ op: "JZ", label: other });
      emitTree(lo, mid);
      node({ label: other });
      emitTree(mid, hi);
    } else {
      node({ op: "JNZ", label: other });
      emitTree(mid, hi);
      node({ label: other });
      emitTree(lo, mid);
    }
  };

  // --- opaque-predicate decoy transitions (M26) ---
  // A plain decoy arm (above) is statically provably dead: no real terminator
  // ever pushes a decoy id, so a reachable-state analysis over the dispatcher
  // prunes every decoy. M26 defeats that: on a seed-chosen subset of REAL arms,
  // the matched state id `s` (live on top of the stack, and genuinely
  // runtime-variable — a different id each dispatch) is consumed through an
  // OPAQUE PREDICATE whose "false" edge pushes a decoy id and loops back to the
  // dispatcher. The predicate is an identity true for every i32 `s` (i32-wrap
  // safe), so the real branch is ALWAYS taken at runtime and behavior is
  // unchanged — but the decoy id now appears as a `PUSHI` on a statically
  // reachable branch, so reachability-pruning no longer removes the decoy: an
  // analyst must prove the predicate constant (value-range + algebra) instead.
  //
  // Each variant CONSUMES the one `s` on top and leaves the stack clean above
  // fp, so a guard is a drop-in replacement for the plain `DROP` the arm would
  // otherwise do. `JZ`/`JNZ` picks the always-taken edge to the real body.
  //
  // The family is DIVERSE on purpose (M44-B adds number-theoretic variants to
  // M26's algebraic ones; M44-E adds more, chosen to vary the OP FINGERPRINT —
  // complement ~s forms and a BXOR equality test, not just subtract-compare): a
  // single pattern-matcher that recognizes one identity must still prove each of
  // the others. (Against an SMT solver none of them holds: each looks at a few low
  // bits only, and Z3 proves them constant at once; see mba.smt.test.js.)
  //
  // The residue variants (3,4,5,6,9,10) rely ONLY on the LOW bits of s*s: squares
  // modulo 2^k depend only on s mod 2^k and are UNAFFECTED by the 32-bit wrap
  // (2^k | 2^32), so each identity proven over the integers holds bit-for-bit on
  // the VM's wrapping MUL; the complement variants (7,8) are all-bits identities
  // (s|~s==-1, s&~s==0, ~s lowered as -s-1). All 11 are verified exhaustively over
  // the residues and a dense i32 sample by the compiler test
  // (docs/design/numtheory-opaque-predicates.md).
  const decoyIds = decoys.map((d) => d.id);
  const NUM_OPAQUE_VARIANTS = 11;
  const emitOpaqueConsume = (realLabel) => {
    // Precondition: state id `s` is on top of the stack.
    const variant = rng() % NUM_OPAQUE_VARIANTS;
    const pushDead = () => {
      // The dead edge: never executed (the predicate is constant), but
      // statically reachable. Push a decoy id and loop back to the dispatcher
      // so it reads as a live transition that reachability-pruning can't drop.
      instrs.push({ op: "PUSHI", i: decoyIds[rng() % decoyIds.length] });
      instrs.push({ op: "JMP", label: DISPATCH });
    };
    if (variant === 0) {
      // (s | 1) is always nonzero -> JNZ real.
      instrs.push({ op: "PUSHI", i: 1 });
      instrs.push({ op: "BOR" });
      instrs.push({ op: "JNZ", label: realLabel });
      pushDead();
    } else if (variant === 1) {
      // (s ^ s) is always zero -> JZ real.
      instrs.push({ op: "DUP" });
      instrs.push({ op: "BXOR" });
      instrs.push({ op: "JZ", label: realLabel });
      pushDead();
    } else if (variant === 2) {
      // (s - s*s) & 1 is always 0: s - s^2 = -s(s-1), and s(s-1) is even for
      // every i32 (consecutive integers); 32-bit wrapping preserves the low
      // bit, so MUL (Math.imul) is fine -> JZ real.
      instrs.push({ op: "DUP" });
      instrs.push({ op: "DUP" });
      instrs.push({ op: "MUL" });
      instrs.push({ op: "SUB" });
      instrs.push({ op: "PUSHI", i: 1 });
      instrs.push({ op: "BAND" });
      instrs.push({ op: "JZ", label: realLabel });
      pushDead();
    } else if (variant === 3) {
      // Number-theoretic: a square mod 4 is 0 or 1, never 2, so (s*s & 3) - 2 is
      // always nonzero -> JNZ real. Low 2 bits are wrap-exact.
      instrs.push({ op: "DUP" });
      instrs.push({ op: "MUL" });
      instrs.push({ op: "PUSHI", i: 3 });
      instrs.push({ op: "BAND" });
      instrs.push({ op: "PUSHI", i: 2 });
      instrs.push({ op: "SUB" });
      instrs.push({ op: "JNZ", label: realLabel });
      pushDead();
    } else if (variant === 4) {
      // Number-theoretic: a square mod 8 is in {0,1,4}, never 5, so (s*s & 7) - 5
      // is always nonzero -> JNZ real. Low 3 bits are wrap-exact.
      instrs.push({ op: "DUP" });
      instrs.push({ op: "MUL" });
      instrs.push({ op: "PUSHI", i: 7 });
      instrs.push({ op: "BAND" });
      instrs.push({ op: "PUSHI", i: 5 });
      instrs.push({ op: "SUB" });
      instrs.push({ op: "JNZ", label: realLabel });
      pushDead();
    } else if (variant === 5) {
      // Number-theoretic (product form, harder to pattern-match): with r = s*s&7
      // in {0,1,4}, the product of distances to the forbidden residues
      // {2,3,5,6,7} is a product of nonzero factors -> always nonzero -> JNZ
      // real. Each factor and the running product use wrapping MUL; only the
      // final nonzero-ness matters.
      instrs.push({ op: "DUP" });
      instrs.push({ op: "MUL" });
      instrs.push({ op: "PUSHI", i: 7 });
      instrs.push({ op: "BAND" }); // r = s*s & 7
      instrs.push({ op: "PUSHI", i: 1 }); // running product p = 1
      for (const bad of [2, 3, 5, 6, 7]) {
        // p = p * (r - bad); r is kept underneath via OVER.
        instrs.push({ op: "OVER" }); // ... r p r
        instrs.push({ op: "PUSHI", i: bad });
        instrs.push({ op: "SUB" }); // ... r p (r-bad)
        instrs.push({ op: "MUL" }); // ... r p'
      }
      instrs.push({ op: "SWAP" }); // ... p r
      instrs.push({ op: "DROP" }); // ... p
      instrs.push({ op: "JNZ", label: realLabel });
      pushDead();
    } else if (variant === 6) {
      // Number-theoretic (affine coefficient): 7*s*s mod 4 is in {0,3} (since
      // s*s mod 4 in {0,1}), so (7*s*s + 3) & 3 is in {3,2}, never 0 -> JNZ real.
      instrs.push({ op: "DUP" });
      instrs.push({ op: "MUL" });
      instrs.push({ op: "PUSHI", i: 7 });
      instrs.push({ op: "MUL" });
      instrs.push({ op: "PUSHI", i: 3 });
      instrs.push({ op: "ADD" });
      instrs.push({ op: "PUSHI", i: 3 });
      instrs.push({ op: "BAND" });
      instrs.push({ op: "JNZ", label: realLabel });
      pushDead();
    } else if (variant === 7) {
      // Algebraic (complement): s | ~s == -1 for every i32, so (s | ~s) + 1 == 0
      // -> JZ real. There is no bitwise-NOT opcode, so ~s is formed as -s - 1
      // (the VM/.ts2 lowering of ~), giving a distinct op fingerprint (NEG + the
      // BOR of a value with its complement) from the residue variants.
      instrs.push({ op: "DUP" }); // s s
      instrs.push({ op: "NEG" }); // s -s
      instrs.push({ op: "PUSHI", i: 1 });
      instrs.push({ op: "SUB" }); // s (-s-1) = s ~s
      instrs.push({ op: "BOR" }); // s | ~s == -1
      instrs.push({ op: "PUSHI", i: 1 });
      instrs.push({ op: "ADD" }); // -1 + 1 == 0
      instrs.push({ op: "JZ", label: realLabel });
      pushDead();
    } else if (variant === 8) {
      // Algebraic (complement): s & ~s == 0 for every i32 -> JZ real. ~s = -s-1.
      instrs.push({ op: "DUP" }); // s s
      instrs.push({ op: "NEG" });
      instrs.push({ op: "PUSHI", i: 1 });
      instrs.push({ op: "SUB" }); // s ~s
      instrs.push({ op: "BAND" }); // s & ~s == 0
      instrs.push({ op: "JZ", label: realLabel });
      pushDead();
    } else if (variant === 9) {
      // Number-theoretic (mod 16, xor-equality test): a square mod 16 is in
      // {0,1,4,9}, never 8, so (s*s & 15) ^ 8 is never 0 -> JNZ real. The BXOR
      // equality test is a different shape from the SUB-based residue variants.
      // Low 4 bits are wrap-exact.
      instrs.push({ op: "DUP" });
      instrs.push({ op: "MUL" });
      instrs.push({ op: "PUSHI", i: 15 });
      instrs.push({ op: "BAND" });
      instrs.push({ op: "PUSHI", i: 8 });
      instrs.push({ op: "BXOR" });
      instrs.push({ op: "JNZ", label: realLabel });
      pushDead();
    } else {
      // Number-theoretic (affine coefficient 3): 3*s*s mod 4 is in {0,3} (s*s
      // mod 4 in {0,1}), so (3*s*s + 2) & 3 is in {2,1}, never 0 -> JNZ real. A
      // distinct coefficient and constant from variant 6's (7, +3).
      instrs.push({ op: "DUP" });
      instrs.push({ op: "MUL" });
      instrs.push({ op: "PUSHI", i: 3 });
      instrs.push({ op: "MUL" });
      instrs.push({ op: "PUSHI", i: 2 });
      instrs.push({ op: "ADD" });
      instrs.push({ op: "PUSHI", i: 3 });
      instrs.push({ op: "BAND" });
      instrs.push({ op: "JNZ", label: realLabel });
      pushDead();
    }
    instrs.push({ label: realLabel });
    // stack is now clean above fp (the guard consumed `s`).
  };

  const emitArm = (arm) => {
    const start = instrs.length;
    instrs.push({ op: "DUP" });
    instrs.push({ op: "PUSHI", i: arm.id });
    instrs.push({ op: "EQ" });
    instrs.push({ op: "JZ", label: UNMATCHED });
    // Drop the matched state id (stack clean above fp). On a seed-chosen subset
    // of real arms we instead CONSUME it through an opaque-predicate guard
    // (M26) that routes an always-dead edge to a decoy id — same net effect
    // (s gone, stack clean), but the decoy becomes statically reachable.
    const guard = arm.real && decoyIds.length > 0 && (rng() & 1) === 0;
    if (!guard) {
      instrs.push({ op: "DROP" });
    }
    if (arm.real) {
      if (guard) emitOpaqueConsume(fresh("ok"));
      for (const ins of arm.b.code) instrs.push(ins);
      emitTerm(instrs, arm.b.term, DISPATCH, idOf, fresh);
    } else {
      // Decoy arm: same shape as a real one, never reached (its id is never the
      // current state). Body is stack-balanced above fp and ends by looping
      // back to the dispatcher with some id, so it reads as live code.
      for (const ins of arm.d.code) instrs.push(ins);
      instrs.push({ op: "PUSHI", i: arm.d.nextId });
      instrs.push({ op: "JMP", label: DISPATCH });
    }
    // A decoy never runs, but it has to look like the arms around it, so it takes
    // the runs, and with them the density of filler, of a real one.
    const armRuns = arm.real ? arm.b.runs : live[rng() % live.length].runs;
    for (let i = start; i < instrs.length; i++) instrs[i].runs = armRuns;
  };

  emitTree(0, arms.length);

  // Unmatched state: HALT (tick) or return 0 (function). The dispatcher still
  // has the state id on the stack; for ret0 we drop it, push 0, RET.
  instrs.push({ label: UNMATCHED, runs });
  if (retOnFallthrough) {
    instrs.push({ op: "DROP", runs });
    instrs.push({ op: "PUSHI", i: 0, runs });
    instrs.push({ op: "RET", runs });
  } else {
    instrs.push({ op: "HALT", runs });
  }
}

// Merge straight-line chains (M21): block B joins its predecessor A when A ends
// in a plain `goto B` and A is B's only predecessor (the body entry counts as
// one more, so the entry is never absorbed). B's code is appended to A's and A
// takes B's terminator — the same instructions in the same order, minus one
// dispatch. Each block may grow to a random 1..chunk statements, so fragments
// stay short; loop headers (two predecessors) and branch targets reached from
// more than one place stay separate blocks. chunk 1 merges nothing.
function mergeChains(blocks, entry, chunk, rng) {
  if (chunk <= 1) return;
  const succ = (t) =>
    t.kind === "goto" ? [t.target] : t.kind === "branch" ? [t.nonzero, t.zero] : [];
  const preds = new Array(blocks.length).fill(0);
  preds[entry]++;
  for (const b of blocks) for (const s of succ(b.term)) preds[s]++;
  for (const b of blocks) {
    b.weight = 1;
    b.cap = 1 + (rng() % chunk);
  }
  for (const a of blocks) {
    if (a.dead) continue;
    while (a.term.kind === "goto") {
      const b = blocks[a.term.target];
      if (b === a || b.dead || preds[b.index] !== 1 || a.weight + b.weight > a.cap) break;
      for (const ins of b.code) a.code.push(ins);
      a.term = b.term;
      a.weight += b.weight;
      a.runs = Math.max(a.runs, b.runs);
      b.dead = true;
    }
  }
}

function emitTerm(instrs, term, DISPATCH, idOf, fresh) {
  switch (term.kind) {
    case "halt":
      instrs.push({ op: "HALT" });
      break;
    case "ret0":
      // Terminal of a function body reached by normal flow: return 0.
      instrs.push({ op: "PUSHI", i: 0 });
      instrs.push({ op: "RET" });
      break;
    case "ret":
      // Return value already on the stack (pushed by the block's code).
      instrs.push({ op: "RET" });
      break;
    case "goto":
      instrs.push({ op: "PUSHI", i: idOf(term.target) });
      instrs.push({ op: "JMP", label: DISPATCH });
      break;
    case "branch": {
      const zero = fresh("z");
      instrs.push({ op: "JZ", label: zero });
      instrs.push({ op: "PUSHI", i: idOf(term.nonzero) });
      instrs.push({ op: "JMP", label: DISPATCH });
      instrs.push({ label: zero });
      instrs.push({ op: "PUSHI", i: idOf(term.zero) });
      instrs.push({ op: "JMP", label: DISPATCH });
      break;
    }
    default:
      throw new Error(`unknown terminator: ${term.kind}`);
  }
}

// Build a few decoy dispatcher blocks. Each has a fake state id disjoint from
// the real id range [0, realCount) and a short, assembler-valid, stack-balanced
// body of harmless ops (no labels, so nothing to resolve). They are never
// reachable (their id is never the current state), so their runtime effect is
// nil; their only purpose is to confuse static recovery of the dispatcher.
function makeDecoys(realCount, realIds, rng) {
  // 2..5 decoys, scaled a little by program size.
  const n = 2 + (rng() % 4);
  const decoys = [];
  const used = new Set();
  // Decoy ops that are self-contained (no operand labels) and, as a sequence,
  // leave the stack exactly as they found it. Each entry emits a balanced snippet.
  const snippets = [
    // push a, push b, ADD, DROP  -> net 0
    (r) => [
      { op: "PUSHI", i: r() | 0 },
      { op: "PUSHI", i: r() | 0 },
      { op: "ADD" },
      { op: "DROP" },
    ],
    // push a, DUP, MUL, DROP -> net 0
    (r) => [{ op: "PUSHI", i: r() % 4096 | 0 }, { op: "DUP" }, { op: "MUL" }, { op: "DROP" }],
    // push a, push b, XOR, push c, OR, DROP -> net 0
    (r) => [
      { op: "PUSHI", i: r() | 0 },
      { op: "PUSHI", i: r() | 0 },
      { op: "BXOR" },
      { op: "PUSHI", i: r() | 0 },
      { op: "BOR" },
      { op: "DROP" },
    ],
  ];
  for (let k = 0; k < n; k++) {
    // Fake id in a range disjoint from real ids: realCount + [1 .. big].
    let id;
    do {
      id = realCount + 1 + (rng() % 100000);
    } while (realIds.has(id) || used.has(id));
    used.add(id);
    const make = snippets[rng() % snippets.length];
    // nextId points somewhere plausible (a real-range id); never executed.
    const nextId = rng() % Math.max(1, realCount);
    decoys.push({ id, code: make(rng), nextId });
  }
  return decoys;
}

// --- seeded PRNG + Fisher–Yates (local; distinct from the VM crypto stream) ---
function xorshift(seed) {
  let s = (seed ^ 0x6d2b79f5) >>> 0;
  return () => {
    s = (s ^ (s << 13)) >>> 0;
    s = (s ^ (s >>> 17)) >>> 0;
    s = (s ^ (s << 5)) >>> 0;
    return s >>> 0;
  };
}

function shuffle(arr, rng) {
  const a = arr.slice();
  for (let i = a.length - 1; i >= 1; i--) {
    const j = rng() % (i + 1);
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  }
  return a;
}
