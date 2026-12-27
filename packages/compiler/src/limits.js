// The VM's fixed limits, checked at build time (operand stack, code size).
//
// Both are properties of the emitted instructions, not of one source construct,
// so they are measured on the straight-line lowering of the program: no
// randomized pass has touched it, and the answer is the same for every seed.

import { generate } from "./codegen.js";
import { instrSize } from "./assembler.js";

// The operand stack, in i32 slots (vm.rs STACK_CAP).
export const STACK_CAP = 1024;

// Slots kept free for what the obfuscation passes push on top of the program's
// own values: the flattener's state id and opaque predicates, dummy snippets,
// split constants, FUSE keys, nested substitutions. The most seen over 4,155
// default builds of fuzz programs was 14.
export const STACK_RESERVE = 32;

// Net effect of an instruction on the stack depth, where it is not -1 (a binary
// op: two popped, one pushed). CALL and EMIT depend on their operands.
const STACK_EFFECT = {
  PUSHI: 1,
  PUSHC: 1,
  LOADG: 1,
  LOADL: 1,
  DUP: 1,
  OVER: 1,
  SWAP: 0,
  NEG: 0,
  NOT: 0,
  ISQRT: 0,
  LOADI: 0,
  JMP: 0,
  HALT: 0,
  STOREI: -2,
  MULFP: -2,
  DIVFP: -2,
  FUSE: -2,
  MULDIV: -3,
};

function stackEffect(ins) {
  if (ins.op === "CALL") return 1 - ins.nargs;
  if (ins.op === "EMIT") return -ins.n;
  return STACK_EFFECT[ins.op] ?? -1;
}

/**
 * The deepest the operand stack can get in one tick, following every call the
 * program contains. A recursive call is counted once: how deep it goes is not
 * known here, so this is a floor, and a program over the cap cannot run its
 * deepest path.
 *
 * @returns {{ slots: number, path: string[] }}  `path` is the call chain that
 *   needs them, starting at "tick".
 */
export function stackNeed(instrs) {
  // One entry per body: its own maximum, and the depth each call starts from.
  const bodies = new Map();
  let body = { max: 0, calls: [] };
  bodies.set("tick", body);
  let depth = 0;
  const atLabel = new Map(); // depth at a label, from the jumps seen so far
  for (const ins of instrs) {
    if (ins.op === undefined) {
      if (ins.label === undefined) continue;
      if (ins.label.startsWith("fn$")) {
        body = { max: 0, calls: [] };
        bodies.set(ins.label.slice(3), body);
        depth = 0;
      } else {
        depth = Math.max(atLabel.get(ins.label) ?? 0, depth);
      }
      continue;
    }
    if (ins.op === "CALL") {
      body.calls.push({
        fn: ins.fn,
        frame: depth + ins.nlocals, // the arguments are already on the stack
      });
    }
    depth += stackEffect(ins);
    body.max = Math.max(body.max, depth);
    if (ins.op === "JMP" || ins.op === "JZ" || ins.op === "JNZ") {
      atLabel.set(ins.label, Math.max(atLabel.get(ins.label) ?? 0, depth));
    }
    // What follows is reached only through a label, which knows its own depth.
    if (ins.op === "JMP" || ins.op === "RET" || ins.op === "HALT") depth = 0;
  }

  const known = new Map();
  const active = new Set();
  const need = (name) => {
    if (known.has(name)) return known.get(name);
    active.add(name);
    let best = { slots: bodies.get(name).max, path: [name] };
    for (const { fn, frame } of bodies.get(name).calls) {
      if (active.has(fn)) continue;
      const callee = need(fn);
      if (frame + callee.slots > best.slots) {
        best = { slots: frame + callee.slots, path: [name, ...callee.path] };
      }
    }
    active.delete(name);
    known.set(name, best);
    return best;
  };
  return need("tick");
}

/**
 * Where a program's code comes from: every function (tick() included) with its
 * size and its largest top-level statement, largest function first. Sizes are
 * the bytes of the straight-line lowering, so they are shares to compare, not
 * the size of the shipped module. A statement nested too deeply to lower counts
 * as infinitely large.
 *
 * @returns {Array<{ name: string, bytes: number,
 *   statement: { bytes: number, src?: { line: number, col: number } } }>}
 */
export function codeByFunction(program) {
  const functions = (program.functions || []).map((f) => ({ ...f, stmts: [] }));
  const sizeOf = (stmts) => {
    try {
      let bytes = 0;
      for (const ins of generate({ stmts, functions, tickLocals: 0 })) {
        if (ins.op !== undefined) bytes += instrSize(ins.op);
      }
      return bytes;
    } catch (e) {
      if (e instanceof RangeError) return Infinity;
      throw e;
    }
  };
  const empty = sizeOf([]);
  return [{ name: "tick", stmts: program.stmts }, ...(program.functions || [])]
    .map(({ name, stmts }) => {
      let bytes = 0;
      let statement = { bytes: 0, src: undefined };
      for (const s of stmts) {
        const size = sizeOf([s]) - empty;
        bytes += size;
        if (size > statement.bytes) statement = { bytes: size, src: s.src };
      }
      return { name, bytes, statement };
    })
    .sort((a, b) => b.bytes - a.bytes);
}
