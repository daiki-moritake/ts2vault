// Shared i32 constant-folding arithmetic.
//
// Both the bytecode peephole (codegen.js) and the IR constant-expression
// evaluator (frontend-ts.js) fold constant sub-expressions, and both must match
// the VM's exact i32 semantics (vm.rs binop handlers): every result wraps to a
// signed 32-bit integer, and a division or modulo by zero is NOT folded away so
// the VM's DivByZero trap is preserved at runtime.
//
// This module owns ONLY the arithmetic — "what does `a OP b` evaluate to as an
// i32, and is it foldable at all". It deliberately does NOT own policy: which
// ops a given caller chooses to fold, and what it returns when a value can't be
// produced, stay in the caller. That is why:
//   - comparisons (EQ/NE/LT/…) and logical NOT live in codegen's peephole only
//     (the IR evaluator never folds them), so they are not here;
//   - a div/mod by zero returns the DIV_BY_ZERO sentinel, which each caller maps
//     to its own "leave it unfolded" value (codegen uses null, the IR evaluator
//     uses undefined).
// Keeping the shared surface to the operations both callers compute bit-for-bit
// identically means this consolidation cannot change either one's output.

// Sentinel: `a OP b` is well-formed but must be left unfolded (div/mod by 0).
// Distinct from undefined ("this op isn't handled here") so a caller can tell
// "don't fold, preserve the trap" apart from "not my operator".
export const DIV_BY_ZERO = Symbol("i32:div-by-zero");

// Fold `a OP b` with the VM's exact i32 semantics. `op` is the bytecode/IR op
// name. Returns the wrapped i32 result, DIV_BY_ZERO when the op is DIV/MOD and
// b === 0, or undefined for an op this module does not handle (the caller then
// applies its own policy for comparisons/logical ops/etc.).
export function foldI32Bin(op, a, b) {
  a |= 0;
  b |= 0;
  switch (op) {
    case "ADD":
      return (a + b) | 0;
    case "SUB":
      return (a - b) | 0;
    case "MUL":
      return Math.imul(a, b); // exact 32-bit wrapping multiply
    case "MIN":
      return a < b ? a : b; // a,b are i32 (no NaN) so this equals Math.min
    case "MAX":
      return a > b ? a : b;
    case "BAND":
      return (a & b) | 0;
    case "BOR":
      return a | b | 0;
    case "BXOR":
      return (a ^ b) | 0;
    case "SHL":
      return (a << (b & 31)) | 0;
    case "SHR":
      return (a >> (b & 31)) | 0; // arithmetic (sign-preserving)
    case "USHR":
      return (a >>> (b & 31)) | 0; // logical (zero-fill)
    case "DIV":
      return b === 0 ? DIV_BY_ZERO : (a / b) | 0; // trunc toward zero; INT_MIN/-1 -> INT_MIN
    case "MOD":
      return b === 0 ? DIV_BY_ZERO : a % b | 0; // INT_MIN%-1 -> 0
    default:
      return undefined;
  }
}

// Fold a unary `OP a` with the VM's exact i32 semantics. Handles NEG and ISQRT
// (the unary arithmetic both callers share). Returns undefined for anything else
// (e.g. logical NOT, which only codegen's peephole folds).
export function foldI32Unary(op, a) {
  a |= 0;
  if (op === "NEG") return -a | 0; // -INT_MIN wraps to INT_MIN
  if (op === "ISQRT") return isqrtI32(a);
  return undefined;
}

// Integer square root (M47): floor(sqrt(a)) for a >= 0, 0 for a < 0. Mirrors the
// VM's h_isqrt (vm.rs) bit-for-bit — the branch-free restoring method on the u32
// magnitude — so a folded `isqrt(const)` equals the runtime ISQRT exactly. Total
// and never throws. The result is at most isqrt(INT_MAX) = 46340, which fits i32.
export function isqrtI32(a) {
  a |= 0;
  const mask = (a >> 31) >>> 0; // all-ones if negative, else 0
  const n = ((a >>> 0) & ~mask) >>> 0; // 0 when a < 0
  let res = 0 >>> 0;
  let rem = n >>> 0;
  let bit = (1 << 30) >>> 0; // highest power of four <= u32::MAX
  while (bit !== 0) {
    const t = (res + bit) >>> 0;
    const negGe = rem >= t ? 0xffffffff : 0; // ge.wrapping_neg()
    rem = (rem - ((t & negGe) >>> 0)) >>> 0;
    res = ((res >>> 1) + ((bit & negGe) >>> 0)) >>> 0;
    bit = bit >>> 2;
  }
  return res | 0;
}

// Fold a fixed-point `MULFP`/`DIVFP` with the VM's exact 64-bit-intermediate
// semantics (vm.rs h_mulfp/h_divfp), via BigInt so the intermediate is a true
// 64-bit value and the shift/narrow match bit-for-bit. `s` is masked to 5 bits
// like the VM. Returns the wrapped i32 result, DIV_BY_ZERO for DIVFP with
// b === 0 (the caller maps that to its own "leave unfolded"/error policy), or
// undefined for an op this function does not handle. BigInt `>>` is an
// arithmetic (sign-propagating) shift, matching Rust's `>>` on i64; BigInt `/`
// truncates toward zero, matching Rust integer division.
export function foldFixedPointBin(op, a, b, s) {
  const ba = BigInt(a | 0);
  const bb = BigInt(b | 0);
  const bs = BigInt(s & 31);
  if (op === "MULFP") return Number(BigInt.asIntN(32, (ba * bb) >> bs));
  if (op === "DIVFP") {
    if ((b | 0) === 0) return DIV_BY_ZERO;
    return Number(BigInt.asIntN(32, (ba << bs) / bb));
  }
  return undefined;
}

// Fold a `MULDIV` (vm.rs h_muldiv): a * b / d, rounded by `mode` (opcodes.js ROUNDING),
// with a 64-bit product. Returns the wrapped i32 result, or DIV_BY_ZERO for d === 0.
export function foldMulDiv(a, b, d, mode) {
  if ((d | 0) === 0) return DIV_BY_ZERO;
  const p = BigInt(a | 0) * BigInt(b | 0);
  const bd = BigInt(d | 0);
  let q = p / bd; // toward zero
  const r = p % bd;
  const above = r !== 0n && r < 0n === bd < 0n; // the exact quotient is above q
  const below = r !== 0n && !above;
  const twice = 2n * (r < 0n ? -r : r);
  const whole = bd < 0n ? -bd : bd;
  switch (mode & 3) {
    case 1:
      if (below) q -= 1n;
      break;
    case 2:
      if (above) q += 1n;
      break;
    case 3: // a half goes up
      if (above && twice >= whole) q += 1n;
      if (below && twice > whole) q -= 1n;
      break;
  }
  return Number(BigInt.asIntN(32, q));
}

// `a ** n` for n >= 0, with every product wrapped to 32 bits like `*`.
export function powI32(a, n) {
  let r = 1;
  for (; n > 0; n >>>= 1) {
    if (n & 1) r = Math.imul(r, a);
    a = Math.imul(a, a);
  }
  return r;
}
