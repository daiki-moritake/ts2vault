//! The custom-instruction-set stack machine.
//!
//! A `Module` is parsed from a decrypted `.b2v` byte buffer. `Vm` holds the
//! module plus the mutable global/state slots and runs one "tick" (code start
//! to HALT) per `tick()` call. Globals are the only state the JS boundary ever
//! touches; the operand stack lives entirely inside the VM.

use crate::crypto;
use crate::opcodes::{self as op, OpLayout};

/// Why a tick stopped other than reaching HALT.
#[derive(Debug, PartialEq, Eq)]
pub enum Trap {
    BadMagic,
    BadVersion,
    Truncated,
    StackUnderflow,
    StackOverflow,
    BadGlobal,
    BadConst,
    BadJump,
    DivByZero,
    UnknownOpcode(u8),
    StepLimit,
    DrawOverflow,
    BadDigest,
    /// Call depth exceeded the frame cap (runaway/deep recursion).
    CallOverflow,
    /// RET with no active frame, or a frame pointer that would underflow the
    /// operand stack — only reachable from a corrupt/crafted module.
    BadFrame,
}

/// Hard cap on executed instructions per tick — stops a crafted/corrupt module
/// from spinning forever. Generous for real game-logic ticks.
const STEP_LIMIT: u32 = 1_000_000;
const STACK_CAP: usize = 1024;
/// Max i32 entries in the per-tick draw-command buffer.
const DRAW_CAP: usize = 65_536;
/// Max nested call frames per tick — bounds recursion so a runaway/crafted
/// recursive call traps (`CallOverflow`) rather than growing without bound.
const CALL_CAP: usize = 256;

/// How often (in ticks) the VM re-verifies its own code integrity at runtime.
/// The first tick always checks (counter starts at the interval); after that,
/// once every this-many ticks. Small enough to catch a live patch quickly,
/// large enough that the per-tick cost is negligible (~once every ~4s at 60fps).
const INTEGRITY_CHECK_INTERVAL: u32 = 240;

#[derive(Debug)]
pub struct Module {
    pub num_globals: usize,
    /// The constant pool, kept MASKED in memory (M27). Each entry is stored
    /// XOR-masked with a per-index keystream keyed by `const_mask_seed`, so the
    /// decrypted module's constant pool does not read as plaintext i32s and a
    /// memory dump of the running VM still shows masked values. A constant is
    /// unmasked (via `const_word`) only transiently as PUSHC executes, so the
    /// plaintext never sits in a resident array. The masked bytes are exactly
    /// what the digest covers (same as the pre-M27 plaintext bytes did).
    consts: Vec<i32>,
    /// The code region, kept MASKED in memory (M12 "always-encrypted"). The
    /// plaintext is never resident between ticks: `tick()` unmasks into a
    /// scratch buffer, runs, then wipes the scratch. A memory dump taken while
    /// the VM is idle (e.g. a paused debugger between frames) shows masked
    /// bytes, not the bytecode. The mask is keyed by `code_mask_seed`, whose
    /// derivation is in the wasm, not in the JS bundle.
    code_enc: Vec<u8>,
    /// Keystream seed for `code_enc` (in-memory mask only; distinct from the
    /// at-rest file key).
    code_mask_seed: u32,
    /// Keystream seed for the constant pool (M27), derived from `layout_seed`.
    /// A PUSHC unmasks `consts[idx]` with `const_word(const_mask_seed, idx)`.
    const_mask_seed: u32,
    layout: OpLayout,
    /// The layout seed the digest is keyed by (header [10..14]).
    layout_seed: u32,
    /// The header's integrity bytes [6..14] (num_globals, num_consts,
    /// layout_seed), retained so the digest can be recomputed at runtime over
    /// exactly the same input as the parse-time check.
    header_integrity: [u8; 8],
    /// The digest stored in the module header, re-checked periodically while the
    /// VM runs so an in-memory patch of the decrypted code is caught, not just a
    /// patch of the on-disk/at-rest bytes (which the parse-time check covers).
    stored_digest: u32,
}

impl Module {
    /// Parse a *decrypted* module buffer. Validates header and bounds, and
    /// derives the per-build opcode layout from the header's `layout_seed`.
    pub fn parse(buf: &[u8]) -> Result<Module, Trap> {
        // header is 18 bytes in v3: magic(4) version(2) num_globals(2)
        // num_consts(2) layout_seed(4) digest(4). The digest is at offset 14.
        const HEADER: usize = 18;
        if buf.len() < HEADER {
            return Err(Trap::Truncated);
        }
        if buf[0..4] != op::MAGIC {
            return Err(Trap::BadMagic);
        }
        let version = u16::from_le_bytes([buf[4], buf[5]]);
        if version != op::VERSION {
            return Err(Trap::BadVersion);
        }
        let num_globals = u16::from_le_bytes([buf[6], buf[7]]) as usize;
        let num_consts = u16::from_le_bytes([buf[8], buf[9]]) as usize;
        let layout_seed = u32::from_le_bytes([buf[10], buf[11], buf[12], buf[13]]);
        let stored_digest = u32::from_le_bytes([buf[14], buf[15], buf[16], buf[17]]);

        // Tamper check: recompute the digest over the integrity-relevant bytes
        // (num_globals, num_consts, layout_seed at [6..14], then the body at
        // [18..]) keyed by layout_seed, and compare. A patched byte — in the
        // code, the consts, or the layout seed — fails here. Digest is over the
        // plaintext module, so an attacker must re-encrypt after recomputing it.
        let mut digest = op::Digest::new(layout_seed);
        digest.update(&buf[6..14]);
        digest.update(&buf[HEADER..]);
        if digest.finish() != stored_digest {
            return Err(Trap::BadDigest);
        }

        let consts_start: usize = HEADER;
        let consts_bytes = num_consts.checked_mul(4).ok_or(Trap::Truncated)?;
        let code_start = consts_start
            .checked_add(consts_bytes)
            .ok_or(Trap::Truncated)?;
        if buf.len() < code_start {
            return Err(Trap::Truncated);
        }

        let mut consts = Vec::with_capacity(num_consts);
        for i in 0..num_consts {
            let o = consts_start + i * 4;
            consts.push(i32::from_le_bytes([
                buf[o],
                buf[o + 1],
                buf[o + 2],
                buf[o + 3],
            ]));
        }

        let mut header_integrity = [0u8; 8];
        header_integrity.copy_from_slice(&buf[6..14]);

        // Mask the code in memory so the plaintext bytecode is not resident
        // between ticks. The mask seed is derived from layout_seed. The copy is
        // masked in place, so after loading the plaintext exists only in the
        // caller's `buf`, which the caller wipes, and then only in the per-tick
        // scratch.
        let code_mask_seed = code_mask_seed_from(layout_seed);
        let mut code_enc = buf[code_start..].to_vec();
        crypto::xor_in_place(code_mask_seed, &mut code_enc);

        Ok(Module {
            num_globals,
            consts,
            code_enc,
            code_mask_seed,
            const_mask_seed: crypto::const_mask_seed_from(layout_seed),
            layout: OpLayout::derive(layout_seed),
            layout_seed,
            header_integrity,
            stored_digest,
        })
    }

    /// Unmask the code region into `out` (resized to fit). Only used by tests
    /// now — `tick` unmasks inline into `code_scratch` and `verify_integrity`
    /// reuses that, so nothing in the shipping path calls this.
    #[cfg(test)]
    fn unmask_code_into(&self, out: &mut Vec<u8>) {
        out.clear();
        out.extend_from_slice(&self.code_enc);
        crypto::xor_in_place(self.code_mask_seed, out);
    }

    /// Recompute the digest over the live (decrypted, in-memory) module and
    /// compare it to the digest stored in the header. Returns `Err(BadDigest)`
    /// if they differ — i.e. the code or consts were patched in memory after
    /// load. `code` must be the ALREADY-UNMASKED code bytes (the caller unmasks
    /// once into its scratch and passes it here, so this check adds no extra
    /// unmask, allocation or copy of the code on a check tick). Mirrors exactly
    /// the input the parse-time check hashed: the header integrity bytes [6..14]
    /// followed by the consts-and-code body [18..].
    fn verify_integrity(&self, code: &[u8]) -> Result<(), Trap> {
        let mut digest = op::Digest::new(self.layout_seed);
        digest.update(&self.header_integrity);
        for c in &self.consts {
            digest.update(&c.to_le_bytes());
        }
        digest.update(code);
        if digest.finish() != self.stored_digest {
            return Err(Trap::BadDigest);
        }
        Ok(())
    }
}

/// Derive the in-memory code mask seed from the module's layout seed. This is
/// NOT the at-rest file key (which involves the split key + nonce); it only
/// obfuscates the code while it sits in linear memory between ticks. Keeping the
/// derivation here means it ships in the wasm, not in the JS bundle.
#[inline]
fn code_mask_seed_from(layout_seed: u32) -> u32 {
    // A distinct avalanche so the mask seed is not simply the layout seed.
    let mut x = layout_seed ^ 0x5151_7E57;
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb_352d);
    x ^= x >> 15;
    x.rotate_left(13) ^ 0xA5A5_1234
}

/// What a handler tells the dispatch loop to do next.
enum Cont {
    Go,
    Halt,
}

/// One suspended caller: where to resume (`ret_pc`) and the frame base to
/// restore (`ret_fp`). Pushed by CALL, popped by RET.
#[derive(Clone, Copy)]
struct Frame {
    ret_pc: usize,
    ret_fp: usize,
}

/// A bytecode handler. Takes the VM and a mutable program counter (already past
/// the opcode byte), reads any operand, mutates VM state, and returns control
/// flow. Jumps set `*pc` directly.
type Handler = fn(&mut Vm, &mut usize) -> Result<Cont, Trap>;

pub struct Vm {
    module: Module,
    globals: Vec<i32>,
    stack: Vec<i32>,
    /// The f64 operand stack (S2: f64 values live here, separate from the i32
    /// `stack` — see docs/design/use-vault.md §3). One f64 per entry. In slice 1
    /// it only holds transient values within a tick (I2F pushes, F2/F2I consume);
    /// f64 locals/globals/frames come in later slices. Capacity is fixed up front
    /// for the same reason `stack` is: a regrown buffer would leave a smaller copy
    /// (with its values) on the heap. Wiped at tick end like `stack`.
    fstack: Vec<f64>,
    /// Draw commands appended by EMIT during a tick; read by the host after.
    /// Each command is `[tag, arg0, arg1, ...]`; the VM is agnostic to meaning.
    draw: Vec<i32>,
    /// Frame base for the currently executing function: locals and args live at
    /// `stack[fp + i]`. 0 at tick entry (the top-level `tick()` body). Set by
    /// CALL, restored by RET. Lives on the VM (not the handler signature) so the
    /// frame-relative handlers can reach it.
    fp: usize,
    /// Suspended callers. CALL pushes, RET pops. Bounded by `CALL_CAP`.
    call_stack: Vec<Frame>,
    /// Ticks executed since the last runtime integrity re-check. The digest is
    /// re-verified every `INTEGRITY_CHECK_INTERVAL` ticks so an attacker who
    /// patches the decrypted code in memory after load is caught mid-run, not
    /// just at parse time.
    ticks_since_check: u32,
    /// Per-tick scratch holding the UNMASKED code. Filled from `module.code_enc`
    /// at the start of each tick and wiped (zeroed) at the end, so the plaintext
    /// bytecode is never resident between ticks (M12 always-encrypted memory).
    code_scratch: Vec<u8>,
    /// Indirect dispatch table, filled at construction from the module's
    /// per-build `dispatch` permutation. `handlers[layout.dispatch[slot]]` is
    /// the handler for logical opcode `slot`. Because the table is populated
    /// from runtime (seed-derived) data, the compiler cannot fold the indirect
    /// call back into a static jump table — a decompiler sees `call_indirect`
    /// through a runtime-built table, not a labelled `br_table`.
    handlers: [Handler; op::NUM_OPS],
    /// Code offset (into the per-tick unmasked code) of the instruction whose
    /// execution produced the most recent trap — i.e. the START pc of the
    /// faulting opcode, not where decoding stopped. `usize::MAX` means no trap
    /// has been recorded yet. The host maps this pc back to a `.ts2` source
    /// position via a build-time pc→source table (M36). Purely diagnostic: it
    /// is not part of the module wire format and does not affect execution.
    last_trap_pc: usize,
    /// Number of interpreter steps (handler dispatches) the most recent tick
    /// executed — a deterministic, platform-independent cost measure for the
    /// last `tick()` (M38). 0 before the first tick. Counts every dispatched
    /// instruction whether the tick ended in HALT, a trap, or the step limit.
    /// Purely diagnostic: not part of the wire format, does not affect execution.
    last_tick_steps: u32,
}

