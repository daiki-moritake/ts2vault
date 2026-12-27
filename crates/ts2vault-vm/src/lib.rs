//! ts2vault VM — wasm32 entry points.
//!
//! The exported ABI is deliberately minimal and opaque. Names are single
//! letters (`a`, `b`, `c`, ...) so a reverse engineer reading the wasm import
//! table sees no `loadModule` / `calculateDamage` hints. All data crosses the
//! boundary as raw bytes in the wasm linear memory; JS gets back only integers
//! (pointers / counts) and reads/writes the state window directly.
//!
//! Boundary protocol (see packages/runtime):
//!   1. JS calls `c(len)` to reserve a `len`-byte input region, gets a pointer.
//!   2. JS copies the encrypted `.b2v` bytes into memory at that pointer.
//!   3. JS calls `d(ptr, len, seed, nonce)` to load+decrypt+parse. Returns state
//!      ptr, or 0 on failure (why is in `l()`). The number of state slots is read
//!      via `e()`.
//!   4. JS reads/writes i32 state slots at the returned pointer.
//!   5. JS calls `f()` to run one tick. Returns 0 on success, nonzero trap code.

// The wasm ABI is a set of `extern "C"` entry points that JS calls with raw
// pointers into this module's linear memory (see the module doc above). They
// intentionally take `*const u8`/`*mut i32` and dereference them, which clippy
// flags as `not_unsafe_ptr_arg_deref` / wants `missing_safety_doc`. Marking the
// exports `unsafe` is not an option (they are the C ABI surface JS imports), so
// these two lints are allowed crate-wide; each raw-pointer deref is guarded by
// an explicit null/len check inside its own `unsafe` block.
#![allow(clippy::missing_safety_doc)]
#![allow(clippy::not_unsafe_ptr_arg_deref)]

mod crypto;
mod opcodes;
mod vm;

use vm::{Module, Trap, Vm};

/// Single global VM instance. A game has one logic module; keeping it in a
/// static avoids handing opaque handles across the boundary.
static mut VM: Option<Vm> = None;

/// Scratch buffer that JS writes the incoming (encrypted) module into.
static mut INBUF: Vec<u8> = Vec::new();

/// Map a trap to a small nonzero code for the JS side (0 = ok).
fn trap_code(t: &Trap) -> i32 {
    match t {
        Trap::BadMagic => 1,
        Trap::BadVersion => 2,
        Trap::Truncated => 3,
        Trap::StackUnderflow => 4,
        Trap::StackOverflow => 5,
        Trap::BadGlobal => 6,
        Trap::BadConst => 7,
        Trap::BadJump => 8,
        Trap::DivByZero => 9,
        Trap::UnknownOpcode(_) => 10,
        Trap::StepLimit => 11,
        Trap::DrawOverflow => 12,
        Trap::BadDigest => 13,
        Trap::CallOverflow => 14,
        Trap::BadFrame => 15,
    }
}

/// Upper bound on a module's byte length. A real module is far smaller: the
/// assembler caps code at 0xFFFF bytes (u16 jump targets) and the constant pool
/// at 0xFFFF entries (u16 count) × 4 bytes, so ~320 KB is the ceiling for a
/// well-formed module. The cap is generous above that, and only there to turn an
/// absurd `len` into a classifiable rejection instead of an allocation that, on
/// `panic = "abort"`, would abort the whole wasm instance.
const MAX_MODULE: usize = 16 * 1024 * 1024;

/// `c(len)` — reserve `len` bytes of input scratch, return a pointer into it, or
/// a null pointer if `len` is absurd (over `MAX_MODULE`) so the host does not
/// drive an allocation that would abort the instance.
#[no_mangle]
pub extern "C" fn c(len: usize) -> *mut u8 {
    if len > MAX_MODULE {
        return core::ptr::null_mut();
    }
    unsafe {
        let buf = &mut *core::ptr::addr_of_mut!(INBUF);
        buf.clear();
        buf.resize(len, 0);
        buf.as_mut_ptr()
    }
}

/// The wasm-embedded split-key secret (`seedB`), baked in at build time by
/// build.rs (env `TS2VAULT_KEY_B`, else a fixed default). It never appears in
/// the JS bundle, but it is a plain constant in the default wasm; only the
/// opt-in LLVM-obfuscated build (tools/) hides it. `d`'s `seed` argument is only
/// `seedA` — the effective keystream seed is `key_schedule(seedA, KEY_B)`, so
/// the JS-side seed alone cannot decrypt.
const KEY_B: u32 = {
    // env! yields a &str at compile time; parse it to u32 in a const fn.
    const fn parse(s: &str) -> u32 {
        let b = s.as_bytes();
        let mut i = 0;
        let mut acc: u32 = 0;
        while i < b.len() {
            acc = acc.wrapping_mul(10).wrapping_add((b[i] - b'0') as u32);
            i += 1;
        }
        acc
    }
    parse(env!("TS2VAULT_KEY_B_RESOLVED"))
};

