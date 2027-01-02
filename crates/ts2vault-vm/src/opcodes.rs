//! Logical opcodes and the per-build byte-layout permutation (M2 polymorphism).
//!
//! The VM never matches on raw bytes. Instead each physical byte in a module is
//! mapped — through a permutation derived from the module's `layout_seed` — to a
//! stable *logical* opcode (`Op`), and the VM matches on that. The compiler
//! emits physical bytes through the inverse of the same permutation.
//!
//! Effect: the opcode encoding is different for every build (every seed), so a
//! reverse engineer who recovers the instruction set for one binary learns
//! nothing reusable about the next. The logical set below is the stable
//! internal contract shared by compiler and VM; the *bytes* are not.

/// Stable logical opcode identity. The discriminant order here defines the
/// canonical slot index used to build the permutation; it must match the JS
/// compiler's `LOGICAL` order exactly.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Op {
    Halt = 0,
    PushC,
    PushI,
    LoadG,
    StoreG,
    Dup,
    Drop,
    Add,
    Sub,
    Mul,
    Div,
    Mod,
    Neg,
    Min,
    Max,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Not,
    Jmp,
    Jz,
    Jnz,
    Emit,
    // Dynamic (stack-indexed) global access, added for fixed-size arrays. The
    // index is computed at runtime (array base + element), so it can't use the
    // static u16 operand of LoadG/StoreG. Appended at the end so every existing
    // opcode keeps its canonical slot index (the layout permutation depends on
    // slot order).
    LoadI,  // pop index -> push globals[index]
    StoreI, // pop index, pop value -> globals[index] = value
    // Function support (M6): local variables live on the operand stack in a
    // call frame based at `fp`; calls push a return frame. Appended at the end
    // so every existing opcode keeps its canonical slot index.
    LoadL,  // u16 idx       -> push stack[fp + idx]
    StoreL, // u16 idx       -> v = pop; stack[fp + idx] = v
    Call,   // u16 addr, u8 nargs, u8 nlocals -> build a frame and jump to addr
    Ret,    // return value is top of stack; unwind the frame to the caller
    // Bitwise ops (M10 language extension). Each pops b then a, pushes a OP b.
    // Shifts mask the count to 5 bits to match JS/Rust wrapping-shift semantics.
    // Appended at the end so every existing opcode keeps its canonical slot.
    BAnd, // a & b
    BOr,  // a | b
    BXor, // a ^ b
    Shl,  // a << (b & 31)
    Shr,  // a >> (b & 31)   (arithmetic, sign-preserving)
    UShr, // a >>> (b & 31)  (logical, zero-fill)
    // Stack shuffle (M29): reorder/duplicate operands so a binary op can be
    // rewritten into a mixed boolean-arithmetic (MBA) identity that references
    // each operand more than once, all stack-locally with no temp slot. Appended
    // at the end so every existing opcode keeps its canonical slot index (the
    // layout permutation depends on slot order).
    Over, // [.. a b] -> [.. a b a]   (copy second-from-top over the top)
    Swap, // [.. a b] -> [.. b a]     (exchange the top two)
    // Fixed-point arithmetic (M40). Each evaluates a 64-bit intermediate so a
    // Q(shift) fixed-point multiply/divide keeps the high bits a plain i32
    // Mul/Div would drop, then narrows back to i32. The fractional-bit count is
    // popped from the stack and masked to 5 bits like the bitwise shifts.
    // Appended at the end so every existing opcode keeps its canonical slot.
    MulFP, // [.. a b s] -> ((a*b) >> (s & 31))      (i64 intermediate)
    DivFP, // [.. a b s] -> ((a << (s & 31)) / b)    (i64 intermediate; traps on b==0)
    // Handler semantic merging (M45, Loki core 2 — see
    // docs/design/handler-semantic-merging.md). A "superoperator": one opcode
    // that folds several PURE-arithmetic core semantics and selects the output
    // by an opaque key, so a static analysis can't read "this instruction is an
    // add" off a 1:1 opcode tag. Fully shipped (M45-A..E): `h_fuse` pops
    // `[.. a b k]`, computes the WHOLE 8-entry pure pool (ADD/SUB/MUL/BAND/BOR/
    // BXOR/SHL/SHR — Loki evaluates the unselected semantics too) and pushes
    // `pool[k & 7]`. The key `k` is built by a quadratic-residue opaque
    // expression (squares mod 8 are in {0,1,4}), and the compiler emits FUSE by
    // DEFAULT. Pure/total, so it never traps or panics. Appended at the end so
    // every existing opcode keeps its canonical slot index (the layout
    // permutation depends on slot order).
    Fuse, // [.. a b k] -> pool[k & 7](a, b)   (8-entry pure-arithmetic superoperator)
    // Integer square root (M47). A unary op that cannot be expressed as an
    // expression macro over existing ops without exponential blow-up (the
    // bit-by-bit method carries two interdependent state words across 16 rounds),
    // so it earns a dedicated opcode. Total and branch-free: floor(sqrt(x)) for
    // x >= 0 and 0 for x < 0 (never traps, never panics). Appended at the end so
    // every existing opcode keeps its canonical slot index (the layout
    // permutation depends on slot order).
    Isqrt, // [.. x] -> [.. floor(sqrt(x))]   (x < 0 -> 0; total, no trap)
    // Rounded quotient of a product (M84): what `Math.round(a * b / d)` means. The
    // product needs 64 bits, and the rounding needs the remainder, so neither can be
    // had from Mul and Div. The rounding mode comes from the stack like MulFP's shift,
    // so it ends up in the masked constant pool and not in the code. Appended at the
    // end so every existing opcode keeps its canonical slot index (the layout
    // permutation depends on slot order).
    MulDiv, // [.. a b d m] -> [.. round_m(a*b / d)]   (i64 intermediate; traps on d==0)
    // f64 core, slice 1 (S2: a SEPARATE f64 operand stack alongside the i32
    // stack — see docs/design/use-vault.md §3). These three let an f64 value be
    // produced, combined and converted back to i32 entirely on the f64 stack
    // within one tick, with NO change to frames/locals/globals (those come in
    // later slices, which is why CALL/RET are untouched here). The type-boundary
    // ops cross the two stacks; the arithmetic op stays on the f64 stack. wasm
    // f64 +-*/ is correctly rounded and platform-independent, so these are
    // bit-identical to the differential oracle. Appended at the end so every
    // existing opcode keeps its canonical slot index (the layout permutation
    // depends on slot order).
    I2F, // i:[.. x] -> f:[.. x]        i32 -> f64 (pop one i32, push one f64)
    F2I, // f:[.. x] -> i:[.. x]        f64 -> i32 (JS ToInt32: NaN/Inf -> 0, else trunc mod 2^32)
    F2, // i:[.. k], f:[.. a b] -> f:[.. y]   binary f64 pool: 0=add 1=sub 2=mul 3=div (k & 3; div never traps -> Inf/NaN)
}