impl Vm {
    pub fn new(module: Module) -> Vm {
        let g = module.num_globals;

        // Handlers in canonical (logical slot) order, then scattered into the
        // table at their per-build positions.
        // rustfmt::skip: hand-aligned to mirror `op::LOGICAL` row-for-row so the
        // slot↔handler correspondence is visually checkable; keep the grouping.
        #[rustfmt::skip]
        let canonical: [Handler; op::NUM_OPS] = [
            h_halt, h_pushc, h_pushi, h_loadg, h_storeg, h_dup, h_drop,
            h_add, h_sub, h_mul, h_div, h_mod, h_neg, h_min, h_max,
            h_eq, h_ne, h_lt, h_le, h_gt, h_ge, h_not,
            h_jmp, h_jz, h_jnz, h_emit, h_loadi, h_storei,
            h_loadl, h_storel, h_call, h_ret,
            h_band, h_bor, h_bxor, h_shl, h_shr, h_ushr,
            h_over, h_swap,
            h_mulfp, h_divfp,
            h_fuse,
            h_isqrt,
            h_muldiv,
            h_i2f, h_f2i, h_f2,
        ];
        let mut handlers: [Handler; op::NUM_OPS] = [h_halt; op::NUM_OPS];
        for slot in 0..op::NUM_OPS {
            handlers[module.layout.dispatch[slot] as usize] = canonical[slot];
        }

        Vm {
            module,
            globals: vec![0; g],
            // All of it at once: a stack that grew would leave its old, smaller
            // self on the heap with the values in it.
            stack: Vec::with_capacity(STACK_CAP),
            fstack: Vec::with_capacity(STACK_CAP),
            draw: Vec::new(),
            fp: 0,
            call_stack: Vec::with_capacity(16),
            ticks_since_check: 0,
            code_scratch: Vec::new(),
            handlers,
            last_trap_pc: usize::MAX,
            last_tick_steps: 0,
        }
    }

    // --- stack helpers used by handlers ---

    #[inline]
    fn push(&mut self, v: i32) -> Result<(), Trap> {
        if self.stack.len() >= STACK_CAP {
            return Err(Trap::StackOverflow);
        }
        self.stack.push(v);
        Ok(())
    }

    #[inline]
    fn pop(&mut self) -> Result<i32, Trap> {
        self.stack.pop().ok_or(Trap::StackUnderflow)
    }

    // --- f64 stack helpers (S2), mirroring push/pop with the same cap/underflow
    // semantics so the f64 stack cannot overflow the reserved capacity or be
    // popped empty. The same `StackOverflow`/`StackUnderflow` traps are reused
    // (no new trap code — the cause is the same kind of event).

    #[inline]
    fn fpush(&mut self, v: f64) -> Result<(), Trap> {
        if self.fstack.len() >= STACK_CAP {
            return Err(Trap::StackOverflow);
        }
        self.fstack.push(v);
        Ok(())
    }

    #[inline]
    fn fpop(&mut self) -> Result<f64, Trap> {
        self.fstack.pop().ok_or(Trap::StackUnderflow)
    }

    /// The draw-command buffer produced by the most recent tick.
    #[inline]
    pub fn draw_buffer(&self) -> &[i32] {
        &self.draw
    }

    #[inline]
    pub fn num_globals(&self) -> usize {
        self.globals.len()
    }

    #[inline]
    pub fn get_global(&self, i: usize) -> i32 {
        self.globals.get(i).copied().unwrap_or(0)
    }

    #[inline]
    pub fn set_global(&mut self, i: usize, v: i32) {
        if let Some(slot) = self.globals.get_mut(i) {
            *slot = v;
        }
    }

    /// Run the code from offset 0 until HALT, a trap, or the step limit.
    ///
    /// Dispatch is indirect: each physical byte is decoded to a logical slot,
    /// mapped through the per-build `dispatch` permutation to a table index,
    /// and the handler is called via a function pointer. There is no `match`
    /// on the opcode, so the emitted wasm has no opcode-keyed `br_table`.
    pub fn tick(&mut self) -> Result<(), Trap> {
        // Unmask the code into the scratch for just this tick; wipe it on exit.
        // The plaintext bytecode is only resident while a tick is running.
        // (The first fill sizes the scratch exactly and later ones reuse it, so
        // it never moves and leaves a copy behind.)
        self.code_scratch.clear();
        self.code_scratch.extend_from_slice(&self.module.code_enc);
        crypto::xor_in_place(self.module.code_mask_seed, &mut self.code_scratch);

        let result = self.run_checked();

        // However the tick ended: a trap must not leave the plaintext behind.
        self.wipe_working_memory();
        result
    }

    /// Clear what a tick worked with: the unmasked code, and the operand stack,
    /// which held unmasked constants and every intermediate value.
    fn wipe_working_memory(&mut self) {
        crypto::wipe(&mut self.code_scratch);
        // Popped values are still there, past the end of the Vec.
        self.stack.clear();
        for slot in self.stack.spare_capacity_mut() {
            // SAFETY: `slot` is a valid, aligned, exclusive reference; writing
            // an i32 initializes it. Volatile for the reason given in `wipe`.
            unsafe { core::ptr::write_volatile(slot.as_mut_ptr(), 0) };
        }
        // The f64 stack held unmasked intermediates too; wipe it the same way.
        self.fstack.clear();
        for slot in self.fstack.spare_capacity_mut() {
            // SAFETY: as above; writing an f64 initializes the slot.
            unsafe { core::ptr::write_volatile(slot.as_mut_ptr(), 0.0) };
        }
    }

    /// One tick over the code in `self.code_scratch`, already unmasked by `tick`,
    /// which also wipes it afterwards. Separate so that no way out can skip that.
    fn run_checked(&mut self) -> Result<(), Trap> {
        // Runtime anti-tamper: re-verify the decrypted module's digest on the
        // first tick and every INTEGRITY_CHECK_INTERVAL ticks thereafter. A
        // patch to the in-memory code between ticks (e.g. via a debugger) is
        // caught here and traps, not silently executed. We verify against the
        // scratch we just unmasked, so the check costs no extra unmask/alloc.
        if self.ticks_since_check == 0 {
            self.module.verify_integrity(&self.code_scratch)?;
            self.ticks_since_check = INTEGRITY_CHECK_INTERVAL;
        }
        self.ticks_since_check -= 1;

        self.run_unmasked()
    }

    /// The interpreter loop, reading from `self.code_scratch`.
    fn run_unmasked(&mut self) -> Result<(), Trap> {
        let mut pc: usize = 0;
        let mut steps: u32 = 0;
        self.stack.clear();
        self.fstack.clear();
        self.draw.clear();
        self.fp = 0;
        self.call_stack.clear();

        loop {
            steps += 1;
            if steps > STEP_LIMIT {
                // StepLimit isn't tied to one instruction; point at where
                // execution stood when the budget ran out.
                self.last_trap_pc = pc;
                // M38: `steps` has just crossed STEP_LIMIT; record the budget as
                // the cost (this tick did all STEP_LIMIT of its allowed work).
                self.last_tick_steps = STEP_LIMIT;
                return Err(Trap::StepLimit);
            }
            let code_len = self.code_scratch.len();
            if pc >= code_len {
                self.last_trap_pc = pc;
                self.last_tick_steps = steps; // M38
                return Err(Trap::Truncated);
            }
            // Start offset of THIS instruction's opcode byte. Captured before pc
            // advances so a trap maps to the instruction that caused it, not to
            // where operand decoding stopped.
            let op_pc = pc;
            let raw = self.code_scratch[pc];
            pc += 1;
            // physical byte -> logical slot -> table index -> handler
            let slot = match self.module.layout.decode(raw) {
                Some(logical_op) => logical_op as usize,
                None => {
                    self.last_trap_pc = op_pc;
                    self.last_tick_steps = steps; // M38
                    return Err(Trap::UnknownOpcode(raw));
                }
            };
            let idx = self.module.layout.dispatch[slot] as usize;
            let handler = self.handlers[idx]; // fn pointer (Copy), borrow ends here
            match handler(self, &mut pc) {
                Ok(Cont::Go) => {}
                Ok(Cont::Halt) => {
                    self.last_tick_steps = steps; // M38
                    return Ok(());
                }
                Err(e) => {
                    self.last_trap_pc = op_pc;
                    self.last_tick_steps = steps; // M38
                    return Err(e);
                }
            }
        }
    }

    /// Code offset of the instruction that caused the most recent trap, or
    /// `usize::MAX` if none has occurred. See the `last_trap_pc` field.
    pub fn last_trap_pc(&self) -> usize {
        self.last_trap_pc
    }

    /// Number of interpreter steps the most recent tick executed (M38), or 0
    /// before any tick. See the `last_tick_steps` field.
    pub fn last_tick_steps(&self) -> u32 {
        self.last_tick_steps
    }
}

// --- operand readers (free fns so handlers stay small) ---

// Operand readers pull from the per-tick unmasked scratch (`vm.code_scratch`),
// not the masked `module.code_enc`.
#[inline]
fn read_u16(vm: &Vm, pc: &mut usize) -> Result<usize, Trap> {
    let code = &vm.code_scratch;
    // `code.len() - *pc` is the bytes remaining; too few (or `*pc` somehow past
    // the end, giving `None`, which sorts below `Some`) traps. `checked_sub`
    // makes the no-overflow guarantee explicit rather than relying on
    // `*pc <= code.len()` to keep `*pc + 2` from wrapping on 32-bit usize.
    if code.len().checked_sub(*pc) < Some(2) {
        return Err(Trap::Truncated);
    }
    let v = u16::from_le_bytes([code[*pc], code[*pc + 1]]);
    *pc += 2;
    Ok(v as usize)
}

#[inline]
fn read_i32(vm: &Vm, pc: &mut usize) -> Result<i32, Trap> {
    let code = &vm.code_scratch;
    // See `read_u16`: panic-free remaining-bytes check, no `*pc + 4` wrap.
    if code.len().checked_sub(*pc) < Some(4) {
        return Err(Trap::Truncated);
    }
    let v = i32::from_le_bytes([code[*pc], code[*pc + 1], code[*pc + 2], code[*pc + 3]]);
    *pc += 4;
    Ok(v)
}

#[inline]
fn read_u8(vm: &Vm, pc: &mut usize) -> Result<usize, Trap> {
    let code = &vm.code_scratch;
    // See `read_u16`: panic-free remaining-bytes check, no `*pc + 1` wrap.
    if code.len().checked_sub(*pc) < Some(1) {
        return Err(Trap::Truncated);
    }
    let v = code[*pc];
    *pc += 1;
    Ok(v as usize)
}

// --- opcode handlers ---
// Each handler's address is taken into the dispatch table, so they survive as
// distinct functions reached via call_indirect rather than inlined switch arms.

fn h_halt(_vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    Ok(Cont::Halt)
}

fn h_pushc(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let idx = read_u16(vm, pc)?;
    let masked = *vm.module.consts.get(idx).ok_or(Trap::BadConst)?;
    // Unmask the constant (M27) only here, transiently onto the stack; the
    // resident `consts` stays masked. `idx` keys the per-slot word.
    let c = (masked as u32 ^ crypto::const_word(vm.module.const_mask_seed, idx as u32)) as i32;
    vm.push(c)?;
    Ok(Cont::Go)
}

fn h_pushi(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let v = read_i32(vm, pc)?;
    vm.push(v)?;
    Ok(Cont::Go)
}

fn h_loadg(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let idx = read_u16(vm, pc)?;
    let v = *vm.globals.get(idx).ok_or(Trap::BadGlobal)?;
    vm.push(v)?;
    Ok(Cont::Go)
}

fn h_storeg(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let idx = read_u16(vm, pc)?;
    let v = vm.pop()?;
    *vm.globals.get_mut(idx).ok_or(Trap::BadGlobal)? = v;
    Ok(Cont::Go)
}

// Dynamic indexed load/store: the index is on the stack (computed as array base
// + element at runtime), so no bytecode operand. The index must land inside the
// globals array; out-of-range (incl. negative) traps as BadGlobal — this is the
// array bounds check. `as usize` of a negative i32 is huge, so it fails `get`.
fn h_loadi(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let idx = vm.pop()?;
    if idx < 0 {
        return Err(Trap::BadGlobal);
    }
    let v = *vm.globals.get(idx as usize).ok_or(Trap::BadGlobal)?;
    vm.push(v)?;
    Ok(Cont::Go)
}

