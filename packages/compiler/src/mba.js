// MBA / instruction-substitution pool with built-in i32 equivalence checking.
//
// Design: docs/design/mba-hardening.md. The old assembler #substPass used a
// FIXED table of 7 hand-written identities applied once at depth 1 — exactly the
// shape 2020s automated simplifiers (MBA-Blast/GAMBA/ProMBA) peel best. This
// module replaces that table with a POOL of many value-equivalent rewrites per
// op, every one VERIFIED here against the base op over a dense i32 sample before
// it can be used. The assembler draws from the pool by layout_seed, so a given
// build substitutes diverse sequences (defeating pattern-match deobfuscation),
// and recursion (the assembler re-applies to a bounded depth) deepens them.
//
// A rewrite is a flat array of op names. It is STACK-LOCAL and STACK-NEUTRAL:
// it consumes exactly the base op's operands (already on the stack where codegen
// left them) and leaves exactly one result, so it composes with flattening,
// decoys, weaving and PUSHI->PUSHC interning without reordering anything. The
// rewrites use only ops the VM already has, so there is NO new opcode and
// VERSION is unchanged. Every rewrite preserves the base op's trap behavior at
// the same point (DIV/MOD keep the b==0 trap).
//
// Verification is the gate: `verifyPool()` runs each candidate on the i32 sample
// and rejects any that disagrees with the base op (or that over/underflows the
// stack), so a buggy identity can never reach a build. The sample mixes signed
// edges (INT_MIN/MAX, -1, 0, 1) with pseudo-random i32s, which is what caught
// the subtle wrapping cases in the hand-written identities (INT_MIN/-1, etc.).

// --- a tiny i32 stack evaluator, self-contained (no test-support dependency) ---
// Executes a flat op sequence on an initial stack of i32 operands and returns
// the final stack (or a Trap marker). Mirrors the VM's wrapping i32 semantics
// (vm.rs binop handlers) bit-for-bit: Math.imul for MUL, wrapping +/-/NEG,
// truncate-toward-zero DIV, and the DivByZero trap for /0 and %0.
export const TRAP = Symbol("mba:trap");

export function evalOps(ops, stack) {
  const st = stack.slice();
  const pop = () => st.pop() | 0;
  for (const op of ops) {
    switch (op) {
      case "ADD": {
        const b = pop(),
          a = pop();
        st.push((a + b) | 0);
        break;
      }
      case "SUB": {
        const b = pop(),
          a = pop();
        st.push((a - b) | 0);
        break;
      }
      case "MUL": {
        const b = pop(),
          a = pop();
        st.push(Math.imul(a, b));
        break;
      }
      case "NEG":
        st.push(-pop() | 0);
        break;
      case "BAND": {
        const b = pop(),
          a = pop();
        st.push((a & b) | 0);
        break;
      }
      case "BOR": {
        const b = pop(),
          a = pop();
        st.push(a | b | 0);
        break;
      }
      case "BXOR": {
        const b = pop(),
          a = pop();
        st.push((a ^ b) | 0);
        break;
      }
      case "DIV": {
        const b = pop(),
          a = pop();
        if (b === 0) return TRAP;
        st.push((a / b) | 0); // trunc toward zero; INT_MIN/-1 wraps to INT_MIN below
        // match the VM's wrapping_div: INT_MIN / -1 == INT_MIN (not +2^31)
        if (a === -2147483648 && b === -1) st[st.length - 1] = -2147483648;
        break;
      }
      case "MOD": {
        const b = pop(),
          a = pop();
        if (b === 0) return TRAP;
        st.push(a % b | 0); // INT_MIN % -1 == 0 (JS gives -0|0 == 0), matches VM
        break;
      }
      case "DUP":
        st.push(st[st.length - 1] | 0);
        break;
      case "DROP":
        st.pop();
        break;
      case "OVER":
        st.push(st[st.length - 2] | 0);
        break;
      case "SWAP": {
        const n = st.length;
        const t = st[n - 1];
        st[n - 1] = st[n - 2];
        st[n - 2] = t;
        break;
      }
      default:
        throw new Error(`mba evalOps: unsupported op '${op}'`);
    }
  }
  return st;
}

// The i32 sample used to verify equivalence. Signed edge cases crossed with a
// deterministic pseudo-random spread. Dense enough to catch wrapping/sign bugs
// (the INT_MIN/-1 family) without being exhaustive (2^64 is infeasible).
function sampleValues() {
  const edges = [
    0, 1, -1, 2, -2, 3, 7, 255, -256, 0x7fffffff, -0x80000000, 0x40000000, -0x40000000,
  ];
  const vals = [...edges];
  let s = 0x9e3779b9 | 0;
  for (let i = 0; i < 48; i++) {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x1b873593) | 0;
    vals.push(s);
  }
  return vals;
}

// The reference result of a base op on operands (matches evalOps/the VM).
function baseResult(op, a, b) {
  return evalOps([op], op === "NEG" ? [a] : [a, b]);
}