/// Number of logical opcodes. Keep in sync with `Op`.
pub const NUM_OPS: usize = 48;

/// All logical opcodes in canonical slot order (index == `Op as u8`).
// rustfmt::skip keeps this as a hand-aligned table (opcodes grouped by role,
// one row per group) — it mirrors the `canonical` handler table in vm.rs and
// the JS opcode list; the grouping is the documentation, so don't let rustfmt
// explode it to one-per-line.
#[rustfmt::skip]
pub const LOGICAL: [Op; NUM_OPS] = [
    Op::Halt, Op::PushC, Op::PushI, Op::LoadG, Op::StoreG, Op::Dup, Op::Drop,
    Op::Add, Op::Sub, Op::Mul, Op::Div, Op::Mod, Op::Neg, Op::Min, Op::Max,
    Op::Eq, Op::Ne, Op::Lt, Op::Le, Op::Gt, Op::Ge, Op::Not,
    Op::Jmp, Op::Jz, Op::Jnz, Op::Emit, Op::LoadI, Op::StoreI,
    Op::LoadL, Op::StoreL, Op::Call, Op::Ret,
    Op::BAnd, Op::BOr, Op::BXor, Op::Shl, Op::Shr, Op::UShr,
    Op::Over, Op::Swap,
    Op::MulFP, Op::DivFP,
    Op::Fuse,
    Op::Isqrt,
    Op::MulDiv,
    Op::I2F, Op::F2I, Op::F2,
];

/// Magic header bytes: "B2V\0"
pub const MAGIC: [u8; 4] = [0x42, 0x32, 0x56, 0x00];
// v11: f64 core slice 1 — I2F/F2I/F2 on a separate f64 stack (S2);
// v10: MulDiv rounded quotient (M84);
// v9 = Isqrt integer square root (M47); v8 = Fuse superoperator skeleton (M45);
// v7 = MulFP/DivFP fixed-point ops; v6 = OVER/SWAP stack shuffles;
// v5 = bitwise ops; v4 = call frames; v3 = digest
pub const VERSION: u16 = 11;