fn h_storei(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let idx = vm.pop()?;
    let v = vm.pop()?;
    if idx < 0 {
        return Err(Trap::BadGlobal);
    }
    *vm.globals.get_mut(idx as usize).ok_or(Trap::BadGlobal)? = v;
    Ok(Cont::Go)
}

// --- function support (M6): frame-relative locals + call/return ---
//
// A function's args and locals live on the operand stack starting at `fp`:
//   stack = [ ...caller temporaries | arg0 .. arg(n-1) | local0 .. | temporaries ]
//                                     ^ fp
// LOADL/STOREL index relative to fp. Temporaries for the current function are
// pushed above the locals, exactly as in the top-level tick body.

fn h_loadl(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let idx = read_u16(vm, pc)?;
    let slot = vm.fp.checked_add(idx).ok_or(Trap::BadFrame)?;
    let v = *vm.stack.get(slot).ok_or(Trap::BadFrame)?;
    vm.push(v)?;
    Ok(Cont::Go)
}

fn h_storel(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let idx = read_u16(vm, pc)?;
    let v = vm.pop()?;
    let slot = vm.fp.checked_add(idx).ok_or(Trap::BadFrame)?;
    *vm.stack.get_mut(slot).ok_or(Trap::BadFrame)? = v;
    Ok(Cont::Go)
}

fn h_call(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let addr = read_u16(vm, pc)?;
    let nargs = read_u8(vm, pc)?;
    let nlocals = read_u8(vm, pc)?;
    if addr >= vm.code_scratch.len() {
        return Err(Trap::BadJump);
    }
    if vm.call_stack.len() >= CALL_CAP {
        return Err(Trap::CallOverflow);
    }
    // The nargs actual arguments are already on top of the stack. The new frame
    // is based just below them; locals are reserved (zeroed) above the args.
    let new_fp = vm.stack.len().checked_sub(nargs).ok_or(Trap::BadFrame)?;
    // `len + nlocals` can't actually wrap (len <= STACK_CAP, nlocals <= 255),
    // but mirror the sibling `checked_sub` above: a `None` (overflow) also traps.
    if vm
        .stack
        .len()
        .checked_add(nlocals)
        .is_none_or(|n| n > STACK_CAP)
    {
        return Err(Trap::StackOverflow);
    }
    for _ in 0..nlocals {
        vm.stack.push(0);
    }
    vm.call_stack.push(Frame {
        ret_pc: *pc,
        ret_fp: vm.fp,
    });
    vm.fp = new_fp;
    *pc = addr;
    Ok(Cont::Go)
}

fn h_ret(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    // Every function leaves exactly one return value on top of its frame.
    let rv = vm.pop()?;
    let frame = vm.call_stack.pop().ok_or(Trap::BadFrame)?;
    // Collapse this frame (args + locals + any leftover temporaries) back to the
    // caller's stack height, then hand back the return value and resume.
    if vm.fp > vm.stack.len() {
        return Err(Trap::BadFrame);
    }
    vm.stack.truncate(vm.fp);
    vm.fp = frame.ret_fp;
    *pc = frame.ret_pc;
    vm.push(rv)?;
    Ok(Cont::Go)
}

fn h_dup(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let v = *vm.stack.last().ok_or(Trap::StackUnderflow)?;
    vm.push(v)?;
    Ok(Cont::Go)
}

fn h_drop(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    vm.pop()?;
    Ok(Cont::Go)
}

fn h_over(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    // Copy the second-from-top over the top: [.. a b] -> [.. a b a].
    let n = vm.stack.len();
    if n < 2 {
        return Err(Trap::StackUnderflow);
    }
    let a = vm.stack[n - 2];
    vm.push(a)?;
    Ok(Cont::Go)
}

fn h_swap(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    // Exchange the top two: [.. a b] -> [.. b a].
    let n = vm.stack.len();
    if n < 2 {
        return Err(Trap::StackUnderflow);
    }
    vm.stack.swap(n - 1, n - 2);
    Ok(Cont::Go)
}

fn h_emit(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let argc = read_u8(vm, pc)?;
    let base = vm.draw.len();
    // `base + argc` can't actually wrap (base <= DRAW_CAP, argc <= 255), but use
    // checked_add so the bound and the resize share one panic-free sum.
    let end = match base.checked_add(argc) {
        Some(end) if end <= DRAW_CAP => end,
        _ => return Err(Trap::DrawOverflow),
    };
    vm.draw.resize(end, 0);
    for k in (0..argc).rev() {
        let v = vm.pop()?;
        vm.draw[base + k] = v;
    }
    Ok(Cont::Go)
}

// binary-op handler bodies share this shape
macro_rules! binop {
    ($name:ident, |$a:ident, $b:ident| $body:expr) => {
        fn $name(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
            let $b = vm.pop()?;
            let $a = vm.pop()?;
            vm.push($body)?;
            Ok(Cont::Go)
        }
    };
}

binop!(h_add, |a, b| a.wrapping_add(b));
binop!(h_sub, |a, b| a.wrapping_sub(b));
binop!(h_mul, |a, b| a.wrapping_mul(b));
binop!(h_min, |a, b| a.min(b));
binop!(h_max, |a, b| a.max(b));
binop!(h_eq, |a, b| (a == b) as i32);
binop!(h_ne, |a, b| (a != b) as i32);
binop!(h_lt, |a, b| (a < b) as i32);
binop!(h_le, |a, b| (a <= b) as i32);
binop!(h_gt, |a, b| (a > b) as i32);
binop!(h_ge, |a, b| (a >= b) as i32);

// Bitwise. Shift counts are masked to 5 bits (& 31) so a count in 0..=31 is
// always in range for a 32-bit shift — matching JS's `a << (b & 31)` and
// avoiding Rust's overflow panic / UB on an out-of-range shift.
binop!(h_band, |a, b| a & b);
binop!(h_bor, |a, b| a | b);
binop!(h_bxor, |a, b| a ^ b);
binop!(h_shl, |a, b| a.wrapping_shl((b & 31) as u32));
binop!(h_shr, |a, b| a.wrapping_shr((b & 31) as u32)); // arithmetic (i32)
binop!(h_ushr, |a, b| ((a as u32).wrapping_shr((b & 31) as u32))
    as i32); // logical

// `wrapping_div`/`wrapping_rem` (not `/` and `%`): `i32::MIN / -1` and
// `i32::MIN % -1` overflow i32 and would panic — on this panic=abort crate that
// is a DoS on untrusted input. Wrapping yields i32::MIN and 0 respectively.
fn h_div(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let b = vm.pop()?;
    let a = vm.pop()?;
    if b == 0 {
        return Err(Trap::DivByZero);
    }
    vm.push(a.wrapping_div(b))?;
    Ok(Cont::Go)
}

fn h_mod(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let b = vm.pop()?;
    let a = vm.pop()?;
    if b == 0 {
        return Err(Trap::DivByZero);
    }
    vm.push(a.wrapping_rem(b))?;
    Ok(Cont::Go)
}

// Fixed-point multiply (M40): ((a * b) >> s) with a 64-bit intermediate so the
// product keeps its high bits before the shift — the whole point of the op, and
// what a plain i32 Mul could not do. `s` is masked to 5 bits like the bitwise
// shifts (0..=31) so the shift is always in range. The result is narrowed back
// to i32 with `as i32` (wrapping), matching the compiler's folding and the
// documented Q(s) contract: the .ts2 author keeps operands in range for their
// chosen `s`, exactly as they already must for plain i32 arithmetic.
fn h_mulfp(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let s = vm.pop()? & 31;
    let b = vm.pop()?;
    let a = vm.pop()?;
    // wrapping_mul keeps panic-freedom local to this line: i32*i32 (<= 2^62) can
    // never overflow i64, but do not lean on that + the release profile for it.
    let r = (a as i64).wrapping_mul(b as i64) >> s;
    vm.push(r as i32)?;
    Ok(Cont::Go)
}

// Fixed-point divide (M40): ((a << s) / b) with a 64-bit intermediate so the
// pre-scaled numerator does not overflow i32 before the divide. `s` is masked
// to 5 bits. Traps on b == 0 exactly like Div. The i64 divide cannot panic
// (`i64::MIN / -1` is unreachable: `(a as i64) << s` for an i32 `a` can never be
// i64::MIN, and b is a non-zero i32), then narrows back to i32 (wrapping).
fn h_divfp(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let s = vm.pop()? & 31;
    let b = vm.pop()?;
    let a = vm.pop()?;
    if b == 0 {
        return Err(Trap::DivByZero);
    }
    let r = ((a as i64) << s) / (b as i64);
    vm.push(r as i32)?;
    Ok(Cont::Go)
}

// Handler semantic merging (M45-B, Loki core 2) — the superoperator BODY.
//
// Fuse is a "superoperator": one opcode that folds several independent PURE
// core semantics and emits the one a key selects — so a static analysis can't
// read "this instruction is an add" off a 1:1 opcode tag (see
// docs/design/handler-semantic-merging.md §3). Loki's point is that the
// UNSELECTED semantics are computed too, raising the semantic depth a program
// synthesizer must account for.
//
// Stack contract: `[.. a b k] -> [.. select(k)(a, b)]`. The key `k` is popped
// from the stack (like MulFP/DivFP take their shift from the stack), NOT a
// bytecode operand — so a later step can make `k` the runtime result of an
// opaque predicate rather than a constant visible in the code (M45-B keeps the
// selector minimal; the opaque key encoding is the next step).
//
// The pool is PURE arithmetic only — ADD/SUB/MUL/BAND/BOR/BXOR/SHL/SHR — so every
// folded semantic is total (no trap) and side-effect-free: computing the
// unselected ones changes nothing observable, which is exactly what keeps Fuse
// deterministic and lets the differential fuzzer reconcile ref == VM. Trapping
// or side-effecting semantics are deliberately NOT in the pool (§3 NO-GO; that is
// why DIV/MOD/DIVFP are absent). The pool has EIGHT entries and the selector is
// `k & 7`, a power-of-two size on purpose: it lets the compiler build the key
// with a quadratic-residue opaque expression (M45-C). Squares mod 8 are in
// {0,1,4}, which is a fact mod 2^k but NOT mod 6 — so a 6-entry pool could not
// carry a genuine residue-opaque key (the 3 factor in 6 kills the low-bit
// argument); the shifts SHL/SHR round the pool out to 8 and stay pure (the count
// is masked to 5 bits, so no out-of-range shift). The pool ORDER is the shared
// contract with the JS evalStream/evalOps mirrors:
// 0=ADD 1=SUB 2=MUL 3=BAND 4=BOR 5=BXOR 6=SHL 7=SHR.
const FUSE_POOL_LEN: i32 = 8;

fn h_fuse(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let k = vm.pop()?;
    let b = vm.pop()?;
    let a = vm.pop()?;
    // Compute the WHOLE pool (Loki: the unselected semantics are evaluated too).
    // All are pure, wrapping i32 — no trap, no side effect. The shift count is
    // masked to 5 bits exactly like h_shl/h_shr, so the shift is always in range.
    let sh = (b & 31) as u32;
    let pool = [
        a.wrapping_add(b),  // 0 ADD
        a.wrapping_sub(b),  // 1 SUB
        a.wrapping_mul(b),  // 2 MUL
        a & b,              // 3 BAND
        a | b,              // 4 BOR
        a ^ b,              // 5 BXOR
        a.wrapping_shl(sh), // 6 SHL  (a << (b & 31))
        a.wrapping_shr(sh), // 7 SHR  (a >> (b & 31), arithmetic)
    ];
    // Select by the key's low 3 bits. `& 7` is total for any i32 key (negatives
    // included) with no out-of-bounds index, and is what the opaque key builder
    // targets (a residue expression that is constant mod 8).
    let idx = (k & (FUSE_POOL_LEN - 1)) as usize;
    vm.push(pool[idx])?;
    Ok(Cont::Go)
}