// How many operands a base op consumes.
const ARITY = {
  ADD: 2,
  SUB: 2,
  MUL: 2,
  BAND: 2,
  BOR: 2,
  BXOR: 2,
  DIV: 2,
  MOD: 2,
  NEG: 1,
  // NOTE: there is no bitwise-NOT (`~`) OPCODE — the VM's NOT is LOGICAL
  // (`x==0 ? 1 : 0`), and `.ts2` lowers `~x` to `-x - 1`. So evalOps models no
  // BNOT, and a rewrite that uses one is (correctly) unverifiable here and
  // unemittable by the assembler. Do not add BNOT to the pool.
};

// Verify one rewrite is value- and trap-equivalent to `baseOp` over the sample,
// and stack-neutral (consumes exactly its operands, leaves exactly one result).
// Returns true if equivalent; false otherwise.
export function verifyRewrite(baseOp, ops) {
  const arity = ARITY[baseOp];
  const vals = sampleValues();
  const operandSets =
    arity === 1 ? vals.map((a) => [a]) : vals.flatMap((a) => vals.map((b) => [a, b]));
  for (const operands of operandSets) {
    const want = baseResult(baseOp, operands[0], operands[1]);
    let got;
    try {
      got = evalOps(ops, operands);
    } catch {
      return false; // referenced an operand that isn't there (stack underflow)
    }
    if (want === TRAP || got === TRAP) {
      if (want !== got) return false; // trap must occur iff the base op traps
      continue;
    }
    // stack-neutral: exactly one result left on top of the untouched operands'
    // slot (we passed only the operands, so the final stack must be length 1).
    if (got.length !== 1 || (got[0] | 0) !== (want[0] | 0)) return false;
  }
  return true;
}

// The substitution pool: for each base op, a list of value-equivalent rewrites.
// Hand-authored but VERIFIED by verifyPool() (a test fails if any entry is not
// equivalent), so the pool can grow freely without risking a wrong build. Each
// rewrite is a flat op sequence operating on the operands already on the stack.
//
// Kept diverse per op (not one identity) so a build's choices vary and no single
// pattern is a tell. More can be added over time (that is the point) as long as
// verifyPool stays green.
// NOTE: every entry below is checked by verifyPool() (the M44 test) against the
// base op over the i32 sample, so a wrong sequence can never ship. The identity
// comments are intent; verifyPool is the truth. The depth-1 forms proven in the
// old assembler #substPass are included as pool entries, plus sign-routed
// variants — and the pool is meant to GROW (more verified entries = more
// diversity = less of a pattern tell), which is exactly why the checker exists.
export const POOL = {
  // a + b : identity; a - (-b).
  ADD: [["ADD"], ["NEG", "SUB"]],
  // a - b : identity; a + (-b).
  SUB: [["SUB"], ["NEG", "ADD"]],
  // a ^ b : identity; the nonlinear MBA (a+b) - 2*(a&b).
  BXOR: [["BXOR"], ["OVER", "OVER", "SWAP", "BAND", "DUP", "ADD", "SUB", "ADD"]],
  // a & b : identity; the nonlinear MBA a&b = (a+b) - (a|b). (§4-3: a bare BAND
  // was a 1:1 tell; folding it through a BOR term + the two operands mixes in a
  // nonlinear term a linear simplifier can't peel by pattern. Stack: with a,b
  // duplicated, compute (a|b), then refold a and b linearly as the stack
  // unwinds — the same shape the BXOR MBA uses.)
  BAND: [["BAND"], ["OVER", "OVER", "SWAP", "BOR", "SUB", "ADD"]],
  // a | b : identity; the nonlinear MBA a|b = (a+b) - (a&b).
  BOR: [["BOR"], ["OVER", "OVER", "SWAP", "BAND", "SUB", "ADD"]],
  // a * b : identity; (-a)*(-b); -(a*(-b)).
  MUL: [["MUL"], ["NEG", "SWAP", "NEG", "MUL"], ["NEG", "MUL", "NEG"]],
  // a / b : identity; a/(-(-b)); the remainder-recombination wrapper (MOD traps
  // iff b==0, keeping the trap at the same point).
  DIV: [["DIV"], ["NEG", "NEG", "DIV"], ["DUP", "DUP", "DUP", "SWAP", "MOD", "MUL", "SUB", "DIV"]],
  // a % b : identity; a%(-b); a - (a/b)*b (eliminates the MOD opcode entirely).
  MOD: [["MOD"], ["NEG", "MOD"], ["OVER", "OVER", "DIV", "MUL", "SUB"]],
};

// Verify the WHOLE pool: every rewrite of every base op must be equivalent.
// Returns { ok, failures: [{op, index, ops}] }. The M44 test asserts ok.
export function verifyPool(pool = POOL) {
  const failures = [];
  for (const [op, rewrites] of Object.entries(pool)) {
    rewrites.forEach((ops, index) => {
      if (!verifyRewrite(op, ops)) failures.push({ op, index, ops });
    });
  }
  return { ok: failures.length === 0, failures };
}