/// Tamper-detection digest over a module's integrity-relevant bytes, keyed by
/// `layout_seed` so it varies per build. Mirrored byte-for-byte in the JS
/// compiler (`digest` in opcodes.js). This is NOT a cryptographic MAC — the
/// module is already XOR-obfuscated; the point is that flipping a byte of the
/// decrypted bytecode (a patch) no longer "just works": the attacker must also
/// recompute this digest and re-encrypt, i.e. understand the integrity layer.
///
/// FNV-1a-style mix: fold the seed in, then each byte, then a final avalanche.
///
/// Fed in pieces, because the bytes it covers never sit next to each other:
/// joining them first would put one more copy of the plaintext code on the heap.
pub struct Digest(u32);

impl Digest {
    pub fn new(seed: u32) -> Digest {
        Digest(0x811c9dc5 ^ seed)
    }

    pub fn update(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 ^= b as u32;
            self.0 = self.0.wrapping_mul(0x01000193);
        }
    }

    pub fn finish(self) -> u32 {
        // Avalanche (xorshift-multiply) so small input changes spread.
        let mut h = self.0;
        h ^= h >> 15;
        h = h.wrapping_mul(0x2c1b3c6d);
        h ^= h >> 12;
        h = h.wrapping_mul(0x297a2d39);
        h ^= h >> 15;
        h
    }
}

/// The digest of one contiguous buffer.
#[cfg(test)]
pub fn digest(seed: u32, bytes: &[u8]) -> u32 {
    let mut d = Digest::new(seed);
    d.update(bytes);
    d.finish()
}

/// A per-build mapping between physical bytes and logical opcodes.
///
/// `phys[i]` is the physical byte assigned to logical slot `i`.
/// `logical[b]` maps a physical byte `b` back to its logical slot (+1, so 0
/// means "no opcode assigned to this byte" and is rejected by the VM).
#[derive(Debug)]
pub struct OpLayout {
    /// slot index -> physical byte. Used by the compiler/test side to emit
    /// bytecode; the VM decodes via `logical`, so it is dead in a lib-only build.
    #[allow(dead_code)]
    pub phys: [u8; NUM_OPS],
    /// physical byte -> slot index + 1 (0 = unassigned)
    pub logical: [u8; 256],
    /// logical slot -> index into the VM's handler table. A per-build
    /// permutation so the handler dispatch table is not stored in logical
    /// order: `handler_table[dispatch[slot]]` runs opcode `slot`. Derived from
    /// the same seed (tweaked) so it is runtime data, which prevents LLVM from
    /// devirtualizing the indirect call back into a static jump table.
    pub dispatch: [u8; NUM_OPS],
}

impl OpLayout {
    /// Derive the permutation from `seed`. Must be byte-identical to the JS
    /// compiler's `deriveLayout(seed)`.
    ///
    /// Algorithm: start from the identity byte list [0,1,2,...,255], run a
    /// seeded Fisher–Yates shuffle (same xorshift32 PRNG as crypto), then take
    /// the first NUM_OPS shuffled bytes as the physical codes for slots
    /// 0..NUM_OPS. Distinct bytes are guaranteed because it is a permutation.
    pub fn derive(seed: u32) -> OpLayout {
        let mut bytes: [u8; 256] = [0; 256];
        for (i, b) in bytes.iter_mut().enumerate() {
            *b = i as u8;
        }

        // seeded Fisher–Yates using xorshift32 (mirrors crypto PRNG step).
        // 0 is xorshift32's absorbing fixed point: a seed of 0x9E37_79B9 makes
        // the initial state 0, which would leave the shuffle a near-identity
        // (phys == [1,2,3,...]) — a trivially recoverable layout. Reseed a zero
        // state to a fixed nonzero so no seed degenerates. MUST mirror the JS
        // compiler's deriveLayout (opcodes.js) byte-for-byte.
        let mut state = seed ^ 0x9E37_79B9;
        if state == 0 {
            state = 1;
        }
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        for i in (1..256).rev() {
            let j = (next() % (i as u32 + 1)) as usize;
            bytes.swap(i, j);
        }

        let mut phys = [0u8; NUM_OPS];
        let mut logical = [0u8; 256];
        for slot in 0..NUM_OPS {
            let b = bytes[slot];
            phys[slot] = b;
            logical[b as usize] = (slot as u8) + 1;
        }

        // A second, independent permutation of the NUM_OPS slot indices for the
        // handler dispatch table. Seeded from a tweaked seed and shuffled with
        // the same xorshift32 step.
        let mut order: [u8; NUM_OPS] = [0; NUM_OPS];
        for (i, o) in order.iter_mut().enumerate() {
            *o = i as u8;
        }
        // Same zero-state guard as the physical shuffle above. This permutation
        // is VM-internal (the dispatch table is never observable at the wire), so
        // it has no JS mirror; the guard only needs to hold on the Rust side.
        let mut s2 = seed.rotate_left(16) ^ 0x1234_5678;
        if s2 == 0 {
            s2 = 1;
        }
        let mut next2 = || {
            s2 ^= s2 << 13;
            s2 ^= s2 >> 17;
            s2 ^= s2 << 5;
            s2
        };
        for i in (1..NUM_OPS).rev() {
            let j = (next2() % (i as u32 + 1)) as usize;
            order.swap(i, j);
        }
        // order[k] is the slot placed at table position k; invert to get
        // dispatch[slot] = table position of that slot's handler.
        let mut dispatch = [0u8; NUM_OPS];
        for (pos, &slot) in order.iter().enumerate() {
            dispatch[slot as usize] = pos as u8;
        }

        OpLayout {
            phys,
            logical,
            dispatch,
        }
    }

