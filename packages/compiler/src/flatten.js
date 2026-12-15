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
// dispatcher. Block ids and the physical emission order are both seed-shuffled,
// so neither the id constants nor the layout reveal the original order.

import { emitExpr, emitLinearStmt, functionTable, resolveCalls, fnLabel, resolveLoop } from "./codegen.js";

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
 * @returns {Array} instruction list for the assembler
 */
export function flatten(program, seed) {
  const rng = xorshift(seed >>> 0);
  const fnTable = functionTable(program);
  const instrs = [];
  let labelSeq = 0;
  const fresh = (p) => `${p}${labelSeq++}`;

  // Flatten the tick() body: a dispatcher ending in HALT (the entry never RETs).
  // tick() has fp=0 and no CALL to reserve its frame, so we zero-fill its local
  // slots here, below the dispatcher state id.
  flattenBody(program.stmts, instrs, rng, fresh, {
    retOnFallthrough: false,
    reserveLocals: program.tickLocals || 0,
  });

  // Flatten each user function behind its own label. A function's dispatcher
  // falls through to a RET of 0 if an id is unmatched (mirrors codegen's
  // safety trailer) so a value is always returned. Its locals are already
  // reserved by the caller's CALL, so reserveLocals is 0 here.
  for (const fn of program.functions || []) {
    instrs.push({ label: fnLabel(fn.name) });
    flattenBody(fn.stmts, instrs, rng, fresh, {
      retOnFallthrough: true,
      reserveLocals: 0,
    });
  }

  resolveCalls(instrs, fnTable);
  return instrs;
}

// Flatten one statement list into `instrs` as a self-contained dispatcher loop.
// `retOnFallthrough`: when true, an unmatched dispatcher state returns 0 (for a
// function body); when false, it HALTs (for the tick entry).
function flattenBody(stmts, instrs, rng, fresh, { retOnFallthrough, reserveLocals = 0 }) {
  const blocks = []; // { index, id, code, term }

  function newBlock() {
    const b = { index: blocks.length, code: [], term: null };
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

  // Enclosing-loop targets for break/continue (innermost last).
  const loops = [];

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
        const header = newBlock();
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
        const test = newBlock();
        loops.push({ brk: next, cont: test.index, label: node.label });
        const bodyId = lowerStmt(node.body, test.index);
        loops.pop();
        emitExpr(test.code, node.cond);
        test.term = { kind: "branch", nonzero: bodyId, zero: next };
        return bodyId;
      }
      case "for": {
        const header = newBlock();
        // The update block runs the increment then loops back to the header.
        // continue -> update block (so the update always runs); break -> next.
        const update = newBlock();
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

  // Scrambled ids + emission order, independent per body.
  const idSpace = shuffle(
    Array.from({ length: blocks.length }, (_, i) => i),
    rng
  );
  for (let i = 0; i < blocks.length; i++) blocks[i].id = idSpace[i];
  const order = shuffle(blocks.slice(), rng);

  const DISPATCH = fresh("disp");
  const idOf = (index) => blocks[index].id;

  // --- decoy dispatcher arms (M12: fake control flow) ---
  // Inject dispatcher arms for state ids that NO real block has and that NO
  // real terminator ever pushes — so they can never become the current state
  // and their bodies never execute. A static analyst reconstructing the
  // dispatcher still sees them as plausible states (real opcodes, a goto back
  // to the dispatcher), thickening the flattening: they must prove each is dead
  // rather than read the real program off a short switch. Decoy ids live in a
  // range disjoint from the real ids ([0, blocks.length)), so no collision can
  // shadow a real arm.
  const realIds = new Set(blocks.map((b) => b.id));
  const decoys = makeDecoys(blocks.length, realIds, rng);
  // Interleave decoys with real arms so they are not clustered at the end.
  const arms = shuffle(
    [...order.map((b) => ({ real: true, b })), ...decoys.map((d) => ({ real: false, d }))],
    rng
  );

  // Reserve frame-local slots below the dispatcher state id (tick entry only;
  // a called function's locals are reserved by its CALL).
  for (let i = 0; i < reserveLocals; i++) instrs.push({ op: "PUSHI", i: 0 });

  instrs.push({ op: "PUSHI", i: idOf(entry) }); // initial state
  instrs.push({ label: DISPATCH });

  for (const arm of arms) {
    const skip = fresh("s");
    if (arm.real) {
      const b = arm.b;
      instrs.push({ op: "DUP" });
      instrs.push({ op: "PUSHI", i: b.id });
      instrs.push({ op: "EQ" });
      instrs.push({ op: "JZ", label: skip });
      instrs.push({ op: "DROP" }); // drop the matched state id; stack clean above fp
      for (const ins of b.code) instrs.push(ins);
      emitTerm(instrs, b.term, DISPATCH, idOf, fresh);
      instrs.push({ label: skip });
    } else {
      // Decoy arm: same shape as a real one, never reached (its id is never the
      // current state). Body is stack-balanced above fp and ends by looping
      // back to the dispatcher with some id, so it reads as live code.
      const d = arm.d;
      instrs.push({ op: "DUP" });
      instrs.push({ op: "PUSHI", i: d.id });
      instrs.push({ op: "EQ" });
      instrs.push({ op: "JZ", label: skip });
      instrs.push({ op: "DROP" });
      for (const ins of d.code) instrs.push(ins);
      instrs.push({ op: "PUSHI", i: d.nextId });
      instrs.push({ op: "JMP", label: DISPATCH });
      instrs.push({ label: skip });
    }
  }

  // Unmatched state: HALT (tick) or return 0 (function). The dispatcher still
  // has the state id on the stack; for ret0 we drop it, push 0, RET.
  if (retOnFallthrough) {
    instrs.push({ op: "DROP" });
    instrs.push({ op: "PUSHI", i: 0 });
    instrs.push({ op: "RET" });
  } else {
    instrs.push({ op: "HALT" });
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
      { op: "PUSHI", i: (r() | 0) },
      { op: "PUSHI", i: (r() | 0) },
      { op: "ADD" },
      { op: "DROP" },
    ],
    // push a, DUP, MUL, DROP -> net 0
    (r) => [
      { op: "PUSHI", i: (r() % 4096 | 0) },
      { op: "DUP" },
      { op: "MUL" },
      { op: "DROP" },
    ],
    // push a, push b, XOR, push c, OR, DROP -> net 0
    (r) => [
      { op: "PUSHI", i: (r() | 0) },
      { op: "PUSHI", i: (r() | 0) },
      { op: "BXOR" },
      { op: "PUSHI", i: (r() | 0) },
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
