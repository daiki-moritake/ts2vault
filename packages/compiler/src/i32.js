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

// Fold a unary `OP a` with the VM's exact i32 semantics. Handles NEG (the only
// unary arithmetic both callers share). Returns undefined for anything else
// (e.g. logical NOT, which only codegen's peephole folds).
export function foldI32Unary(op, a) {
  a |= 0;
  if (op === "NEG") return -a | 0; // -INT_MIN wraps to INT_MIN
  return undefined;
}
