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

import { emitExpr, emitLinearStmt } from "./codegen.js";

/**
 * @param {{ stmts: any[] }} program
 * @param {number} seed  flattening seed (u32); controls id + layout scramble
 * @returns {Array} instruction list for the assembler
 */
export function flatten(program, seed) {
  const blocks = []; // { id, code: instrs[], term }
  const HALT = newBlock(); // terminal block
  HALT.term = { kind: "halt" };

  // Lower a statement sequence so that, after it, control flows to `next`.
  function lowerSeq(stmts, next) {
    let cont = next;
    for (let k = stmts.length - 1; k >= 0; k--) {
      cont = lowerStmt(stmts[k], cont);
    }
    return cont; // entry block id of the sequence
  }

  function lowerStmt(node, next) {
    switch (node.kind) {
      case "assign":
      case "store-index":
      case "emit": {
        const b = newBlock();
        emitLinearStmt(b.code, node);
        b.term = { kind: "goto", target: next };
        return b.index;
      }
      case "block":
        return lowerSeq(node.stmts, next);
      case "if": {
        const thenId = lowerStmt(node.then, next);
        const elseId = node.els ? lowerStmt(node.els, next) : next;
        const b = newBlock();
        emitExpr(b.code, node.cond); // leaves cond on the stack
        b.term = { kind: "branch", nonzero: thenId, zero: elseId };
        return b.index;
      }
      case "while": {
        // header: eval cond; branch(nonzero -> body, zero -> next)
        // body flows back to header, forming the loop in the CFG. Because the
        // state id lives on the stack bottom and the dispatcher reloads it each
        // iteration, the loop is just two states pointing at each other — the
        // flattened form hides the loop structure entirely.
        const header = newBlock();
        const bodyId = lowerStmt(node.body, header.index); // body -> header
        emitExpr(header.code, node.cond);
        header.term = { kind: "branch", nonzero: bodyId, zero: next };
        return header.index;
      }
      default:
        throw new Error(`cannot flatten stmt kind: ${node.kind}`);
    }
  }

  function newBlock() {
    const b = { index: blocks.length, code: [], term: null };
    blocks.push(b);
    return b;
  }

  const entry = lowerSeq(program.stmts, HALT.index);

  // --- assign scrambled public ids and a scrambled emission order ---
  const rng = xorshift(seed >>> 0);
  // distinct public ids: a shuffle of [0..N-1] so an id never reveals order
  const idSpace = shuffle(
    Array.from({ length: blocks.length }, (_, i) => i),
    rng
  );
  for (let i = 0; i < blocks.length; i++) blocks[i].id = idSpace[i];

  // scrambled physical emission order (correctness is id-driven, not layout)
  const order = shuffle(blocks.slice(), rng);

  // --- emit the dispatcher ---
  const instrs = [];
  const DISPATCH = "disp";
  const idOf = (index) => blocks[index].id;
  let labelSeq = 0;
  const fresh = (p) => `${p}${labelSeq++}`;

  instrs.push({ op: "PUSHI", i: idOf(entry) }); // initial state
  instrs.push({ label: DISPATCH });

  for (const b of order) {
    const skip = fresh("s");
    // if (state == b.id) { run block } else fall through to the next check
    instrs.push({ op: "DUP" });
    instrs.push({ op: "PUSHI", i: b.id });
    instrs.push({ op: "EQ" });
    instrs.push({ op: "JZ", label: skip });
    instrs.push({ op: "DROP" }); // drop the matched state id; stack now clean
    for (const ins of b.code) instrs.push(ins);
    emitTerm(instrs, b.term, DISPATCH, idOf, fresh);
    instrs.push({ label: skip });
  }

  instrs.push({ op: "HALT" }); // safety net: unmatched state ends the tick
  return instrs;
}

function emitTerm(instrs, term, DISPATCH, idOf, fresh) {
  switch (term.kind) {
    case "halt":
      instrs.push({ op: "HALT" });
      break;
    case "goto":
      instrs.push({ op: "PUSHI", i: idOf(term.target) });
      instrs.push({ op: "JMP", label: DISPATCH });
      break;
    case "branch": {
      // cond already on stack; JZ consumes it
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
