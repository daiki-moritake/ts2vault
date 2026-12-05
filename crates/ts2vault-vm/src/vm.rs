//! The custom-instruction-set stack machine.
//!
//! A `Module` is parsed from a decrypted `.b2v` byte buffer. `Vm` holds the
//! module plus the mutable global/state slots and runs one "tick" (code start
//! to HALT) per `tick()` call. Globals are the only state the JS boundary ever
//! touches; the operand stack lives entirely inside the VM.

use crate::opcodes::{self as op, Op, OpLayout};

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

pub struct Vm {
    module: Module,
    globals: Vec<i32>,
    stack: Vec<i32>,
    /// Draw commands appended by EMIT during a tick; read by the host after.
    /// Each command is `[tag, arg0, arg1, ...]`; the VM is agnostic to meaning.
    draw: Vec<i32>,
}

impl Vm {
    pub fn new(module: Module) -> Vm {
        let g = module.num_globals;
        Vm {
            module,
            globals: vec![0; g],
            stack: Vec::with_capacity(64),
            draw: Vec::new(),
        }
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
    #[allow(unused_assignments)] // pc advances are not read on the HALT/trap exit paths
    pub fn tick(&mut self) -> Result<(), Trap> {
        let code = &self.module.code;
        let layout = &self.module.layout;
        let mut pc: usize = 0;
        let mut steps: u32 = 0;
        self.stack.clear();
        self.draw.clear();

        macro_rules! pop {
            () => {
                self.stack.pop().ok_or(Trap::StackUnderflow)?
            };
        }
        macro_rules! push {
            ($v:expr) => {{
                if self.stack.len() >= STACK_CAP {
                    return Err(Trap::StackOverflow);
                }
                self.stack.push($v);
            }};
        }
        // Read a little-endian u16 operand at pc, advancing pc.
        macro_rules! u16op {
            () => {{
                if pc + 2 > code.len() {
                    return Err(Trap::Truncated);
                }
                let v = u16::from_le_bytes([code[pc], code[pc + 1]]);
                pc += 2;
                v as usize
            }};
        }
        macro_rules! i32op {
            () => {{
                if pc + 4 > code.len() {
                    return Err(Trap::Truncated);
                }
                let v = i32::from_le_bytes([code[pc], code[pc + 1], code[pc + 2], code[pc + 3]]);
                pc += 4;
                v
            }};
        }
        // Read a single-byte operand at pc, advancing pc.
        macro_rules! u8op {
            () => {{
                if pc + 1 > code.len() {
                    return Err(Trap::Truncated);
                }
                let v = code[pc];
                pc += 1;
                v as usize
            }};
        }

        loop {
            steps += 1;
            if steps > STEP_LIMIT {
                return Err(Trap::StepLimit);
            }
            if pc >= code.len() {
                return Err(Trap::Truncated);
            }
            let raw = code[pc];
            pc += 1;
            // Decode the physical byte to a logical opcode via the per-build
            // layout. An unmapped byte is an invalid instruction for this build.
            let opcode = layout.decode(raw).ok_or(Trap::UnknownOpcode(raw))?;

            match opcode {
                Op::Halt => return Ok(()),

                Op::PushC => {
                    let idx = u16op!();
                    let c = *self.module.consts.get(idx).ok_or(Trap::BadConst)?;
                    push!(c);
                }
                Op::PushI => {
                    let v = i32op!();
                    push!(v);
                }
                Op::LoadG => {
                    let idx = u16op!();
                    let v = *self.globals.get(idx).ok_or(Trap::BadGlobal)?;
                    push!(v);
                }
                Op::StoreG => {
                    let idx = u16op!();
                    let v = pop!();
                    *self.globals.get_mut(idx).ok_or(Trap::BadGlobal)? = v;
                }
                Op::Dup => {
                    let v = *self.stack.last().ok_or(Trap::StackUnderflow)?;
                    push!(v);
                }
                Op::Drop => {
                    pop!();
                }

                Op::Emit => {
                    // Pop `argc` values (top = last pushed) and append them to the
                    // draw buffer in push order: [v0, v1, ..., v_{argc-1}].
                    let argc = u8op!();
                    if self.draw.len() + argc > DRAW_CAP {
                        return Err(Trap::DrawOverflow);
                    }
                    let base = self.draw.len();
                    // reserve, then fill from the back as we pop
                    self.draw.resize(base + argc, 0);
                    for k in (0..argc).rev() {
                        let v = pop!();
                        self.draw[base + k] = v;
                    }
                }

                Op::Add => { let b = pop!(); let a = pop!(); push!(a.wrapping_add(b)); }
                Op::Sub => { let b = pop!(); let a = pop!(); push!(a.wrapping_sub(b)); }
                Op::Mul => { let b = pop!(); let a = pop!(); push!(a.wrapping_mul(b)); }
                Op::Div => {
                    let b = pop!(); let a = pop!();
                    if b == 0 { return Err(Trap::DivByZero); }
                    push!(a.wrapping_div(b));
                }
                Op::Mod => {
                    let b = pop!(); let a = pop!();
                    if b == 0 { return Err(Trap::DivByZero); }
                    push!(a.wrapping_rem(b));
                }
                Op::Neg => { let a = pop!(); push!(a.wrapping_neg()); }
                Op::Min => { let b = pop!(); let a = pop!(); push!(a.min(b)); }
                Op::Max => { let b = pop!(); let a = pop!(); push!(a.max(b)); }

                Op::Eq => { let b = pop!(); let a = pop!(); push!((a == b) as i32); }
                Op::Ne => { let b = pop!(); let a = pop!(); push!((a != b) as i32); }
                Op::Lt => { let b = pop!(); let a = pop!(); push!((a < b) as i32); }
                Op::Le => { let b = pop!(); let a = pop!(); push!((a <= b) as i32); }
                Op::Gt => { let b = pop!(); let a = pop!(); push!((a > b) as i32); }
                Op::Ge => { let b = pop!(); let a = pop!(); push!((a >= b) as i32); }
                Op::Not => { let a = pop!(); push!((a == 0) as i32); }

                Op::Jmp => {
                    let addr = u16op!();
                    if addr >= code.len() { return Err(Trap::BadJump); }
                    pc = addr;
                }
                Op::Jz => {
                    let addr = u16op!();
                    let v = pop!();
                    if v == 0 {
                        if addr >= code.len() { return Err(Trap::BadJump); }
                        pc = addr;
                    }
                }
                Op::Jnz => {
                    let addr = u16op!();
                    let v = pop!();
                    if v != 0 {
                        if addr >= code.len() { return Err(Trap::BadJump); }
                        pc = addr;
                    }
                }
            }
        }
    }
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