    /// Physical byte -> logical Op, or None if this byte is not a valid opcode
    /// under this layout.
    #[inline]
    pub fn decode(&self, byte: u8) -> Option<Op> {
        let slot = self.logical[byte as usize];
        if slot == 0 {
            None
        } else {
            Some(LOGICAL[(slot - 1) as usize])
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_a_bijection_on_used_slots() {
        let l = OpLayout::derive(0xABCD_1234);
        let mut seen = std::collections::HashSet::new();
        for slot in 0..NUM_OPS {
            let b = l.phys[slot];
            assert!(seen.insert(b), "physical byte {b} assigned twice");
            assert_eq!(l.decode(b), Some(LOGICAL[slot]));
        }
    }

    #[test]
    fn degenerate_seed_does_not_collapse_the_layout() {
        // 0x9E37_79B9 drives the physical-shuffle PRNG to its all-zero fixed
        // point; without the zero-state guard the layout would be the trivially
        // recoverable near-identity phys == [1,2,3,...]. The guard must keep it a
        // real shuffle. (0x5678_1234 does the same to the dispatch PRNG.)
        for seed in [0x9E37_79B9u32, 0x5678_1234] {
            let l = OpLayout::derive(seed);
            let identity: Vec<u8> = (1..=NUM_OPS as u8).collect();
            assert_ne!(
                l.phys.to_vec(),
                identity,
                "seed {seed:#x} left a near-identity phys"
            );
            // Still a valid bijection that decodes.
            let mut seen = std::collections::HashSet::new();
            for slot in 0..NUM_OPS {
                assert!(
                    seen.insert(l.phys[slot]),
                    "seed {seed:#x}: byte assigned twice"
                );
                assert_eq!(l.decode(l.phys[slot]), Some(LOGICAL[slot]));
            }
        }
    }

    #[test]
    fn different_seeds_differ() {
        let a = OpLayout::derive(1);
        let b = OpLayout::derive(2);
        assert_ne!(a.phys, b.phys, "layouts for different seeds should differ");
    }

    #[test]
    fn halt_byte_varies_by_seed() {
        // The whole point: HALT is not 0x00 anymore, and changes per build.
        let a = OpLayout::derive(111).phys[Op::Halt as usize];
        let b = OpLayout::derive(222).phys[Op::Halt as usize];
        assert_ne!((a, b), (0, 0));
    }

    #[test]
    fn dispatch_is_a_permutation() {
        let l = OpLayout::derive(0x5EED_1234);
        let mut seen = std::collections::HashSet::new();
        for slot in 0..NUM_OPS {
            let pos = l.dispatch[slot] as usize;
            assert!(pos < NUM_OPS);
            assert!(seen.insert(pos), "dispatch position {pos} used twice");
        }
    }

    #[test]
    fn dispatch_order_varies_by_seed() {
        // Handler table order is seed-dependent, so a decompiler can't label
        // table slots without reconstructing the per-build permutation.
        let a = OpLayout::derive(1).dispatch;
        let b = OpLayout::derive(2).dispatch;
        assert_ne!(a, b, "dispatch order should differ per seed");
    }
}
