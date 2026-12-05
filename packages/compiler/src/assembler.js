// Assembler: turns an instruction list into the .b2v byte layout, resolves
// jump labels to absolute code offsets, interns constants, and writes the
// module header. Produces the *plaintext* module; encryption is a later step.

import { OP, MAGIC, VERSION } from "./opcodes.js";

/**
 * An instruction is one of:
 *   { op: "ADD" }                          — no operand
 *   { op: "PUSHI", i: 42 }                 — i32 immediate
 *   { op: "PUSHC", c: 1000 }               — constant value (interned)
 *   { op: "LOADG"|"STOREG", g: 0 }         — global index
 *   { op: "JMP"|"JZ"|"JNZ", label: "end" } — jump to a label
 *   { label: "end" }                       — label definition (no op)
 */

export class Assembler {
  constructor(numGlobals) {
    this.numGlobals = numGlobals >>> 0;
    this.instrs = [];
    this.consts = []; // interned i32 values
  }

  internConst(value) {
    const v = value | 0;
    const idx = this.consts.indexOf(v);
    if (idx !== -1) return idx;
    this.consts.push(v);
    return this.consts.length - 1;
  }

  /** Assemble instructions into a plaintext Uint8Array module. */
  assemble(instrs) {
    // --- Pass 1: compute code-relative offset of every label ---
    const labelOffset = new Map();
    let pc = 0;
    for (const ins of instrs) {
      if (ins.label !== undefined && ins.op === undefined) {
        if (labelOffset.has(ins.label)) {
          throw new Error(`duplicate label: ${ins.label}`);
        }
        labelOffset.set(ins.label, pc);
        continue;
      }
      pc += instrSize(ins.op);
    }
    const codeLen = pc;
    if (codeLen > 0xffff) {
      throw new Error(`code too large for u16 jump targets: ${codeLen} bytes`);
    }

    // --- Pass 2: emit bytes ---
    const code = [];
    for (const ins of instrs) {
      if (ins.label !== undefined && ins.op === undefined) continue;
      const opcode = OP[ins.op];
      if (opcode === undefined) throw new Error(`unknown op: ${ins.op}`);
      code.push(opcode);

      switch (ins.op) {
        case "PUSHI": {
          pushI32(code, ins.i | 0);
          break;
        }
        case "PUSHC": {
          const idx = this.internConst(ins.c);
          pushU16(code, idx);
          break;
        }
        case "LOADG":
        case "STOREG": {
          if (ins.g < 0 || ins.g >= this.numGlobals) {
            throw new Error(`global index out of range: ${ins.g}`);
          }
          pushU16(code, ins.g);
          break;
        }
        case "JMP":
        case "JZ":
        case "JNZ": {
          const target = labelOffset.get(ins.label);
          if (target === undefined) {
            throw new Error(`undefined jump label: ${ins.label}`);
          }
          pushU16(code, target);
          break;
        }
        default:
          // operand-less op
          break;
      }
    }

    // --- Header + consts + code ---
    const out = [];
    out.push(...MAGIC);
    pushU16(out, VERSION);
    pushU16(out, this.numGlobals);
    pushU16(out, this.consts.length);
    for (const c of this.consts) pushI32(out, c);
    out.push(...code);

    return new Uint8Array(out);
  }
}

/** Byte size of an instruction including its operand. */
function instrSize(op) {
  switch (op) {
    case "PUSHI":
      return 1 + 4;
    case "PUSHC":
    case "LOADG":
    case "STOREG":
    case "JMP":
    case "JZ":
    case "JNZ":
      return 1 + 2;
    default:
      return 1;
  }
}

function pushU16(arr, v) {
  arr.push(v & 0xff, (v >>> 8) & 0xff);
}

function pushI32(arr, v) {
  arr.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}
