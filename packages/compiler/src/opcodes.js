// Mirror of crates/ts2vault-vm/src/opcodes.rs. Keep in lockstep.
// These numeric assignments are the current encoding only, not a public
// contract — a future build step is expected to permute them per build.

export const OP = {
  HALT: 0x00,
  PUSHC: 0x01,
  PUSHI: 0x02,
  LOADG: 0x03,
  STOREG: 0x04,
  DUP: 0x05,
  DROP: 0x06,

  ADD: 0x10,
  SUB: 0x11,
  MUL: 0x12,
  DIV: 0x13,
  MOD: 0x14,
  NEG: 0x15,
  MIN: 0x16,
  MAX: 0x17,

  EQ: 0x20,
  NE: 0x21,
  LT: 0x22,
  LE: 0x23,
  GT: 0x24,
  GE: 0x25,
  NOT: 0x26,

  JMP: 0x30,
  JZ: 0x31,
  JNZ: 0x32,
};

export const MAGIC = [0x42, 0x32, 0x56, 0x00]; // "B2V\0"
export const VERSION = 1;