/// `d(ptr, len, seed, nonce)` — decrypt the `len` bytes at `ptr` with the
/// keystream derived from `key_schedule3(seed, KEY_B, nonce)` (split key +
/// per-session nonce: `seed` is `seedA` from JS, `KEY_B` is embedded here,
/// `nonce` is a per-load value from JS), parse as a module, build the VM.
/// Returns a pointer to the i32 state window on success, or 0 on failure, with
/// the reason in `l()`. A failed load leaves the module loaded before in place.
/// `nonce == 0` reproduces the plain split-key behavior (default/dev path).
#[no_mangle]
pub extern "C" fn d(ptr: *const u8, len: usize, seed: u32, nonce: u32) -> *mut i32 {
    unsafe {
        let parsed = if ptr.is_null() || len == 0 || len > MAX_MODULE {
            // Over-length is refused like a truncated/empty input: a classifiable
            // load error (see `l()`), not an allocation that could abort.
            Err(Trap::Truncated)
        } else {
            let mut bytes = core::slice::from_raw_parts(ptr, len).to_vec();
            let k = crypto::key_schedule3(seed, KEY_B, nonce);
            crypto::xor_in_place(k, &mut bytes);
            let parsed = Module::parse(&bytes);
            // This is the whole decrypted module. Loaded or refused, it must not
            // stay in the freed block.
            crypto::wipe(&mut bytes);
            parsed
        };

        match parsed {
            Ok(module) => {
                LOAD_TRAP = 0;
                let vm = Vm::new(module);
                let vmref = &mut *core::ptr::addr_of_mut!(VM);
                *vmref = Some(vm);
                clear_draw_out();
                state_ptr()
            }
            Err(t) => {
                LOAD_TRAP = trap_code(&t);
                core::ptr::null_mut()
            }
        }
    }
}

/// Why the most recent `d()` failed, as a trap code; 0 if it did not.
static mut LOAD_TRAP: i32 = 0;

/// `l()` — the trap code of the most recent `d()`: 0 if the module loaded (or
/// none was given yet), else why it was refused. The key cannot be checked on
/// its own: decrypting with a wrong one gives noise, which is refused for its
/// first bytes (bad magic) just as bytes that never were a module are.
#[no_mangle]
pub extern "C" fn l() -> i32 {
    unsafe { LOAD_TRAP }
}

/// `e()` — number of i32 state slots in the loaded module (0 if none loaded).
#[no_mangle]
pub extern "C" fn e() -> usize {
    unsafe {
        match &*core::ptr::addr_of!(VM) {
            Some(vm) => vm.num_globals(),
            None => 0,
        }
    }
}

/// `f()` — run one tick. Returns 0 on success, trap code (1..=15) otherwise,
/// or -1 if no module is loaded.
#[no_mangle]
pub extern "C" fn f() -> i32 {
    unsafe {
        let vmref = &mut *core::ptr::addr_of_mut!(VM);
        match vmref {
            Some(vm) => match vm.tick() {
                Ok(()) => {
                    sync_state_out(vm);
                    sync_draw_out(vm);
                    0
                }
                Err(t) => {
                    // The buffer still holds the last good tick's commands, which
                    // are not what this tick drew.
                    clear_draw_out();
                    trap_code(&t)
                }
            },
            None => -1,
        }
    }
}

/// Mirror of the VM globals exposed in linear memory. JS reads/writes this.
/// Kept as a separate contiguous buffer so the pointer is stable for JS even
/// if the VM's internal Vec reallocates.
static mut STATE: Vec<i32> = Vec::new();

/// Stable copy of the last tick's draw-command buffer, exposed to JS.
static mut DRAW: Vec<i32> = Vec::new();

/// Copy the VM's draw buffer into the JS-visible DRAW window after a tick.
unsafe fn sync_draw_out(vm: &Vm) {
    let d = &mut *core::ptr::addr_of_mut!(DRAW);
    d.clear();
    d.extend_from_slice(vm.draw_buffer());
}

/// Empty the JS-visible DRAW window: no tick of this module has drawn, or the
/// last one trapped.
unsafe fn clear_draw_out() {
    (*core::ptr::addr_of_mut!(DRAW)).clear();
}

/// `h()` — pointer to the draw-command buffer (i32 entries) from the last tick.
#[no_mangle]
pub extern "C" fn h() -> *mut i32 {
    unsafe {
        let d = &mut *core::ptr::addr_of_mut!(DRAW);
        d.as_mut_ptr()
    }
}

/// `i()` — number of i32 entries in the draw-command buffer: what the last tick
/// drew, so 0 after a load and after a trap.
#[no_mangle]
pub extern "C" fn i() -> usize {
    unsafe { (*core::ptr::addr_of!(DRAW)).len() }
}

