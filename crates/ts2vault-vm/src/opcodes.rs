//! Opcode numeric assignments for bytecode v0.
//!
//! These values are the *current* encoding only — not a public contract. A
//! future build step is expected to permute them per build (polymorphism) so
//! that a reverse engineer must recover the instruction set for each binary.
//! The VM and the compiler both import from here to stay in lockstep.

pub const HALT: u8 = 0x00;
pub const PUSHC: u8 = 0x01;
pub const PUSHI: u8 = 0x02;
pub const LOADG: u8 = 0x03;
pub const STOREG: u8 = 0x04;
pub const DUP: u8 = 0x05;
pub const DROP: u8 = 0x06;

pub const ADD: u8 = 0x10;
pub const SUB: u8 = 0x11;
pub const MUL: u8 = 0x12;
pub const DIV: u8 = 0x13;
pub const MOD: u8 = 0x14;
pub const NEG: u8 = 0x15;
pub const MIN: u8 = 0x16;
pub const MAX: u8 = 0x17;

pub const EQ: u8 = 0x20;
pub const NE: u8 = 0x21;
pub const LT: u8 = 0x22;
pub const LE: u8 = 0x23;
pub const GT: u8 = 0x24;
pub const GE: u8 = 0x25;
pub const NOT: u8 = 0x26;

pub const JMP: u8 = 0x30;
pub const JZ: u8 = 0x31;
pub const JNZ: u8 = 0x32;

/// Magic header bytes: "B2V\0"
pub const MAGIC: [u8; 4] = [0x42, 0x32, 0x56, 0x00];
pub const VERSION: u16 = 1;
