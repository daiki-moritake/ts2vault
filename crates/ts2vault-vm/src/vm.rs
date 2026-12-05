//! The custom-instruction-set stack machine.
//!
//! A `Module` is parsed from a decrypted `.b2v` byte buffer. `Vm` holds the
//! module plus the mutable global/state slots and runs one "tick" (code start
//! to HALT) per `tick()` call. Globals are the only state the JS boundary ever
//! touches; the operand stack lives entirely inside the VM.

use crate::opcodes as op;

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
}

/// Hard cap on executed instructions per tick — stops a crafted/corrupt module
/// from spinning forever. Generous for real game-logic ticks.
const STEP_LIMIT: u32 = 1_000_000;
const STACK_CAP: usize = 1024;

#[derive(Debug)]
pub struct Module {
    pub num_globals: usize,
    consts: Vec<i32>,
    code: Vec<u8>,
}

impl Module {
    /// Parse a *decrypted* module buffer. Validates header and bounds.
    pub fn parse(buf: &[u8]) -> Result<Module, Trap> {
        if buf.len() < 10 {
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

        let consts_start: usize = 10;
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
        })
    }
}

pub struct Vm {
    module: Module,
    globals: Vec<i32>,
    stack: Vec<i32>,
}

impl Vm {
    pub fn new(module: Module) -> Vm {
        let g = module.num_globals;
        Vm {
            module,
            globals: vec![0; g],
            stack: Vec::with_capacity(64),
        }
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
        let mut pc: usize = 0;
        let mut steps: u32 = 0;
        self.stack.clear();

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

        loop {
            steps += 1;
            if steps > STEP_LIMIT {
                return Err(Trap::StepLimit);
            }
            if pc >= code.len() {
                return Err(Trap::Truncated);
            }
            let opcode = code[pc];
            pc += 1;

            match opcode {
                op::HALT => return Ok(()),

                op::PUSHC => {
                    let idx = u16op!();
                    let c = *self.module.consts.get(idx).ok_or(Trap::BadConst)?;
                    push!(c);
                }
                op::PUSHI => {
                    let v = i32op!();
                    push!(v);
                }
                op::LOADG => {
                    let idx = u16op!();
                    let v = *self.globals.get(idx).ok_or(Trap::BadGlobal)?;
                    push!(v);
                }
                op::STOREG => {
                    let idx = u16op!();
                    let v = pop!();
                    *self.globals.get_mut(idx).ok_or(Trap::BadGlobal)? = v;
                }
                op::DUP => {
                    let v = *self.stack.last().ok_or(Trap::StackUnderflow)?;
                    push!(v);
                }
                op::DROP => {
                    pop!();
                }

                op::ADD => { let b = pop!(); let a = pop!(); push!(a.wrapping_add(b)); }
                op::SUB => { let b = pop!(); let a = pop!(); push!(a.wrapping_sub(b)); }
                op::MUL => { let b = pop!(); let a = pop!(); push!(a.wrapping_mul(b)); }
                op::DIV => {
                    let b = pop!(); let a = pop!();
                    if b == 0 { return Err(Trap::DivByZero); }
                    push!(a.wrapping_div(b));
                }
                op::MOD => {
                    let b = pop!(); let a = pop!();
                    if b == 0 { return Err(Trap::DivByZero); }
                    push!(a.wrapping_rem(b));
                }
                op::NEG => { let a = pop!(); push!(a.wrapping_neg()); }
                op::MIN => { let b = pop!(); let a = pop!(); push!(a.min(b)); }
                op::MAX => { let b = pop!(); let a = pop!(); push!(a.max(b)); }

                op::EQ => { let b = pop!(); let a = pop!(); push!((a == b) as i32); }
                op::NE => { let b = pop!(); let a = pop!(); push!((a != b) as i32); }
                op::LT => { let b = pop!(); let a = pop!(); push!((a < b) as i32); }
                op::LE => { let b = pop!(); let a = pop!(); push!((a <= b) as i32); }
                op::GT => { let b = pop!(); let a = pop!(); push!((a > b) as i32); }
                op::GE => { let b = pop!(); let a = pop!(); push!((a >= b) as i32); }
                op::NOT => { let a = pop!(); push!((a == 0) as i32); }

                op::JMP => {
                    let addr = u16op!();
                    if addr >= code.len() { return Err(Trap::BadJump); }
                    pc = addr;
                }
                op::JZ => {
                    let addr = u16op!();
                    let v = pop!();
                    if v == 0 {
                        if addr >= code.len() { return Err(Trap::BadJump); }
                        pc = addr;
                    }
                }
                op::JNZ => {
                    let addr = u16op!();
                    let v = pop!();
                    if v != 0 {
                        if addr >= code.len() { return Err(Trap::BadJump); }
                        pc = addr;
                    }
                }

                other => return Err(Trap::UnknownOpcode(other)),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::opcodes as op;

    // Hand-assemble a tiny module: global[0] = (global[0] - 20).max(0)
    // i.e. take 20 damage, clamp at zero.
    fn damage_module() -> Vec<u8> {
        let mut code = Vec::new();
        code.push(op::LOADG); code.extend_from_slice(&0u16.to_le_bytes()); // hp
        code.push(op::PUSHI); code.extend_from_slice(&20i32.to_le_bytes()); // dmg
        code.push(op::SUB);                                                // hp-dmg
        code.push(op::PUSHI); code.extend_from_slice(&0i32.to_le_bytes());  // 0
        code.push(op::MAX);                                                // max(.,0)
        code.push(op::STOREG); code.extend_from_slice(&0u16.to_le_bytes()); // hp=
        code.push(op::HALT);

        let mut buf = Vec::new();
        buf.extend_from_slice(&op::MAGIC);
        buf.extend_from_slice(&op::VERSION.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes()); // num_globals
        buf.extend_from_slice(&0u16.to_le_bytes()); // num_consts
        buf.extend_from_slice(&code);
        buf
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
        let mut code = Vec::new();
        code.push(op::PUSHI); code.extend_from_slice(&10i32.to_le_bytes());
        code.push(op::PUSHI); code.extend_from_slice(&0i32.to_le_bytes());
        code.push(op::DIV);
        code.push(op::HALT);
        let mut buf = Vec::new();
        buf.extend_from_slice(&op::MAGIC);
        buf.extend_from_slice(&op::VERSION.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&code);
        let m = Module::parse(&buf).unwrap();
        let mut vm = Vm::new(m);
        assert_eq!(vm.tick().unwrap_err(), Trap::DivByZero);
    }
}
