// Logical opcodes and the per-build layout permutation.
// Mirror of crates/ts2vault-vm/src/opcodes.rs — the LOGICAL order and the
// deriveLayout() algorithm MUST stay byte-identical so the VM can decode what
// the compiler emits.

// Stable logical opcode slots. Index === slot number used by the permutation.
// Order MUST match the Rust `Op` enum / `LOGICAL` array exactly.
export const OP = {
  HALT: 0,
  PUSHC: 1,
  PUSHI: 2,
  LOADG: 3,
  STOREG: 4,
  DUP: 5,
  DROP: 6,
  ADD: 7,
  SUB: 8,
  MUL: 9,
  DIV: 10,
  MOD: 11,
  NEG: 12,
  MIN: 13,
  MAX: 14,
  EQ: 15,
  NE: 16,
  LT: 17,
  LE: 18,
  GT: 19,
  GE: 20,
  NOT: 21,
  JMP: 22,
  JZ: 23,
  JNZ: 24,
  EMIT: 25,
  // Dynamic (stack-indexed) global access for fixed-size arrays. Appended at
  // the end so every existing opcode keeps its canonical slot index.
  LOADI: 26, //  pop index -> push globals[index]
  STOREI: 27, // pop index, pop value -> globals[index] = value
  // Function support (M6): frame-relative locals + call/return. Appended at the
  // end so every existing opcode keeps its canonical slot index.
  LOADL: 28, //  u16 idx -> push stack[fp + idx]
  STOREL: 29, // u16 idx -> v = pop; stack[fp + idx] = v
  CALL: 30, //   u16 addr, u8 nargs, u8 nlocals -> build frame, jump
  RET: 31, //    return value is top of stack; unwind the frame
  // Bitwise ops (M10 language extension). Appended at the end so every existing
  // opcode keeps its canonical slot index. Each pops b then a, pushes a OP b.
  // Shifts mask the count to 5 bits (b & 31), matching JS/Rust wrapping shifts.
  BAND: 32, // a & b
  BOR: 33, //  a | b
  BXOR: 34, // a ^ b
  SHL: 35, //  a << (b & 31)
  SHR: 36, //  a >> (b & 31)   (arithmetic / sign-preserving)
  USHR: 37, // a >>> (b & 31)  (logical / zero-fill)
  // Stack shuffles (M29). Appended at the end so every existing opcode keeps its
  // canonical slot index. They let the assembler rewrite a binary op into an
  // MBA identity that uses each operand more than once, stack-locally.
  OVER: 38, // [a b] -> [a b a]   (copy second-from-top over the top)
  SWAP: 39, // [a b] -> [b a]     (exchange the top two)
  // Fixed-point arithmetic (M40). Both evaluate a 64-bit intermediate so a
  // Q(shift) fixed-point multiply/divide does not lose the high bits the way a
  // plain i32 MUL/DIV would, then narrow back to i32. The shift is taken from
  // the stack (so the fractional-bit count can be a runtime value) and masked
  // to 5 bits like the bitwise shifts. Appended at the end so every existing
  // opcode keeps its canonical slot index (the layout permutation depends on
  // slot order).
  MULFP: 40, // [a b s] -> ((a*b) >> (s & 31))            (i64 intermediate)
  DIVFP: 41, // [a b s] -> ((a << (s & 31)) / b)          (i64 intermediate; traps on b==0)
  // Handler semantic merging (M45, Loki core 2 — see
  // docs/design/handler-semantic-merging.md). A "superoperator": one opcode that
  // folds several PURE-arithmetic core semantics and selects the output by an
  // opaque key, so a static analysis can't read "this instruction is an add" off
  // a 1:1 opcode tag. Fully shipped (M45-A..E): the VM's h_fuse pops `[.. a b k]`,
  // computes the WHOLE 8-entry pure pool (ADD/SUB/MUL/BAND/BOR/BXOR/SHL/SHR —
  // Loki evaluates the unselected semantics too) and pushes `pool[k & 7]`. The
  // key `k` is built by a quadratic-residue opaque expression (squares mod 8 are
  // in {0,1,4}), and the compiler emits FUSE by DEFAULT (assembler.js #fusePass,
  // probabilistic, loop-body rate suppressed). Appended at the end so every
  // existing opcode keeps its canonical slot index (the layout permutation
  // depends on slot order).
  FUSE: 42, // [a b k] -> pool[k & 7](a, b)   (8-entry pure-arithmetic superoperator)
  // Integer square root (M47). A unary op that cannot be an expression macro
  // over existing ops without exponential blow-up (the bit-by-bit method carries
  // two interdependent state words across 16 rounds), so it earns a dedicated
  // opcode. Total and branch-free: floor(sqrt(x)) for x >= 0, 0 for x < 0 (never
  // traps). Appended at the end so every existing opcode keeps its canonical slot
  // index (the layout permutation depends on slot order).
  ISQRT: 43, // [x] -> floor(sqrt(x))   (x < 0 -> 0; total, no trap)
  // Rounded quotient of a product (M84): what `Math.round(a * b / d)` means. The
  // product needs 64 bits, and the rounding needs the remainder, so neither can be
  // had from MUL and DIV. The rounding mode m (ROUNDING below) comes from the stack
  // like MULFP's shift, so it ends up in the masked constant pool and not in the
  // code. Appended at the end so every existing opcode keeps its canonical slot index
  // (the layout permutation depends on slot order).
  MULDIV: 44, // [a b d m] -> round_m(a*b / d)   (i64 intermediate; traps on d==0)
  // f64 core, slice 1 (S2: a SEPARATE f64 operand stack alongside the i32 stack
  // — see docs/design/use-vault.md §3). These three let an f64 be produced,
  // combined and converted back to i32 entirely on the f64 stack within one
  // tick, with NO change to frames/locals/globals (later slices). The VM
  // implements them (crates/ts2vault-vm vm.rs h_i2f/h_f2i/h_f2); NO compiler
  // pass emits them yet, so every shipped module is byte-identical — this entry
  // exists only to keep NUM_OPS/VERSION/layout in lockstep with the Rust VM.
  // Appended at the end so every existing opcode keeps its canonical slot index
  // (the layout permutation depends on slot order).
  I2F: 45, // i:[x] -> f:[x]        i32 -> f64
  F2I: 46, // f:[x] -> i:[x]        f64 -> i32 (JS ToInt32: NaN/Inf -> 0, else trunc mod 2^32)
  F2: 47, //  i:[k], f:[a b] -> f:[y]   binary f64 pool: 0=add 1=sub 2=mul 3=div (k & 3; div never traps)
};

