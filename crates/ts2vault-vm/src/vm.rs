//! The custom-instruction-set stack machine.
//!
//! A `Module` is parsed from a decrypted `.b2v` byte buffer. `Vm` holds the
//! module plus the mutable global/state slots and runs one "tick" (code start
//! to HALT) per `tick()` call. Globals are the only state the JS boundary ever
//! touches; the operand stack lives entirely inside the VM.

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
}

/// Hard cap on executed instructions per tick — stops a crafted/corrupt module
/// from spinning forever. Generous for real game-logic ticks.
const STEP_LIMIT: u32 = 1_000_000;
const STACK_CAP: usize = 1024;
/// Max i32 entries in the per-tick draw-command buffer.
const DRAW_CAP: usize = 65_536;

#[derive(Debug)]
pub struct Module {
    pub num_globals: usize,
    consts: Vec<i32>,
    code: Vec<u8>,
    layout: OpLayout,
}

impl Module {
    /// Parse a *decrypted* module buffer. Validates header and bounds, and
    /// derives the per-build opcode layout from the header's `layout_seed`.
    pub fn parse(buf: &[u8]) -> Result<Module, Trap> {
        // header is 14 bytes in v2 (adds a u32 layout_seed at offset 10)
        const HEADER: usize = 14;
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

        let consts_start: usize = HEADER;
        let consts_bytes = num_consts
            .checked_mul(4)
            .ok_or(Trap::Truncated)?;
        let code_start = consts_start
            .checked_add(consts_bytes)
            .ok_or(Trap::Truncated)?;
        if buf.len() < code_start {
            return Err(Trap::Truncated);
        }

        let mut consts = Vec::with_capacity(num_consts);
        for i in 0..num_consts {
            let o = consts_start + i * 4;
            consts.push(i32::from_le_bytes([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]));
        }

        Ok(Module {
            num_globals,
            consts,
            code: buf[code_start..].to_vec(),
            layout: OpLayout::derive(layout_seed),
        })
    }
}

/// What a handler tells the dispatch loop to do next.
enum Cont {
    Go,
    Halt,
}

/// A bytecode handler. Takes the VM and a mutable program counter (already past
/// the opcode byte), reads any operand, mutates VM state, and returns control
/// flow. Jumps set `*pc` directly.
type Handler = fn(&mut Vm, &mut usize) -> Result<Cont, Trap>;

pub struct Vm {
    module: Module,
    globals: Vec<i32>,
    stack: Vec<i32>,
    /// Draw commands appended by EMIT during a tick; read by the host after.
    /// Each command is `[tag, arg0, arg1, ...]`; the VM is agnostic to meaning.
    draw: Vec<i32>,
    /// Indirect dispatch table, filled at construction from the module's
    /// per-build `dispatch` permutation. `handlers[layout.dispatch[slot]]` is
    /// the handler for logical opcode `slot`. Because the table is populated
    /// from runtime (seed-derived) data, the compiler cannot fold the indirect
    /// call back into a static jump table — a decompiler sees `call_indirect`
    /// through a runtime-built table, not a labelled `br_table`.
    handlers: [Handler; op::NUM_OPS],
}