// Integer square root (M47): `[.. x] -> [.. floor(sqrt(x))]`, with x < 0 mapped
// to 0. A total, branch-free primitive — it never traps and never panics, which
// matters because the crate is `panic = "abort"`.
//
// Why a dedicated opcode and not an expression macro (like avg/tofp/lerp in
// M46): the bit-by-bit method carries TWO interdependent state words (the
// running result and the remainder) across 16 rounds, each round reading both.
// Unrolling that into a pure expression tree duplicates the whole prefix at
// every round, so the IR grows exponentially — there is no finite macro over
// min/max/shift/compare that computes it. Hence an opcode.
//
// Algorithm (Hacker's Delight §11-1, branch-free form). Operate on the u32
// magnitude of x (0 when x is negative, via a sign mask so there is no branch),
// then run the classic "restoring" sqrt: `bit` walks the powers of four from
// 1<<30 down to 1, and at each step we test `rem >= res + bit` and conditionally
// subtract. The conditional subtract/add is done with a 0/0xFFFF_FFFF mask
// (`ge.wrapping_neg()`) instead of an `if`, and the subtraction is `wrapping_sub`
// so it can never underflow-panic. The result is at most isqrt(i32::MAX) = 46340,
// which fits in i32. Mirrored bit-for-bit by the JS reference (fuzz/reference.js)
// and the compiler's const fold (frontend-ts.js / i32.js).
fn h_isqrt(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let x = vm.pop()?;
    // mask = all-ones if x < 0 (arithmetic shift), else 0. n = x as u32, or 0
    // when negative — so isqrt of any negative input is 0, with no branch.
    let mask = (x >> 31) as u32;
    let n: u32 = (x as u32) & !mask;

    let mut res: u32 = 0;
    let mut rem: u32 = n;
    let mut bit: u32 = 1 << 30; // highest power of four <= u32::MAX
    while bit != 0 {
        // wrapping_add keeps panic-freedom local: res+bit is provably <= ~1.07e9
        // (res <= 65535, bit <= 1<<30) so it never overflows u32, but do not lean
        // on that bound + the release profile for it.
        let t = res.wrapping_add(bit);
        // ge = 1 when rem >= t, else 0; neg_ge is its 0/all-ones mask.
        let ge = (rem >= t) as u32;
        let neg_ge = ge.wrapping_neg();
        // Subtract t and set this result bit only when ge; otherwise just halve.
        rem = rem.wrapping_sub(t & neg_ge);
        res = (res >> 1) + (bit & neg_ge);
        bit >>= 2;
    }
    vm.push(res as i32)?;
    Ok(Cont::Go)
}

// Rounded quotient of a product (M84): `[.. a b d m] -> [.. round_m(a * b / d)]`, the
// meaning of `Math.floor(a * b / d)` and its siblings in TypeScript. The product is kept
// in 64 bits, so it may leave the i32 range as long as the quotient does not. `m` picks
// the rounding (masked to 2 bits, so every value is valid):
//   0 toward zero (trunc)   1 down (floor)   2 up (ceil)   3 to nearest, half up (round)
// Traps on d == 0 like Div. Nothing here can overflow i64 and panic: |a * b| <= 2^62,
// so no quotient is i64::MIN / -1, and |r| < 2^31, so its double fits. The result is
// narrowed to i32 (wrapping), like every other value.
fn h_muldiv(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let mode = vm.pop()? & 3;
    let d = vm.pop()? as i64;
    let b = vm.pop()? as i64;
    let a = vm.pop()? as i64;
    if d == 0 {
        return Err(Trap::DivByZero);
    }
    let p = a.wrapping_mul(b);
    let q = p.wrapping_div(d); // toward zero
    let r = p.wrapping_rem(d);
    // The part of the exact quotient that `q` lacks is r / d: between 0 and 1 when r and
    // d have the same sign, between -1 and 0 when they do not.
    let above = r != 0 && (r < 0) == (d < 0);
    let below = r != 0 && !above;
    let twice = r.wrapping_abs().wrapping_mul(2);
    let step = match mode {
        1 => -(below as i64),
        2 => above as i64,
        // A half goes up: 2.5 -> 3, but -2.5 -> -2.
        3 if above => (twice >= d.wrapping_abs()) as i64,
        3 => -((below && twice > d.wrapping_abs()) as i64),
        _ => 0,
    };
    vm.push(q.wrapping_add(step) as i32)?;
    Ok(Cont::Go)
}

// --- f64 core, slice 1 (S2) ---------------------------------------------
// The f64 stack is separate from the i32 stack. I2F and F2I cross the two;
// F2 stays on the f64 stack but reads its selector off the i32 stack (like
// FUSE/MULDIV read their key/mode off the stack, so the operation kind is not
// a readable bytecode operand).

// i32 -> f64. Every i32 is exactly representable as an f64, so this is lossless.
fn h_i2f(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let x = vm.pop()?;
    vm.fpush(x as f64)?;
    Ok(Cont::Go)
}

// f64 -> i32 with JavaScript's `ToInt32` (what `x | 0` means for a double):
// NaN and ±Infinity become 0; a finite value is truncated toward zero and then
// taken modulo 2^32 into the signed range. Rust's `x as i32` cannot be used: it
// saturates (clamping instead of wrapping) for out-of-range magnitudes, which
// is NOT what TypeScript does. We reduce mod 2^32 in f64 first, where the value
// is integer-valued and exact, then reinterpret the low 32 bits as signed.
fn h_f2i(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let x = vm.fpop()?;
    let i = to_int32(x);
    vm.push(i)?;
    Ok(Cont::Go)
}

// JavaScript ToInt32. Kept as a free fn (not a method) so the translation
// oracle in the tests can call the exact same reduction.
#[inline]
fn to_int32(x: f64) -> i32 {
    if !x.is_finite() {
        return 0; // NaN, +Inf, -Inf
    }
    // trunc() then reduce into [0, 2^32): both steps are exact on an f64 whose
    // integer part fits the mantissa, and rem_euclid keeps a nonnegative result
    // so the `as u32` below never saturates.
    let m = x.trunc().rem_euclid(4_294_967_296.0); // 2^32
    m as u32 as i32
}

// Binary f64 pool, selector `k` popped from the i32 stack (k & 3):
//   0 = add   1 = sub   2 = mul   3 = div
// Division never traps: IEEE 754 gives ±Infinity or NaN for a zero divisor,
// which is exactly what TypeScript's `/` yields on doubles (unlike the i32 Div,
// which traps). wasm's f64 +-*/ are correctly rounded and platform-independent,
// so every result is bit-identical across engines.
fn h_f2(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let k = vm.pop()? & 3;
    let b = vm.fpop()?;
    let a = vm.fpop()?;
    let y = match k {
        0 => a + b,
        1 => a - b,
        2 => a * b,
        _ => a / b, // k == 3; never traps
    };
    vm.fpush(y)?;
    Ok(Cont::Go)
}

fn h_neg(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let a = vm.pop()?;
    vm.push(a.wrapping_neg())?;
    Ok(Cont::Go)
}

fn h_not(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let a = vm.pop()?;
    vm.push((a == 0) as i32)?;
    Ok(Cont::Go)
}

fn h_jmp(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let addr = read_u16(vm, pc)?;
    if addr >= vm.code_scratch.len() {
        return Err(Trap::BadJump);
    }
    *pc = addr;
    Ok(Cont::Go)
}

fn h_jz(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let addr = read_u16(vm, pc)?;
    let v = vm.pop()?;
    if v == 0 {
        if addr >= vm.code_scratch.len() {
            return Err(Trap::BadJump);
        }
        *pc = addr;
    }
    Ok(Cont::Go)
}