export const NUM_OPS = 48;

// MULDIV's rounding modes, by the name of the Math function that rounds this way.
export const ROUNDING = {
  __proto__: null,
  trunc: 0, // toward zero
  floor: 1, // down
  ceil: 2, //  up
  round: 3, // to nearest, a half up: 2.5 -> 3, but -2.5 -> -2
};

// Draw-command tags: the convention shared by the compiler's draw intrinsics
// and the runtime canvas driver. The VM itself is agnostic to these.
export const DRAW = {
  CLEAR: 1, // [CLEAR, color]
  RECT: 2, // [RECT, x, y, w, h, color]
  NUMBER: 3, // [NUMBER, x, y, value, color]
};

export const MAGIC = [0x42, 0x32, 0x56, 0x00]; // "B2V\0"
// v11: f64 core slice 1 — I2F/F2I/F2 on a separate f64 stack (S2);
// v10: MULDIV rounded quotient (M84);
// v9 = ISQRT integer square root (M47); v8 = FUSE superoperator skeleton (M45);
// v7 = MULFP/DIVFP fixed-point ops; v6 = OVER/SWAP stack shuffles;
// v5 = bitwise ops; v4 = call frames; v3 = digest
export const VERSION = 11;

/**
 * Tamper-detection digest, keyed by `seed` (the layout seed). MUST match Rust
 * `opcodes::digest` byte-for-byte. FNV-1a-style mix + avalanche. Not a
 * cryptographic MAC — see the Rust doc comment. Returns an unsigned 32-bit int.
 * @param {number} seed  u32
 * @param {Uint8Array|number[]} bytes
 * @returns {number} u32
 */
export function digest(seed, bytes) {
  let h = (0x811c9dc5 ^ (seed >>> 0)) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h = (h ^ (bytes[i] & 0xff)) >>> 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h = (h ^ (h >>> 15)) >>> 0;
  h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  h = (h ^ (h >>> 12)) >>> 0;
  h = Math.imul(h, 0x297a2d39) >>> 0;
  h = (h ^ (h >>> 15)) >>> 0;
  return h >>> 0;
}

/**
 * Derive the per-build opcode layout from `seed`. Returns:
 *   { phys: Uint8Array(NUM_OPS) }  — phys[slot] = physical byte for that slot.
 *
 * Algorithm (must match Rust OpLayout::derive byte-for-byte):
 *   identity bytes [0..255] -> seeded Fisher–Yates with xorshift32 ->
 *   take first NUM_OPS as physical codes for slots 0..NUM_OPS.
 *
 * @param {number} seed  unsigned 32-bit
 */
export function deriveLayout(seed) {
  const bytes = new Uint8Array(256);
  for (let i = 0; i < 256; i++) bytes[i] = i;

  // 0 is xorshift32's absorbing fixed point: a seed of 0x9e3779b9 makes the
  // initial state 0, which would leave the shuffle a near-identity (phys ==
  // [1,2,3,...]) — a trivially recoverable layout. Reseed a zero state to a
  // fixed nonzero so no seed degenerates. MUST mirror OpLayout::derive in the
  // Rust VM (opcodes.rs) byte-for-byte.
  let state = (seed ^ 0x9e3779b9) >>> 0;
  if (state === 0) state = 1;
  const next = () => {
    state = (state ^ (state << 13)) >>> 0;
    state = (state ^ (state >>> 17)) >>> 0;
    state = (state ^ (state << 5)) >>> 0;
    return state;
  };

  for (let i = 255; i >= 1; i--) {
    // next() % (i + 1); state is unsigned 32-bit, modulus fits in 32-bit
    const j = next() % (i + 1);
    const tmp = bytes[i];
    bytes[i] = bytes[j];
    bytes[j] = tmp;
  }

  const phys = new Uint8Array(NUM_OPS);
  for (let slot = 0; slot < NUM_OPS; slot++) phys[slot] = bytes[slot];
  return { phys };
}