impl Vm {
    pub fn new(module: Module) -> Vm {
        let g = module.num_globals;

        // Handlers in canonical (logical slot) order, then scattered into the
        // table at their per-build positions.
        let canonical: [Handler; op::NUM_OPS] = [
            h_halt, h_pushc, h_pushi, h_loadg, h_storeg, h_dup, h_drop,
            h_add, h_sub, h_mul, h_div, h_mod, h_neg, h_min, h_max,
            h_eq, h_ne, h_lt, h_le, h_gt, h_ge, h_not,
            h_jmp, h_jz, h_jnz, h_emit, h_loadi, h_storei,
        ];
        let mut handlers: [Handler; op::NUM_OPS] = [h_halt; op::NUM_OPS];
        for slot in 0..op::NUM_OPS {
            handlers[module.layout.dispatch[slot] as usize] = canonical[slot];
        }

        Vm {
            module,
            globals: vec![0; g],
            stack: Vec::with_capacity(64),
            draw: Vec::new(),
            handlers,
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
        let mut pc: usize = 0;
        let mut steps: u32 = 0;
        self.stack.clear();
        self.draw.clear();

        loop {
            steps += 1;
            if steps > STEP_LIMIT {
                return Err(Trap::StepLimit);
            }
            let code_len = self.module.code.len();
            if pc >= code_len {
                return Err(Trap::Truncated);
            }
            let raw = self.module.code[pc];
            pc += 1;
            // physical byte -> logical slot -> table index -> handler
            let slot = match self.module.layout.decode(raw) {
                Some(logical_op) => logical_op as usize,
                None => return Err(Trap::UnknownOpcode(raw)),
            };
            let idx = self.module.layout.dispatch[slot] as usize;
            let handler = self.handlers[idx]; // fn pointer (Copy), borrow ends here
            match handler(self, &mut pc)? {
                Cont::Go => {}
                Cont::Halt => return Ok(()),
            }
        }
    }
}

// --- operand readers (free fns so handlers stay small) ---

#[inline]
fn read_u16(vm: &Vm, pc: &mut usize) -> Result<usize, Trap> {
    let code = &vm.module.code;
    if *pc + 2 > code.len() {
        return Err(Trap::Truncated);
    }
    let v = u16::from_le_bytes([code[*pc], code[*pc + 1]]);
    *pc += 2;
    Ok(v as usize)
}

#[inline]
fn read_i32(vm: &Vm, pc: &mut usize) -> Result<i32, Trap> {
    let code = &vm.module.code;
    if *pc + 4 > code.len() {
        return Err(Trap::Truncated);
    }
    let v = i32::from_le_bytes([code[*pc], code[*pc + 1], code[*pc + 2], code[*pc + 3]]);
    *pc += 4;
    Ok(v)
}

#[inline]
fn read_u8(vm: &Vm, pc: &mut usize) -> Result<usize, Trap> {
    let code = &vm.module.code;
    if *pc + 1 > code.len() {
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
    let c = *vm.module.consts.get(idx).ok_or(Trap::BadConst)?;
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

fn h_dup(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    let v = *vm.stack.last().ok_or(Trap::StackUnderflow)?;
    vm.push(v)?;
    Ok(Cont::Go)
}

fn h_drop(vm: &mut Vm, _pc: &mut usize) -> Result<Cont, Trap> {
    vm.pop()?;
    Ok(Cont::Go)
}

fn h_emit(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let argc = read_u8(vm, pc)?;
    if vm.draw.len() + argc > DRAW_CAP {
        return Err(Trap::DrawOverflow);
    }
    let base = vm.draw.len();
    vm.draw.resize(base + argc, 0);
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
    if addr >= vm.module.code.len() {
        return Err(Trap::BadJump);
    }
    *pc = addr;
    Ok(Cont::Go)
}

fn h_jz(vm: &mut Vm, pc: &mut usize) -> Result<Cont, Trap> {
    let addr = read_u16(vm, pc)?;
    let v = vm.pop()?;
    if v == 0 {
        if addr >= vm.module.code.len() {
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
        if addr >= vm.module.code.len() {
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

    // Wrap code bytes in a v2 header carrying the layout seed.
    fn module_bytes(num_globals: u16, code: Vec<u8>) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&op::MAGIC);
        buf.extend_from_slice(&op::VERSION.to_le_bytes());
        buf.extend_from_slice(&num_globals.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes()); // num_consts
        buf.extend_from_slice(&TEST_SEED.to_le_bytes()); // layout_seed
        buf.extend_from_slice(&code);
        buf
    }

    // global[0] = (global[0] - 20).max(0): take 20 damage, clamp at zero.
    fn damage_module() -> Vec<u8> {
        let l = OpLayout::derive(TEST_SEED);
        let mut code = Vec::new();
        code.push(b(&l, Op::LoadG)); code.extend_from_slice(&0u16.to_le_bytes());
        code.push(b(&l, Op::PushI)); code.extend_from_slice(&20i32.to_le_bytes());
        code.push(b(&l, Op::Sub));
        code.push(b(&l, Op::PushI)); code.extend_from_slice(&0i32.to_le_bytes());
        code.push(b(&l, Op::Max));
        code.push(b(&l, Op::StoreG)); code.extend_from_slice(&0u16.to_le_bytes());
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
        code.push(b(&l, Op::PushI)); code.extend_from_slice(&10i32.to_le_bytes());
        code.push(b(&l, Op::PushI)); code.extend_from_slice(&0i32.to_le_bytes());
        code.push(b(&l, Op::Div));
        code.push(b(&l, Op::Halt));
        let m = Module::parse(&module_bytes(0, code)).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::DivByZero);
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
    fn wrong_layout_seed_misreads_the_program() {
        // Same code bytes, but a module header claiming a different layout seed
        // decodes the bytes as different (or invalid) instructions — proving the
        // opcode encoding is per-build.
        let mut buf = damage_module();
        // corrupt the layout_seed field (offset 10..14) to a different value
        buf[10] ^= 0xFF;
        let m = Module::parse(&buf).unwrap();
        let mut vm = Vm::new(m);
        vm.set_global(0, 50);
        // Overwhelmingly likely to trap or compute something other than 30.
        let r = vm.tick();
        let wrong = r.is_err() || vm.get_global(0) != 30;
        assert!(wrong, "a different layout seed must not reproduce the logic");
    }
}