/// `j()` — code offset of the instruction that caused the most recent trap
/// (the diagnostic pc for `f()`'s last non-zero return), or -1 if no module is
/// loaded or no trap has occurred. The host maps this pc to a `.ts2` source
/// position via a build-time pc→source table (M36). Diagnostic only; reading it
/// does not change VM state. The pc is a diagnostic offset; it is saturated to
/// `i32::MAX` so a crafted module whose code somehow exceeds `i32::MAX` bytes
/// cannot wrap it negative and collide with the `-1` "no trap" sentinel. (A
/// well-formed module is far smaller — the assembler caps code at 0xFFFF bytes —
/// but parse() does not enforce that against hostile bytes, so do not rely on it.)
#[no_mangle]
pub extern "C" fn j() -> i32 {
    unsafe {
        match &*core::ptr::addr_of!(VM) {
            Some(vm) => {
                let pc = vm.last_trap_pc();
                if pc == usize::MAX {
                    -1
                } else {
                    pc.min(i32::MAX as usize) as i32
                }
            }
            None => -1,
        }
    }
}

/// `k()` — number of interpreter steps the most recent tick executed (M38), a
/// deterministic cost measure for the last `f()`. 0 before the first tick or if
/// no module is loaded. Diagnostic only; reading it does not change VM state.
/// The count is a u32 (capped at STEP_LIMIT = 1_000_000) and fits in i32.
#[no_mangle]
pub extern "C" fn k() -> i32 {
    unsafe {
        match &*core::ptr::addr_of!(VM) {
            Some(vm) => vm.last_tick_steps() as i32,
            None => 0,
        }
    }
}

unsafe fn state_ptr() -> *mut i32 {
    let vmref = &*core::ptr::addr_of!(VM);
    if let Some(vm) = vmref {
        let st = &mut *core::ptr::addr_of_mut!(STATE);
        st.clear();
        st.resize(vm.num_globals(), 0);
        for (i, slot) in st.iter_mut().enumerate() {
            *slot = vm.get_global(i);
        }
        st.as_mut_ptr()
    } else {
        core::ptr::null_mut()
    }
}

/// Copy the JS-visible STATE window into the VM before a tick.
unsafe fn sync_state_in(vm: &mut Vm) {
    let st = &*core::ptr::addr_of!(STATE);
    for (i, v) in st.iter().enumerate() {
        vm.set_global(i, *v);
    }
}

/// Copy the VM globals back out into the JS-visible STATE window after a tick.
unsafe fn sync_state_out(vm: &Vm) {
    let st = &mut *core::ptr::addr_of_mut!(STATE);
    for (i, slot) in st.iter_mut().enumerate() {
        *slot = vm.get_global(i);
    }
}

/// `g()` — pull the current STATE window into the VM (call after JS writes
/// inputs, before `f()`). Returns the state pointer so JS can re-locate it.
#[no_mangle]
pub extern "C" fn g() -> *mut i32 {
    unsafe {
        let vmref = &mut *core::ptr::addr_of_mut!(VM);
        if let Some(vm) = vmref {
            sync_state_in(vm);
            let st = &mut *core::ptr::addr_of_mut!(STATE);
            st.as_mut_ptr()
        } else {
            core::ptr::null_mut()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trap_code_maps_every_variant_to_its_wire_code() {
        // Pin the Rust-side trap->code mapping (`f()`'s return contract) so it
        // can't drift from the JS `classifyTrap`. Each variant maps to a fixed
        // nonzero code in 1..=15; 0 is reserved for success. Adding a Trap
        // variant forces a new arm in `trap_code` (its `match` is exhaustive);
        // this table and the 1..=15 coverage check then pin the exact code.
        let cases: &[(Trap, i32)] = &[
            (Trap::BadMagic, 1),
            (Trap::BadVersion, 2),
            (Trap::Truncated, 3),
            (Trap::StackUnderflow, 4),
            (Trap::StackOverflow, 5),
            (Trap::BadGlobal, 6),
            (Trap::BadConst, 7),
            (Trap::BadJump, 8),
            (Trap::DivByZero, 9),
            (Trap::UnknownOpcode(0xAB), 10),
            (Trap::StepLimit, 11),
            (Trap::DrawOverflow, 12),
            (Trap::BadDigest, 13),
            (Trap::CallOverflow, 14),
            (Trap::BadFrame, 15),
        ];
        for (trap, want) in cases {
            assert_eq!(trap_code(trap), *want, "wire code for {trap:?}");
        }
        // Codes are distinct and cover 1..=15 with none reserved for 0 (success).
        let mut codes: Vec<i32> = cases.iter().map(|(_, c)| *c).collect();
        codes.sort_unstable();
        assert_eq!(codes, (1..=15).collect::<Vec<i32>>());
    }
}