fn h_jnz(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let addr = read_u16(vm, pc)?;
    let v = vm.pop()?;
    if v != 0 {
        if addr >= vm.code_scratch.len() {
            return Err(Trap::BadJump);
        }
        *pc = addr;
    }
    Ok(Cont::Go)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::opcodes::Op;

    const TEST_SEED: u32 = 0xC0FF_EE42;

    // Emit the physical byte for a logical op under the test layout.
    fn b(layout: &OpLayout, o: Op) -> u8 {
        layout.phys[o as usize]
    }

    // Wrap code bytes in a v3 header carrying the layout seed + a valid digest.
    fn module_bytes(num_globals: u16, code: Vec<u8>) -> Vec<u8> {
        // meta = num_globals, num_consts, layout_seed (the bytes parse() digests
        // from buf[6..14]); body = consts (none here) + code.
        let mut meta = Vec::new();
        meta.extend_from_slice(&num_globals.to_le_bytes());
        meta.extend_from_slice(&0u16.to_le_bytes()); // num_consts
        meta.extend_from_slice(&TEST_SEED.to_le_bytes()); // layout_seed
        let mut integrity = meta.clone();
        integrity.extend_from_slice(&code);
        let d = op::digest(TEST_SEED, &integrity);

        let mut buf = Vec::new();
        buf.extend_from_slice(&op::MAGIC);
        buf.extend_from_slice(&op::VERSION.to_le_bytes());
        buf.extend_from_slice(&meta);
        buf.extend_from_slice(&d.to_le_bytes());
        buf.extend_from_slice(&code);
        buf
    }

    // global[0] = (global[0] - 20).max(0): take 20 damage, clamp at zero.
    fn damage_module() -> Vec<u8> {
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::LoadG));
        code.extend_from_slice(&0u16.to_le_bytes());
        code.push(b(&l, Op::PushI));
        code.extend_from_slice(&20i32.to_le_bytes());
        code.push(b(&l, Op::Sub));
        code.push(b(&l, Op::PushI));
        code.extend_from_slice(&0i32.to_le_bytes());
        code.push(b(&l, Op::Max));
        code.push(b(&l, Op::StoreG));
        code.extend_from_slice(&0u16.to_le_bytes());
        code.push(b(&l, Op::Halt));
        module_bytes(1, code)
    }

    #[test]
    fn damage_clamps_at_zero() {
        let m = Module::parse(&damage_module()).unwrap();
        let mut vm = Vm::new(m);
        vm.set_global(0, 50);
        vm.tick().unwrap();
        assert_eq!(vm.get_global(0), 30);
        vm.tick().unwrap();
        assert_eq!(vm.get_global(0), 10);
        vm.tick().unwrap();
        assert_eq!(vm.get_global(0), 0); // clamped, not -10
    }

    #[test]
    fn rejects_bad_magic() {
        let mut buf = damage_module();
        buf[0] = 0xFF;
        assert_eq!(Module::parse(&buf).unwrap_err(), Trap::BadMagic);
    }

    #[test]
    fn div_by_zero_traps() {
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        code.extend_from_slice(&10i32.to_le_bytes());
        code.push(b(&l, Op::PushI));
        code.extend_from_slice(&0i32.to_le_bytes());
        code.push(b(&l, Op::Div));
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::DivByZero);
    }

    // M40: build `PushI a; PushI b; PushI s; <op>; StoreG 0; Halt` and run it.
    // Params are x/y/sh so they don't shadow the `b(layout, op)` opcode helper.
    fn run_fp(op: Op, x: i32, y: i32, sh: i32) -> Result<i32, Trap> {
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        for v in [x, y, sh] {
            code.push(b(&l, Op::PushI));
            emit_i32(&mut code, v);
        }
        code.push(b(&l, op));
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0);
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        vm.tick()?;
        Ok(vm.get_global(0))
    }

    // The 64-bit intermediate against an independent i128 reference, narrowed to
    // i32. These are exactly the cases a plain i32 Mul/Div cannot do.
    fn ref_mulfp(a: i32, b: i32, s: i32) -> i32 {
        (((a as i128) * (b as i128)) >> (s & 31)) as i32
    }
    fn ref_divfp(a: i32, b: i32, s: i32) -> i32 {
        (((a as i128) << (s & 31)) / (b as i128)) as i32
    }

    #[test]
    fn mulfp_keeps_the_high_bits_a_plain_mul_would_drop() {
        // 300.0 * 200.0 in Q8: 76800 * 51200 == 3_932_160_000, a 42-bit product
        // that overflows i32. mulfp uses a 64-bit intermediate: == 60000.0 (Q8).
        let (a, b, s) = (76800, 51200, 8);
        assert_eq!(run_fp(Op::MulFP, a, b, s).unwrap(), 60000 << 8);
        assert_eq!(run_fp(Op::MulFP, a, b, s).unwrap(), ref_mulfp(a, b, s));
        // And it is NOT what a wrapping i32 multiply then shift would give.
        assert_ne!(run_fp(Op::MulFP, a, b, s).unwrap(), a.wrapping_mul(b) >> s);
    }

    #[test]
    fn mulfp_divfp_match_reference_including_signed_and_edges() {
        let cases: &[(i32, i32, i32)] = &[
            (384, 640, 8),     // 1.5 * 2.5 == 3.75 (Q8)
            (-384, 640, 8),    // signed: arithmetic shift preserves sign
            (-384, -640, 8),   // both negative
            (256, 256, 0),     // shift 0: plain product narrowed
            (i32::MAX, 2, 16), // large operand, large shift
            (i32::MIN, 3, 12), // most-negative operand
            (1, 1, 33),        // shift masked to 33 & 31 == 1
        ];
        for &(a, b, s) in cases {
            assert_eq!(
                run_fp(Op::MulFP, a, b, s).unwrap(),
                ref_mulfp(a, b, s),
                "MULFP({a}, {b}, {s})"
            );
        }
        // divfp: non-zero divisors; pre-scaled numerator needs the 64-bit width.
        let dcases: &[(i32, i32, i32)] = &[
            (256, 512, 8),     // (256<<8)/512 == 128
            (i32::MAX, 3, 16), // (MAX<<16) overflows i32 before the divide
            (-1000, 7, 8),     // signed, truncates toward zero
            (5, -2, 33),       // shift masked; signed divisor
        ];
        for &(a, b, s) in dcases {
            assert_eq!(
                run_fp(Op::DivFP, a, b, s).unwrap(),
                ref_divfp(a, b, s),
                "DIVFP({a}, {b}, {s})"
            );
        }
    }

    #[test]
    fn divfp_by_zero_traps() {
        assert_eq!(run_fp(Op::DivFP, 256, 0, 8).unwrap_err(), Trap::DivByZero);
    }

    #[test]
    fn bitwise_ops_match_reference_semantics() {
        // For each op, push (a, b), apply, store to global[0], and check the
        // result against Rust's own operators — including the arithmetic (Shr)
        // vs logical (UShr) distinction on a negative value.
        let l = OpLayout::derive(TEST_SEED);
        let a: i32 = -1000003;
        let cases: &[(Op, i32, i32)] = &[
            (Op::BAnd, 0xFF, a & 0xFF),
            (Op::BOr, 0x100, a | 0x100),
            (Op::BXor, 0x0F, a ^ 0x0F),
            (Op::Shl, 3, a.wrapping_shl(3)),
            (Op::Shr, 4, a >> 4),
            (Op::UShr, 4, ((a as u32) >> 4) as i32),
        ];
        for &(bop, rhs, want) in cases {
            let mut code = Vec::new();
            code.push(b(&l, Op::PushI));
            emit_i32(&mut code, a);
            code.push(b(&l, Op::PushI));
            emit_i32(&mut code, rhs);
            code.push(b(&l, bop));
            code.push(b(&l, Op::StoreG));
            emit_u16(&mut code, 0);
            code.push(b(&l, Op::Halt));
            let m = Module::parse(&module_bytes(1, code)).unwrap();
            let mut vm = Vm::new(m);
            vm.tick().unwrap();
            assert_eq!(vm.get_global(0), want, "op {bop:?} with rhs {rhs}");
        }
    }

    #[test]
    fn over_copies_second_from_top() {
        // [a b] -> OVER -> [a b a]; store top (a) and next (b) to see the layout.
        let l = OpLayout::derive(TEST_SEED);
        let (a, bb): (i32, i32) = (7, 11);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, a);
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, bb);
        code.push(b(&l, Op::Over)); // stack: a b a
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0); // g0 = a (top)
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 1); // g1 = b
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 2); // g2 = a
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(3, code)).unwrap();
        let mut vm = Vm::new(m);
        vm.tick().unwrap();
        assert_eq!(vm.get_global(0), a);
        assert_eq!(vm.get_global(1), bb);
        assert_eq!(vm.get_global(2), a);
    }

    #[test]
    fn over_on_short_stack_underflows() {
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 1); // only one value
        code.push(b(&l, Op::Over));
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::StackUnderflow);
    }

    #[test]
    fn swap_exchanges_top_two() {
        // [a b] -> SWAP -> [b a]; store top then next to observe the order.
        let l = OpLayout::derive(TEST_SEED);
        let (a, bb): (i32, i32) = (7, 11);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, a);
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, bb); // a b
        code.push(b(&l, Op::Swap)); // b a
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0); // g0 = a (top)
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 1); // g1 = b
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(2, code)).unwrap();
        let mut vm = Vm::new(m);
        vm.tick().unwrap();
        assert_eq!(vm.get_global(0), a);
        assert_eq!(vm.get_global(1), bb);
    }

    #[test]
    fn swap_on_short_stack_underflows() {
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 1);
        code.push(b(&l, Op::Swap));
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::StackUnderflow);
    }

    #[test]
    fn xor_mba_sequence_is_exact_for_edge_i32s() {
        // M29 rewrites `a ^ b` (operands already on the stack as `a b`) into the
        // exact MBA identity a^b == (a + b) - 2*(a & b), realized stack-locally
        // with the new OVER/SWAP shuffles and no temp slot:
        //   a b                          operands as codegen left them
        //   OVER OVER   -> a b a b
        //   SWAP        -> a b b a
        //   BAnd        -> a b (a&b)
        //   DUP         -> a b (a&b) (a&b)
        //   ADD         -> a b (2*(a&b))
        //   SUB         -> a (b - 2*(a&b))
        //   ADD         -> (a + b - 2*(a&b))  == a ^ b
        // Exact for every i32 under the VM's wrapping add/sub (mirrors the
        // assembler's emitted shape). Verify across edge pairs.
        let l = OpLayout::derive(TEST_SEED);
        let pairs: &[(i32, i32)] = &[
            (0, 0),
            (-1, -1),
            (i32::MIN, i32::MAX),
            (123456, -654321),
            (i32::MIN, i32::MIN),
            (-1, i32::MIN),
            (i32::MAX, i32::MAX),
            (0x5555_5555u32 as i32, 0x3333_3333),
        ];
        for &(a, c) in pairs {
            let mut code = Vec::new();
            code.push(b(&l, Op::PushI));
            emit_i32(&mut code, a);
            code.push(b(&l, Op::PushI));
            emit_i32(&mut code, c); // a c
            code.push(b(&l, Op::Over)); // a c a
            code.push(b(&l, Op::Over)); // a c a c
            code.push(b(&l, Op::Swap)); // a c c a
            code.push(b(&l, Op::BAnd)); // a c (a&c)
            code.push(b(&l, Op::Dup)); //  a c (a&c) (a&c)
            code.push(b(&l, Op::Add)); //  a c (2*(a&c))
            code.push(b(&l, Op::Sub)); //  a (c - 2*(a&c))
            code.push(b(&l, Op::Add)); //  (a + c - 2*(a&c))
            code.push(b(&l, Op::StoreG));
            emit_u16(&mut code, 0);
            code.push(b(&l, Op::Halt));
            let m = Module::parse(&module_bytes(1, code)).unwrap();
            let mut vm = Vm::new(m);
            vm.tick().unwrap();
            assert_eq!(vm.get_global(0), a ^ c, "MBA xor != a^c for ({a},{c})");
        }
    }

    #[test]
    fn shift_count_is_masked_to_five_bits() {
        // A shift count >= 32 must not panic (Rust would) — the VM masks & 31.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 1);
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 33); // 33 & 31 == 1
        code.push(b(&l, Op::Shl));
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0);
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        vm.tick().unwrap();
        assert_eq!(vm.get_global(0), 1 << 1);
    }

    #[test]
    fn emit_appends_draw_commands_in_push_order() {
        let l = OpLayout::derive(TEST_SEED);
        // emit [7, 11, 13] then [99]
        let mut code = Vec::new();
        for v in [7i32, 11, 13] {
            code.push(b(&l, Op::PushI));
            code.extend_from_slice(&v.to_le_bytes());
        }
        code.push(b(&l, Op::Emit));
        code.push(3u8);
        code.push(b(&l, Op::PushI));
        code.extend_from_slice(&99i32.to_le_bytes());
        code.push(b(&l, Op::Emit));
        code.push(1u8);
        code.push(b(&l, Op::Halt));

        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        vm.tick().unwrap();
        assert_eq!(vm.draw_buffer(), &[7, 11, 13, 99]);

        // a second tick clears the buffer first
        vm.tick().unwrap();
        assert_eq!(vm.draw_buffer(), &[7, 11, 13, 99]);
    }

    #[test]
    fn wrong_layout_seed_is_rejected_by_the_digest() {
        // The opcode encoding is per-build (keyed by layout_seed), and since v3
        // the digest covers the layout_seed too. So corrupting the seed field no
        // longer silently misreads the program — it fails the tamper check at
        // parse time. (This is strictly stronger than the old behavior, where a
        // bad seed merely produced garbage instructions.)
        let mut buf = damage_module();
        buf[10] ^= 0xFF; // corrupt the layout_seed field (offset 10..14)
        assert_eq!(Module::parse(&buf).unwrap_err(), Trap::BadDigest);
    }

    #[test]
    fn tampering_with_code_is_rejected_by_the_digest() {
        // Flip a byte in the code region (a "patch"): the digest must catch it.
        let mut buf = damage_module();
        let last = buf.len() - 1;
        buf[last] ^= 0x01; // corrupt the final (code) byte
        assert_eq!(Module::parse(&buf).unwrap_err(), Trap::BadDigest);
    }

    #[test]
    fn a_valid_module_passes_the_digest() {
        // Sanity: an untampered module parses (digest matches).
        assert!(Module::parse(&damage_module()).is_ok());
    }

    #[test]
    fn runtime_integrity_check_catches_an_in_memory_patch() {
        // Parse a valid module and run it once (first tick re-verifies and
        // passes). Then patch the live decrypted code in memory — simulating a
        // debugger NOP-ing out a bounds check — and run until the next periodic
        // re-check fires; it must trap with BadDigest instead of executing the
        // tampered code forever.
        let m = Module::parse(&damage_module()).unwrap();
        let mut vm = Vm::new(m);
        vm.set_global(0, 50);
        assert_eq!(vm.tick(), Ok(())); // first tick verifies, passes

        // Flip a code byte in memory (not on disk): the parse-time check already
        // passed, so only a runtime re-check can catch this. The code is stored
        // masked (code_enc); flipping a masked byte unmasks to a wrong plaintext
        // byte, exactly as an in-memory patch of the running code would.
        vm.module.code_enc[0] ^= 0x01;

        // Run up to the check interval; one of these ticks hits the re-check.
        let mut hit = Err(Trap::StepLimit);
        for _ in 0..=INTEGRITY_CHECK_INTERVAL {
            let r = vm.tick();
            if r == Err(Trap::BadDigest) {
                hit = r;
                break;
            }
        }
        assert_eq!(
            hit,
            Err(Trap::BadDigest),
            "runtime re-check must catch the patch"
        );
    }

    #[test]
    fn first_tick_verifies_integrity() {
        // The very first tick re-checks (counter starts at 0): a module whose
        // code is patched before it ever runs traps on tick 1.
        let m = Module::parse(&damage_module()).unwrap();
        let mut vm = Vm::new(m);
        vm.module.code_enc[0] ^= 0x01;
        assert_eq!(vm.tick(), Err(Trap::BadDigest));
    }

    #[test]
    fn code_is_masked_in_memory_between_ticks() {
        // The stored code must NOT equal the plaintext bytecode: a memory dump
        // between ticks sees masked bytes. Unmasking reproduces valid opcodes.
        let plain = {
            // Re-derive the plaintext code the module was built from.
            let buf = damage_module();
            // code starts after the 18-byte header + consts (0 here).
            buf[18..].to_vec()
        };
        let m = Module::parse(&damage_module()).unwrap();
        assert_ne!(m.code_enc, plain, "code must be masked in memory");
        let mut unmasked = Vec::new();
        m.unmask_code_into(&mut unmasked);
        assert_eq!(unmasked, plain, "unmasking restores the plaintext code");
    }

    #[test]
    fn a_tick_leaves_no_code_and_no_operands_behind() {
        // Every slot of both working buffers, the ones past the end included,
        // after a tick that ends normally, one that traps, and one refused by the
        // integrity check. The whole-memory search is a wasm-level test
        // (packages/compiler/test/memory.test.js).
        fn assert_wiped(vm: &mut Vm, when: &str) {
            assert!(!vm.code_scratch.is_empty(), "{when}: the tick unmasked");
            assert!(vm.code_scratch.iter().all(|&b| b == 0), "{when}: code");
            assert!(vm.stack.is_empty(), "{when}: stack");
            assert!(vm.stack.capacity() >= STACK_CAP, "{when}: never regrown");
            for slot in vm.stack.spare_capacity_mut() {
                // SAFETY: wipe_working_memory wrote every one of them.
                assert_eq!(unsafe { slot.assume_init() }, 0, "{when}: operand");
            }
        }
        let l = OpLayout::derive(TEST_SEED);
        // global[0] = 77 / global[1]
        let mut code = vec![b(&l, Op::PushI)];
        code.extend_from_slice(&77i32.to_le_bytes());
        code.push(b(&l, Op::LoadG));
        code.extend_from_slice(&1u16.to_le_bytes());
        code.push(b(&l, Op::Div));
        code.push(b(&l, Op::StoreG));
        code.extend_from_slice(&0u16.to_le_bytes());
        code.push(b(&l, Op::Halt));

        let mut vm = Vm::new(Module::parse(&module_bytes(2, code)).unwrap());
        vm.set_global(1, 7);
        assert_eq!(vm.tick(), Ok(()));
        assert_eq!(vm.get_global(0), 11);
        assert_wiped(&mut vm, "ok");
        vm.set_global(1, 0);
        assert_eq!(vm.tick(), Err(Trap::DivByZero));
        assert_wiped(&mut vm, "trap");
        vm.module.code_enc[0] ^= 1;
        vm.ticks_since_check = 0;
        assert_eq!(vm.tick(), Err(Trap::BadDigest));
        assert_wiped(&mut vm, "refused");
    }

    #[test]
    fn the_digest_does_not_depend_on_how_its_input_is_split() {
        let bytes: Vec<u8> = (0..64).map(|i| (i * 37 + 5) as u8).collect();
        for cut in 0..=bytes.len() {
            let mut d = op::Digest::new(TEST_SEED);
            d.update(&bytes[..cut]);
            d.update(&bytes[cut..]);
            assert_eq!(d.finish(), op::digest(TEST_SEED, &bytes));
        }
    }

    // --- M6: function support (CALL/RET + frame-relative locals) ---

    // Little helpers so the function-support tests read like assembly.
    fn emit_u16(code: &mut Vec<u8>, v: u16) {
        code.extend_from_slice(&v.to_le_bytes());
    }
    fn emit_i32(code: &mut Vec<u8>, v: i32) {
        code.extend_from_slice(&v.to_le_bytes());
    }

    #[test]
    fn call_and_return_add_two_numbers() {
        // global[0] = add(30, 12), where add(a,b){ return a+b; }
        // Layout: [tick body ...][add body @ADD_OFF ...]. CALL takes an absolute
        // code offset, so we build the body, note the offset, then append add.
        let l = OpLayout::derive(TEST_SEED);

        // --- add(a, b): a is local 0, b is local 1, no extra locals. ---
        let mut addf = Vec::new();
        addf.push(b(&l, Op::LoadL));
        emit_u16(&mut addf, 0); // a
        addf.push(b(&l, Op::LoadL));
        emit_u16(&mut addf, 1); // b
        addf.push(b(&l, Op::Add));
        addf.push(b(&l, Op::Ret));

        // --- tick body: push 30, 12; CALL add; STOREG 0; HALT. ---
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 30);
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 12);
        code.push(b(&l, Op::Call)); // addr filled below
        let call_addr_at = code.len();
        emit_u16(&mut code, 0); // placeholder
        code.push(2u8); // nargs
        code.push(0u8); // nlocals
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0);
        code.push(b(&l, Op::Halt));

        let add_off = code.len() as u16;
        code[call_addr_at] = (add_off & 0xff) as u8;
        code[call_addr_at + 1] = (add_off >> 8) as u8;
        code.extend_from_slice(&addf);

        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        vm.tick().unwrap();
        assert_eq!(vm.get_global(0), 42);
    }

    #[test]
    fn locals_are_frame_relative_and_dont_leak() {
        // f(x){ let t = x*x; return t + 1; }  then  global[0] = f(6) = 37.
        // Also run twice to prove the frame is torn down cleanly each call.
        let l = OpLayout::derive(TEST_SEED);

        // f: param x = local 0; local t = local 1 (one extra local).
        let mut f = Vec::new();
        f.push(b(&l, Op::LoadL));
        emit_u16(&mut f, 0); // x
        f.push(b(&l, Op::LoadL));
        emit_u16(&mut f, 0); // x
        f.push(b(&l, Op::Mul));
        f.push(b(&l, Op::StoreL));
        emit_u16(&mut f, 1); // t = x*x
        f.push(b(&l, Op::LoadL));
        emit_u16(&mut f, 1); // t
        f.push(b(&l, Op::PushI));
        emit_i32(&mut f, 1);
        f.push(b(&l, Op::Add));
        f.push(b(&l, Op::Ret));

        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 6);
        code.push(b(&l, Op::Call));
        let at = code.len();
        emit_u16(&mut code, 0);
        code.push(1u8); // nargs
        code.push(1u8); // nlocals (t)
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0);
        code.push(b(&l, Op::Halt));
        let off = code.len() as u16;
        code[at] = (off & 0xff) as u8;
        code[at + 1] = (off >> 8) as u8;
        code.extend_from_slice(&f);

        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        vm.tick().unwrap();
        assert_eq!(vm.get_global(0), 37);
        vm.tick().unwrap(); // second tick: fresh frame, same result
        assert_eq!(vm.get_global(0), 37);
    }

    #[test]
    fn recursion_factorial() {
        // fact(n){ if (n <= 1) return 1; return n * fact(n-1); } ; global[0]=fact(5)=120
        let l = OpLayout::derive(TEST_SEED);

        // We need fact's own offset inside its body (recursive self-call), so
        // place fact right after the tick body and compute its offset first.
        // tick body size is fixed, so lay it out, then build fact referencing
        // its known start.
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 5);
        code.push(b(&l, Op::Call));
        let call_at = code.len();
        emit_u16(&mut code, 0);
        code.push(1u8); // nargs
        code.push(0u8); // nlocals
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0);
        code.push(b(&l, Op::Halt));

        let fact_off = code.len();
        code[call_at] = (fact_off as u16 & 0xff) as u8;
        code[call_at + 1] = (fact_off as u16 >> 8) as u8;

        // fact body. n = local 0. Use JZ/JMP with absolute addrs we patch.
        // if (n <= 1) return 1; else return n * fact(n-1);
        let mut f = Vec::new();
        f.push(b(&l, Op::LoadL));
        emit_u16(&mut f, 0); // n
        f.push(b(&l, Op::PushI));
        emit_i32(&mut f, 1);
        f.push(b(&l, Op::Le)); // n <= 1
        f.push(b(&l, Op::Jz)); // if false, jump to recursive branch
        let jz_at = f.len();
        emit_u16(&mut f, 0); // patched to else-branch absolute addr
                             // then: return 1
        f.push(b(&l, Op::PushI));
        emit_i32(&mut f, 1);
        f.push(b(&l, Op::Ret));
        // else: return n * fact(n-1)
        let else_off = (fact_off + f.len()) as u16;
        f.push(b(&l, Op::LoadL));
        emit_u16(&mut f, 0); // n
        f.push(b(&l, Op::LoadL));
        emit_u16(&mut f, 0); // n
        f.push(b(&l, Op::PushI));
        emit_i32(&mut f, 1);
        f.push(b(&l, Op::Sub)); // n-1
        f.push(b(&l, Op::Call));
        let rec_at = f.len();
        emit_u16(&mut f, fact_off as u16); // self
        f.push(1u8); // nargs
        f.push(0u8); // nlocals
        f.push(b(&l, Op::Mul)); // n * fact(n-1)
        f.push(b(&l, Op::Ret));
        let _ = rec_at;

        // patch the JZ target to else_off (absolute)
        f[jz_at] = (else_off & 0xff) as u8;
        f[jz_at + 1] = (else_off >> 8) as u8;

        code.extend_from_slice(&f);

        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        vm.tick().unwrap();
        assert_eq!(vm.get_global(0), 120);
    }

    #[test]
    fn runaway_recursion_traps_with_call_overflow() {
        // loop(){ return loop(); } — unbounded self-recursion. Must trap with
        // CallOverflow (bounded by CALL_CAP), not blow the host stack.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::Call));
        let at = code.len();
        emit_u16(&mut code, 0);
        code.push(0u8); // nargs
        code.push(0u8); // nlocals
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0);
        code.push(b(&l, Op::Halt));
        let off = code.len();
        code[at] = (off as u16 & 0xff) as u8;
        code[at + 1] = (off as u16 >> 8) as u8;

        // loop: CALL loop (nargs 0, nlocals 0); RET
        let mut f = Vec::new();
        f.push(b(&l, Op::Call));
        emit_u16(&mut f, off as u16);
        f.push(0u8);
        f.push(0u8);
        f.push(b(&l, Op::Ret));
        code.extend_from_slice(&f);

        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::CallOverflow);
    }

    // --- M31: trap coverage ---
    //
    // Every Trap variant must have at least one test that proves the VM
    // actually produces it. The recoverable logic traps are already covered
    // elsewhere (div_by_zero_traps, over/swap_on_short_stack_underflows,
    // runaway_recursion_traps_with_call_overflow, the runtime e2e suite for
    // bad-global / step-limit / draw-overflow). The structural / corrupt-module
    // traps below had NO firing test before M31 — only classifyTrap() knew
    // their names. These construct the exact malformed module that triggers
    // each one. `module_bytes` always writes a VALID digest, so a module that
    // is byte-valid but semantically malformed reaches the intended runtime
    // trap instead of failing the digest first.

    #[test]
    fn rejects_bad_version() {
        // The digest covers buf[6..14] + body, NOT the version at buf[4..6], so
        // bumping the version alone still passes the digest and must be caught
        // by the explicit version check.
        let mut buf = damage_module();
        let bad = op::VERSION.wrapping_add(1).to_le_bytes();
        buf[4] = bad[0];
        buf[5] = bad[1];
        assert_eq!(Module::parse(&buf).unwrap_err(), Trap::BadVersion);
    }

    #[test]
    fn rejects_truncated_header() {
        // Anything shorter than the 18-byte header can't even be read.
        let buf = damage_module();
        for short in [0usize, 4, 13, 17] {
            assert_eq!(
                Module::parse(&buf[..short]).unwrap_err(),
                Trap::Truncated,
                "a {short}-byte buffer is truncated"
            );
        }
    }

    #[test]
    fn rejects_truncated_const_pool() {
        // Header claims 3 consts (12 bytes) but the body is empty: the declared
        // pool runs past the end of the buffer.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::Halt));
        // Build a module whose header says num_consts = 3 but ships no const
        // bytes, keeping the digest valid for that (malformed) shape.
        let mut meta = Vec::new();
        meta.extend_from_slice(&1u16.to_le_bytes()); // num_globals
        meta.extend_from_slice(&3u16.to_le_bytes()); // num_consts (a lie)
        meta.extend_from_slice(&TEST_SEED.to_le_bytes());
        let mut integrity = meta.clone();
        integrity.extend_from_slice(&code);
        let d = op::digest(TEST_SEED, &integrity);
        let mut buf = Vec::new();
        buf.extend_from_slice(&op::MAGIC);
        buf.extend_from_slice(&op::VERSION.to_le_bytes());
        buf.extend_from_slice(&meta);
        buf.extend_from_slice(&d.to_le_bytes());
        buf.extend_from_slice(&code);
        assert_eq!(Module::parse(&buf).unwrap_err(), Trap::Truncated);
    }

    #[test]
    fn pushc_out_of_range_traps_bad_const() {
        // PUSHC index 0 with an EMPTY const pool: the index is out of range.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushC));
        emit_u16(&mut code, 0); // const index 0, but num_consts = 0
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::BadConst);
    }

    #[test]
    fn jump_past_code_traps_bad_jump() {
        // JMP to an address at/after the end of the code: out of range.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::Jmp));
        emit_u16(&mut code, 0xFFFF); // far past any real code offset
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::BadJump);
    }

    #[test]
    fn unassigned_byte_traps_unknown_opcode() {
        // Find a physical byte that maps to NO logical op under this layout
        // (256 bytes, only NUM_OPS are assigned), place it in the code stream,
        // and it must decode to UnknownOpcode rather than run something.
        let l = OpLayout::derive(TEST_SEED);
        let unassigned = (0u16..=255)
            .map(|v| v as u8)
            .find(|&raw| l.decode(raw).is_none())
            .expect("some byte is unassigned when NUM_OPS < 256");
        let mut code = Vec::new();
        code.push(unassigned);
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::UnknownOpcode(unassigned));
    }

    // Run a Fuse: push a, b, k, FUSE, store to g0, HALT; return g0. (Operands are
    // named va/vb/vk here because `b` is the physical-byte helper in this module.)
    fn run_fuse(va: i32, vb: i32, vk: i32) -> i32 {
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        for v in [va, vb, vk] {
            code.push(b(&l, Op::PushI));
            code.extend_from_slice(&v.to_le_bytes());
        }
        code.push(b(&l, Op::Fuse));
        code.push(b(&l, Op::StoreG));
        code.extend_from_slice(&0u16.to_le_bytes());
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        vm.tick().unwrap();
        vm.get_global(0)
    }

    #[test]
    fn fuse_selects_each_pure_arithmetic_semantic_by_key() {
        // M45-B/M45-C: Fuse folds the pure-arithmetic pool and emits select(k)(a,b).
        // The pool order is the shared contract 0=ADD 1=SUB 2=MUL 3=BAND 4=BOR
        // 5=BXOR 6=SHL 7=SHR; k picks the entry by (k & 7). Check every entry is
        // reachable and bit-exact against the base op over a signed-edge grid. The
        // shifts mask the count to 5 bits like h_shl/h_shr.
        let pool: [(&str, fn(i32, i32) -> i32); 8] = [
            ("ADD", |a, b| a.wrapping_add(b)),
            ("SUB", |a, b| a.wrapping_sub(b)),
            ("MUL", |a, b| a.wrapping_mul(b)),
            ("BAND", |a, b| a & b),
            ("BOR", |a, b| a | b),
            ("BXOR", |a, b| a ^ b),
            ("SHL", |a, b| a.wrapping_shl((b & 31) as u32)),
            ("SHR", |a, b| a.wrapping_shr((b & 31) as u32)),
        ];
        let grid = [
            0i32,
            1,
            -1,
            2,
            255,
            -256,
            0x7fff_ffff,
            -0x8000_0000,
            0x4000_0000,
            7,
            -7,
            123_456,
        ];
        for (idx, (name, f)) in pool.iter().enumerate() {
            for &a in &grid {
                for &bb in &grid {
                    let got = run_fuse(a, bb, idx as i32);
                    assert_eq!(got, f(a, bb), "Fuse idx {idx} ({name}) a={a} b={bb}");
                }
            }
        }
    }

    #[test]
    fn fuse_key_low_bits_select_so_negatives_and_wrap_stay_in_range() {
        // The selector must be total over all i32 keys with NO panic (panic=abort)
        // and NO out-of-bounds index. idx = k & 7, so negatives and the signed
        // edges map in range by their low 3 bits (two's complement: -1 & 7 == 7).
        let (a, b) = (0x1234_5678_i32, -0x0abc_def0_i32);
        let sh = (b & 31) as u32;
        let base = [
            a.wrapping_add(b),
            a.wrapping_sub(b),
            a.wrapping_mul(b),
            a & b,
            a | b,
            a ^ b,
            a.wrapping_shl(sh),
            a.wrapping_shr(sh),
        ];
        for k in [
            0i32,
            5,
            7,
            8,
            15,
            -1,
            -7,
            -8,
            -9,
            0x7fff_ffff,
            -0x8000_0000,
            123_457,
            -123_457,
        ] {
            let idx = (k & 7) as usize;
            assert_eq!(run_fuse(a, b, k), base[idx], "Fuse key {k} -> idx {idx}");
        }
    }

    #[test]
    fn fuse_underflows_on_a_short_stack() {
        // Fuse pops three (a, b, k); with fewer it must underflow-trap, not panic.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        code.extend_from_slice(&1i32.to_le_bytes());
        code.push(b(&l, Op::PushI));
        code.extend_from_slice(&2i32.to_le_bytes());
        code.push(b(&l, Op::Fuse)); // only two on the stack, needs three
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::StackUnderflow);
    }

    // M47: run a single ISQRT over `x` through the real VM and return the result.
    fn run_isqrt(x: i32) -> i32 {
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, x);
        code.push(b(&l, Op::Isqrt));
        code.push(b(&l, Op::StoreG));
        code.extend_from_slice(&0u16.to_le_bytes());
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        vm.tick().unwrap();
        vm.get_global(0)
    }

    // An independent oracle: floor(sqrt(x)) via f64, corrected at the boundary so
    // f64 rounding can never make it disagree with the exact integer result.
    fn isqrt_oracle(x: i32) -> i32 {
        if x < 0 {
            return 0;
        }
        let x = x as i64;
        let mut r = (x as f64).sqrt() as i64;
        while (r + 1) * (r + 1) <= x {
            r += 1;
        }
        while r * r > x {
            r -= 1;
        }
        r as i32
    }

    #[test]
    fn isqrt_matches_the_oracle_including_squares_and_boundaries() {
        // Exhaustive over a dense low range, every perfect square and its
        // neighbors up to the max representable root, and the i32 ceiling.
        for x in 0..=100_000i32 {
            assert_eq!(run_isqrt(x), isqrt_oracle(x), "isqrt({x})");
        }
        for r in 0..=46_340i64 {
            let sq = r * r;
            for d in [-1i64, 0, 1] {
                let x = sq + d;
                if (0..=i32::MAX as i64).contains(&x) {
                    let x = x as i32;
                    assert_eq!(run_isqrt(x), isqrt_oracle(x), "isqrt({x}) near {r}^2");
                }
            }
        }
        for x in [i32::MAX, i32::MAX - 1, 2_147_395_600, 2_147_395_599] {
            assert_eq!(run_isqrt(x), isqrt_oracle(x), "isqrt({x})");
        }
        // isqrt(i32::MAX) is the largest possible result and must fit in i32.
        assert_eq!(run_isqrt(i32::MAX), 46_340);
    }

    #[test]
    fn isqrt_of_a_negative_is_zero_and_never_traps() {
        // The chosen contract: x < 0 -> 0. It is branch-free (a sign mask), so it
        // must be total for every negative input including i32::MIN, no trap.
        for x in [-1, -2, -100, -46_340, -2_147_483_647, i32::MIN] {
            assert_eq!(run_isqrt(x), 0, "isqrt({x}) clamps to 0");
        }
    }

    #[test]
    fn isqrt_underflows_on_an_empty_stack() {
        // ISQRT pops one value; with none it must underflow-trap, not panic.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::Isqrt));
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::StackUnderflow);
    }

    // M84: run a single MULDIV through the real VM.
    fn try_muldiv(a: i32, b_: i32, d: i32, mode: i32) -> Result<i32, Trap> {
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        for v in [a, b_, d, mode] {
            code.push(b(&l, Op::PushI));
            emit_i32(&mut code, v);
        }
        code.push(b(&l, Op::MulDiv));
        code.push(b(&l, Op::StoreG));
        code.extend_from_slice(&0u16.to_le_bytes());
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        vm.tick()?;
        Ok(vm.get_global(0))
    }

    // The exact answer, from the definition of each rounding over 128-bit integers. All of
    // them go through one floor division, so this shares no step with the handler, which
    // corrects a truncated quotient.
    fn muldiv_oracle(a: i32, b: i32, d: i32, mode: i32) -> i32 {
        let sign = if d < 0 { -1 } else { 1 };
        let p = a as i128 * b as i128 * sign;
        let d = d as i128 * sign; // now positive, so div_euclid rounds down
        let v = match mode {
            0 if p < 0 => -((-p).div_euclid(d)),
            0 | 1 => p.div_euclid(d),
            2 => -((-p).div_euclid(d)),
            _ => (2 * p + d).div_euclid(2 * d), // floor(x + 1/2)
        };
        v as i32
    }

    #[test]
    fn muldiv_matches_the_oracle_in_every_rounding_mode() {
        let edges = [
            0,
            1,
            -1,
            2,
            -2,
            3,
            -3,
            7,
            -10,
            99,
            10_000,
            -46_341,
            65_536,
            1_500_000,
            1 << 30,
            -(1 << 30) - 1,
            i32::MAX,
            i32::MAX - 1,
            -i32::MAX,
            i32::MIN,
        ];
        for a in edges {
            for b in edges {
                for d in edges {
                    for mode in 0..4 {
                        let want = if d == 0 {
                            Err(Trap::DivByZero)
                        } else {
                            Ok(muldiv_oracle(a, b, d, mode))
                        };
                        assert_eq!(try_muldiv(a, b, d, mode), want, "{a} * {b} / {d}, {mode}");
                    }
                }
            }
        }
        // Every quotient of small numbers, where halves are common.
        for a in -40..=40 {
            for d in -12..=12 {
                for mode in 0..4 {
                    if d != 0 {
                        let want = Ok(muldiv_oracle(a, 1, d, mode));
                        assert_eq!(try_muldiv(a, 1, d, mode), want, "{a} / {d}, {mode}");
                    }
                }
            }
        }
    }

    #[test]
    fn muldiv_rounds_like_javascript() {
        // Spelled out, so that the handler and the oracle cannot share a wrong idea of
        // what the modes mean: [trunc, floor, ceil, round] of a / d.
        for (a, d, want) in [
            (7, 2, [3, 3, 4, 4]),
            (-7, 2, [-3, -4, -3, -3]),
            (7, -2, [-3, -4, -3, -3]),
            (-7, -2, [3, 3, 4, 4]),
            (1, 3, [0, 0, 1, 0]),
            (-1, 3, [0, -1, 0, 0]),
            (-2, 3, [0, -1, 0, -1]),
            (6, 3, [2, 2, 2, 2]),
            (-6, 3, [-2, -2, -2, -2]),
        ] {
            for (mode, want) in want.into_iter().enumerate() {
                assert_eq!(
                    try_muldiv(a, 1, d, mode as i32),
                    Ok(want),
                    "{a} / {d}, {mode}"
                );
            }
        }
        // A product far outside i32 whose quotient is not: 15% of 10,000,000.00.
        assert_eq!(try_muldiv(1_000_000_000, 1500, 10_000, 3), Ok(150_000_000));
    }

    #[test]
    fn muldiv_accepts_any_mode_and_traps_on_missing_operands() {
        // Only the low two bits of the mode count, so a corrupt module cannot panic here.
        for mode in [4, 5, -1, i32::MIN, i32::MAX] {
            let want = Ok(muldiv_oracle(-7, 1, 2, mode & 3));
            assert_eq!(try_muldiv(-7, 1, 2, mode), want, "mode {mode}");
        }
        for pushed in 0..4 {
            let l = OpLayout::derive(TEST_SEED);
            let mut code = Vec::new();
            for _ in 0..pushed {
                code.push(b(&l, Op::PushI));
                emit_i32(&mut code, 1);
            }
            code.push(b(&l, Op::MulDiv));
            code.push(b(&l, Op::Halt));
            let m = Module::parse(&module_bytes(0, code)).unwrap();
            let mut vm = Vm::new(m);
            assert_eq!(
                vm.tick().unwrap_err(),
                Trap::StackUnderflow,
                "{pushed} pushed"
            );
        }
    }

    // --- f64 core, slice 1 (S2): I2F / F2I / F2 on a separate f64 stack ------

    // Drive the f64 handlers directly (no full tick, so the f64 stack is not
    // wiped) and return the single f64 left on it. `ks` are the selectors for
    // the F2 ops; the kernel is: push each input i32, I2F it, then run the F2
    // ops folding left to right. With one input and no ops, returns I2F(inputs[0]).
    fn run_f2_chain(inputs: &[i32], ks: &[i32]) -> f64 {
        let l = OpLayout::derive(TEST_SEED);
        let m = Module::parse(&module_bytes(0, vec![b(&l, Op::Halt)])).unwrap();
        let mut vm = Vm::new(m);
        let mut pc = 0usize;
        for &x in inputs {
            vm.push(x).unwrap();
            h_i2f(&mut vm, &mut pc).unwrap();
        }
        for &k in ks {
            vm.push(k).unwrap();
            h_f2(&mut vm, &mut pc).unwrap();
        }
        assert_eq!(vm.fstack.len(), 1, "one f64 should remain");
        vm.fstack[0]
    }

    #[test]
    fn f64_round_trips_integer_values_through_i2f_f2i() {
        // Every i32 is exactly an f64, and ToInt32 of that f64 is the i32 back.
        let l = OpLayout::derive(TEST_SEED);
        for x in [
            0,
            1,
            -1,
            2,
            -2,
            255,
            -256,
            7,
            -7,
            123_456,
            i32::MAX,
            i32::MIN,
        ] {
            let mut code = Vec::new();
            code.push(b(&l, Op::PushI));
            emit_i32(&mut code, x);
            code.push(b(&l, Op::I2F));
            code.push(b(&l, Op::F2I));
            code.push(b(&l, Op::StoreG));
            emit_u16(&mut code, 0);
            code.push(b(&l, Op::Halt));
            let mut vm = Vm::new(Module::parse(&module_bytes(1, code)).unwrap());
            vm.tick().unwrap();
            assert_eq!(vm.get_global(0), x, "I2F then F2I of {x}");
        }
    }

    #[test]
    fn f64_binary_pool_is_bit_exact_over_a_grid() {
        // 0=add 1=sub 2=mul 3=div, selected by (k & 3). wasm f64 +-*/ is
        // correctly rounded, so the handler must equal native f64 to the bit,
        // including fractional results the i32 path could never produce.
        let grid = [0, 1, -1, 2, -2, 3, 5, -5, 10, 100, -100, 7, -7, 1_000_000];
        let ops: [(i32, fn(f64, f64) -> f64); 4] = [
            (0, |a, b| a + b),
            (1, |a, b| a - b),
            (2, |a, b| a * b),
            (3, |a, b| a / b),
        ];
        for &a in &grid {
            for &bb in &grid {
                for (k, f) in ops {
                    if k == 3 && bb == 0 {
                        continue; // zero divisor checked separately (IEEE, no trap)
                    }
                    let got = run_f2_chain(&[a, bb], &[k]);
                    let want = f(a as f64, bb as f64);
                    assert_eq!(got.to_bits(), want.to_bits(), "f2 k={k} a={a} b={bb}");
                }
            }
        }
        // A genuinely fractional chain: 1/3 then *3 is NOT exactly 1 in f64.
        let third = run_f2_chain(&[1, 3], &[3]);
        assert_eq!(third.to_bits(), (1.0_f64 / 3.0).to_bits());
        let back = run_f2_chain(&[1, 3, 3], &[3, 2]); // (1/3)*3
        assert_eq!(back.to_bits(), (1.0_f64 / 3.0 * 3.0).to_bits());
    }

    #[test]
    fn f64_selector_uses_only_low_two_bits_and_never_panics() {
        // k is masked (& 3), so any i32 selector is valid and in range.
        for k in [0, 1, 2, 3, 4, 7, -1, -4, i32::MAX, i32::MIN] {
            let got = run_f2_chain(&[7, 2], &[k]);
            let want: f64 = match (k & 3) as u8 {
                0 => 9.0,
                1 => 5.0,
                2 => 14.0,
                _ => 3.5,
            };
            assert_eq!(got.to_bits(), want.to_bits(), "k={k}");
        }
    }

    #[test]
    fn f64_division_by_zero_is_ieee_and_never_traps() {
        // Unlike the i32 Div (which traps DivByZero), f64 div yields ±Inf / NaN,
        // exactly as TypeScript's `/` does on doubles.
        assert_eq!(run_f2_chain(&[1, 0], &[3]), f64::INFINITY);
        assert_eq!(run_f2_chain(&[-1, 0], &[3]), f64::NEG_INFINITY);
        assert!(run_f2_chain(&[0, 0], &[3]).is_nan());
    }

    #[test]
    fn f2i_matches_javascript_toint32() {
        // JS ToInt32: NaN/±Inf -> 0; otherwise truncate toward zero then take
        // the low 32 bits (wrapping, NOT saturating like Rust's `as i32`).
        assert_eq!(to_int32(f64::NAN), 0);
        assert_eq!(to_int32(f64::INFINITY), 0);
        assert_eq!(to_int32(f64::NEG_INFINITY), 0);
        assert_eq!(to_int32(0.0), 0);
        assert_eq!(to_int32(-0.0), 0);
        assert_eq!(to_int32(3.9), 3); // toward zero
        assert_eq!(to_int32(-3.9), -3);
        assert_eq!(to_int32(2.5), 2);
        assert_eq!(to_int32(-2.5), -2);
        // Wrapping, not saturating: 2^31 wraps to i32::MIN; 2^32 wraps to 0.
        assert_eq!(to_int32(2_147_483_648.0), i32::MIN); // 2^31
        assert_eq!(to_int32(4_294_967_296.0), 0); // 2^32
        assert_eq!(to_int32(4_294_967_297.0), 1); // 2^32 + 1
        assert_eq!(to_int32(-2_147_483_649.0), i32::MAX); // -(2^31)-1
                                                          // Far out of range: `as i32` would saturate to i32::MAX; ToInt32 reduces
                                                          // mod 2^32. 1e21 is an exact f64 but not a multiple of 2^32, so it maps
                                                          // to a specific value — verified against Node: `1e21 | 0 === -559939584`.
        assert_eq!(to_int32(1e21), -559_939_584);
        // Exactly the i32 edges.
        assert_eq!(to_int32(i32::MAX as f64), i32::MAX);
        assert_eq!(to_int32(i32::MIN as f64), i32::MIN);
    }

    #[test]
    fn f64_ops_underflow_on_a_short_f64_stack() {
        // F2 needs two f64s + an i32 key; F2I needs one f64. With fewer they must
        // trap (StackUnderflow), not panic. Exercised through a real tick so the
        // decode path is covered too.
        let l = OpLayout::derive(TEST_SEED);
        // F2I with an empty f64 stack.
        let mut code = vec![b(&l, Op::F2I), b(&l, Op::Halt)];
        let mut vm = Vm::new(Module::parse(&module_bytes(0, code)).unwrap());
        assert_eq!(vm.tick().unwrap_err(), Trap::StackUnderflow);
        // F2 with only one f64 on the stack (plus its key).
        code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 5);
        code.push(b(&l, Op::I2F)); // one f64
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 0); // key
        code.push(b(&l, Op::F2)); // needs two f64s
        code.push(b(&l, Op::Halt));
        vm = Vm::new(Module::parse(&module_bytes(0, code)).unwrap());
        assert_eq!(vm.tick().unwrap_err(), Trap::StackUnderflow);
    }

    #[test]
    fn f64_stack_is_wiped_after_a_tick() {
        // The f64 stack holds unmasked intermediates; after a tick it must be
        // empty and its spare capacity zeroed, like the i32 stack.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        for x in [6, 4] {
            code.push(b(&l, Op::PushI));
            emit_i32(&mut code, x);
            code.push(b(&l, Op::I2F));
        }
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 0); // add
        code.push(b(&l, Op::F2));
        code.push(b(&l, Op::F2I));
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0);
        code.push(b(&l, Op::Halt));
        let mut vm = Vm::new(Module::parse(&module_bytes(1, code)).unwrap());
        vm.tick().unwrap();
        assert_eq!(vm.get_global(0), 10);
        assert!(vm.fstack.is_empty(), "f64 stack cleared");
        assert!(vm.fstack.capacity() >= STACK_CAP, "f64 stack never regrown");
        for slot in vm.fstack.spare_capacity_mut() {
            // SAFETY: wipe_working_memory wrote every one of them.
            assert_eq!(unsafe { slot.assume_init() }, 0.0, "f64 operand wiped");
        }
    }

    #[test]
    fn ret_without_a_frame_traps_bad_frame() {
        // RET at the top level (tick entry has no call frame) must trap, not
        // pop a non-existent frame. (This is the corrupt-module analogue of the
        // M19 fix, which routes a source-level early `return;` to HALT instead.)
        // RET first pops its return value, so push one — otherwise the empty
        // stack would surface as StackUnderflow before the missing frame is
        // even checked. With a value present, the *missing frame* is the fault.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 0); // a return value, so RET gets past its pop
        code.push(b(&l, Op::Ret));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::BadFrame);
    }

    #[test]
    fn last_trap_pc_is_max_before_any_trap() {
        // A clean run records no trap pc; the sentinel stays usize::MAX.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick(), Ok(()));
        assert_eq!(vm.last_trap_pc(), usize::MAX, "no trap => sentinel");
    }

    #[test]
    fn last_trap_pc_points_at_the_faulting_instruction() {
        // PUSHI 1; PUSHI 0; DIV; HALT  -> DIV traps DivByZero. last_trap_pc must
        // be the START offset of the DIV opcode (not where operand decode ended,
        // and not the HALT after it).
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 1);
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 0);
        let div_at = code.len(); // offset of the DIV opcode byte
        code.push(b(&l, Op::Div));
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::DivByZero);
        assert_eq!(
            vm.last_trap_pc(),
            div_at,
            "pc points at the DIV, not past it"
        );
    }

    #[test]
    fn last_tick_steps_counts_dispatched_instructions() {
        // M38: `last_tick_steps` is 0 before the first tick, then the number of
        // dispatched instructions the last tick ran. PUSHI 1; PUSHI 2; ADD; HALT
        // dispatches 4 instructions before HALT ends the loop.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 1);
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 2);
        code.push(b(&l, Op::Add));
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.last_tick_steps(), 0, "no steps before any tick");
        assert_eq!(vm.tick(), Ok(()));
        assert_eq!(
            vm.last_tick_steps(),
            4,
            "PUSHI, PUSHI, ADD, HALT = 4 dispatched steps"
        );
    }

    #[test]
    fn last_tick_steps_records_the_cost_up_to_a_trap() {
        // A trap records the steps run up to and including the faulting opcode.
        // PUSHI 1; PUSHI 0; DIV -> DivByZero on the 3rd dispatched instruction.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 1);
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 0);
        code.push(b(&l, Op::Div));
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::DivByZero);
        assert_eq!(
            vm.last_tick_steps(),
            3,
            "PUSHI, PUSHI, DIV = 3 steps to the trap"
        );
    }

    #[test]
    fn last_trap_pc_records_an_unknown_opcode_position() {
        // An unassigned physical byte traps UnknownOpcode at its own offset,
        // captured before pc advances past it. Precede it with a real PUSHI so
        // the recorded offset is non-zero (not trivially the entry pc).
        let l = OpLayout::derive(TEST_SEED);
        let unassigned = (0u16..=255)
            .map(|v| v as u8)
            .find(|&raw| l.decode(raw).is_none())
            .expect("some byte is unassigned when NUM_OPS < 256");
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 0);
        let bad_at = code.len(); // offset of the unassigned byte
        code.push(unassigned);
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::UnknownOpcode(unassigned));
        assert_eq!(vm.last_trap_pc(), bad_at, "pc points at the unknown byte");
    }

    #[test]
    fn deep_push_loop_traps_stack_overflow() {
        // A tiny loop that DUPs forever pushes past STACK_CAP long before the
        // step limit, trapping StackOverflow. Layout: PUSHI 1; L: DUP; JMP L.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, 1);
        let loop_at = code.len();
        code.push(b(&l, Op::Dup));
        code.push(b(&l, Op::Jmp));
        emit_u16(&mut code, loop_at as u16);
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::StackOverflow);
    }

    // --- arithmetic overflow edge cases ---
    //
    // `i32::MIN / -1`, `i32::MIN % -1`, and `-i32::MIN` all overflow i32 and
    // would panic under `/`, `%`, and unary `-`. On this panic=abort crate a
    // panic is a DoS, so the handlers use wrapping variants. These pin that the
    // VM returns the wrapped result and does NOT trap (b != 0, so not DivByZero).

    #[test]
    fn div_i32_min_by_neg_one_wraps_and_does_not_trap() {
        // i32::MIN / -1 == i32::MIN (wrapping), success (not DivByZero, no panic).
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, i32::MIN);
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, -1);
        code.push(b(&l, Op::Div));
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0);
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick(), Ok(()));
        assert_eq!(vm.get_global(0), i32::MIN);
    }

    #[test]
    fn mod_i32_min_by_neg_one_is_zero_and_does_not_trap() {
        // i32::MIN % -1 == 0 (wrapping), success.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, i32::MIN);
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, -1);
        code.push(b(&l, Op::Mod));
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0);
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick(), Ok(()));
        assert_eq!(vm.get_global(0), 0);
    }

    #[test]
    fn neg_i32_min_wraps_to_i32_min() {
        // -i32::MIN overflows; the Neg op wraps back to i32::MIN, no panic/trap.
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::PushI));
        emit_i32(&mut code, i32::MIN);
        code.push(b(&l, Op::Neg));
        code.push(b(&l, Op::StoreG));
        emit_u16(&mut code, 0);
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(1, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick(), Ok(()));
        assert_eq!(vm.get_global(0), i32::MIN);
    }
}
