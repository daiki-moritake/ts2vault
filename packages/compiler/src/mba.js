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
      case "FUSE": {
        // Handler semantic merging (M45-B/M45-C). Pop k, b, a; compute the whole
        // 8-entry pure-arithmetic pool (0=ADD 1=SUB 2=MUL 3=BAND 4=BOR 5=BXOR
        // 6=SHL 7=SHR, fixed order); push select(k) with idx = k & 7. Mirrors the
        // VM's h_fuse and the evalStream FUSE case; the shifts mask the count to
        // 5 bits. Pure + total, so modeling it here is exact.
        const k = pop();
        const fb = pop();
        const fa = pop();
        const fsh = fb & 31;
        const fpool = [
          (fa + fb) | 0,
          (fa - fb) | 0,
          Math.imul(fa, fb),
          (fa & fb) | 0,
          fa | fb | 0,
          (fa ^ fb) | 0,
          (fa << fsh) | 0,
          fa >> fsh,
        ];
        st.push(fpool[k & 7]);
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

// The FUSE superoperator's pure-arithmetic pool, in slot order. This is the JS
// single source of truth for the pool the VM's h_fuse computes and selects from
// (crates/ts2vault-vm/src/vm.rs) and that evalOps/evalStream mirror: FUSE pushes
// FUSE_POOL[k & 7] applied to (a, b). The entries are exactly the i32 binary ops
// SMT can model, which is what lets proveFuse treat FUSE as a verifiable rewrite.
// Order MUST match vm.rs / decode.js / mba.js evalOps.
export const FUSE_POOL = ["ADD", "SUB", "MUL", "BAND", "BOR", "BXOR", "SHL", "SHR"];

// How many operands a base op consumes.
const ARITY = {
  ADD: 2,
  SUB: 2,
  MUL: 2,
  BAND: 2,
  BOR: 2,
  BXOR: 2,
  SHL: 2,
  SHR: 2,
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

// --- M44-H: SMT (Z3) proof of pool equivalence over ALL 2^32 inputs ----------
//
// verifyRewrite/verifyPool above are a GATE on every build's trust in the pool,
// but they are *bounded*: 61 sample values crossed per operand, dense enough to
// catch the wrapping/sign bugs that bit the hand-written identities, yet still a
// finite grid — exactly the "pragmatic stance" §5 of mba-hardening.md calls out.
// This section lifts the weakest word in that sentence, "finite", to a PROOF:
// each rewrite is encoded as a 32-bit-bitvector function of its operands and a
// solver is asked whether it can ever DIFFER from the base op. `unsat` means no
// such input exists anywhere in 2^32 (or 2^64 for a binary op) — a real proof of
// equivalence, Alive2-style, not a sample.
//
// The encoder is the symbolic mirror of evalOps: BitVec add/sub/mul/neg/and/or/
// xor map 1:1 onto the VM's wrapping i32 ops (two's-complement wrap is the native
// bitvector semantics, and bvmul is exactly Math.imul). DIV/MOD are deliberately
// OUT OF SCOPE for the proof: their value depends on the b==0 trap and the
// INT_MIN/-1 wrap, which are control-flow / special-case facts rather than a pure
// bitvector identity, so modeling them faithfully would add more surface than it
// proves. Those rewrites stay covered by verifyRewrite's sample (which DOES model
// the trap and the wrap), and proveRewrite reports them as `skipped`, never as a
// silent pass. So the two gates are complementary: SMT proves the algebraic core
// (ADD/SUB/MUL/BAND/BOR/BXOR/NEG) for all inputs; the sample guards the trapping
// ops. Neither is weaker where it applies.
//
// Z3 is INJECTED, not imported: `mba.js` ships in the compiler and must not carry
// a solver dependency, so the Z3 Context (from the `z3-solver` devDependency) is
// passed in by the test. These functions are pure given that Context.

// Which base ops the SMT encoder can model as a pure bitvector identity. DIV/MOD
// are excluded on purpose (trap + INT_MIN/-1 wrap); see the block comment. SHL/SHR
// (M45-D) are modelable — bvshl / bvashr with the count masked to 5 bits — and are
// needed because they are FUSE_POOL entries that proveFuse verifies as base ops.
const SMT_MODELABLE = new Set(["ADD", "SUB", "MUL", "NEG", "BAND", "BOR", "BXOR", "SHL", "SHR"]);

// Symbolic evaluator: run an op sequence over a stack of Z3 BitVec(32) terms,
// the exact mirror of evalOps but symbolic. `Z3` is a Context's API object
// (needs nothing beyond the BitVec ops used here). Throws on an op outside
// SMT_MODELABLE so the caller can classify the rewrite as skipped rather than
// emit an unsound model. Stack-underflow throws too (an operand that isn't there).
export function symEvalOps(ops, stack) {
  const st = stack.slice();
  const need = (n) => {
    if (st.length < n) throw new Error(`mba symEvalOps: stack underflow for '${ops}'`);
  };
  for (const op of ops) {
    switch (op) {
      case "ADD": {
        need(2);
        const b = st.pop(),
          a = st.pop();
        st.push(a.add(b));
        break;
      }
      case "SUB": {
        need(2);
        const b = st.pop(),
          a = st.pop();
        st.push(a.sub(b));
        break;
      }
      case "MUL": {
        need(2);
        const b = st.pop(),
          a = st.pop();
        st.push(a.mul(b)); // bvmul == Math.imul (low 32 bits, two's complement)
        break;
      }
      case "NEG": {
        need(1);
        st.push(st.pop().neg());
        break;
      }
      case "BAND": {
        need(2);
        const b = st.pop(),
          a = st.pop();
        st.push(a.and(b));
        break;
      }
      case "BOR": {
        need(2);
        const b = st.pop(),
          a = st.pop();
        st.push(a.or(b));
        break;
      }
      case "BXOR": {
        need(2);
        const b = st.pop(),
          a = st.pop();
        st.push(a.xor(b));
        break;
      }
      case "SHL": {
        need(2);
        const b = st.pop(),
          a = st.pop();
        // The VM masks the shift count to 5 bits (b & 31) before shifting, so the
        // count is always in 0..31 and bvshl is exactly the VM's wrapping SHL.
        // The mask constant is built from the term's own Context (symEvalOps takes
        // no Z3 handle), matching the operand's 32-bit sort.
        const mask = a.ctx.BitVec.val(31, 32);
        st.push(a.shl(b.and(mask)));
        break;
      }
      case "SHR": {
        need(2);
        const b = st.pop(),
          a = st.pop();
        // Arithmetic (sign-preserving) right shift: Z3's `.shr` is bvashr, which
        // matches the VM's h_shr / Rust `wrapping_shr` and JS `>>`. (`.lshr` is
        // the logical one, used by USHR — not in the FUSE pool.) Count masked to
        // 5 bits like SHL.
        const mask = a.ctx.BitVec.val(31, 32);
        st.push(a.shr(b.and(mask)));
        break;
      }
      case "DUP":
        need(1);
        st.push(st[st.length - 1]);
        break;
      case "DROP":
        need(1);
        st.pop();
        break;
      case "OVER":
        need(2);
        st.push(st[st.length - 2]);
        break;
      case "SWAP": {
        need(2);
        const n = st.length;
        const t = st[n - 1];
        st[n - 1] = st[n - 2];
        st[n - 2] = t;
        break;
      }
      case "FUSE": {
        // Handler semantic merging (M45). Pop k, b, a. The key k selects one of
        // the FUSE_POOL semantics; the VM computes the whole pool and pushes
        // pool[k & 7]. For a SOUND symbolic model the key MUST be CONCRETE — a
        // symbolic k would make the selected index symbolic, so the result would
        // not be a single bitvector term. The compiler always emits FUSE with a
        // fixed key (the opaque-key run reduces to a build-time constant), so the
        // proof models exactly that: one idx per invocation. Reject a symbolic key
        // rather than silently branch, mirroring the SMT_MODELABLE discipline.
        need(3);
        const k = st.pop();
        const b = st.pop(),
          a = st.pop();
        if (!a.ctx.isBitVecVal(k)) {
          throw new Error("mba symEvalOps: FUSE key must be a concrete BitVec value for SMT");
        }
        // k is a bitvector literal; read its low 3 bits as the pool index.
        // `.value()` is a BigInt in 0..2^32 (negatives in two's complement), so
        // `& 7n` gives the same index as the VM's `k & 7` (e.g. -1 -> 7).
        const idx = Number(k.value() & 7n);
        // Model the selected semantic ONLY — the unselected pool entries are pure
        // and side-effect-free, so they are irrelevant to the pushed value (and
        // modeling them would just add dead terms). Reuse this same evaluator so
        // the FUSE model can never drift from the per-op models above.
        st.push(...symEvalOps([FUSE_POOL[idx]], [a, b]));
        break;
      }
      default:
        // DIV/MOD and anything else: not a pure bitvector identity here.
        throw new Error(`mba symEvalOps: op '${op}' is not SMT-modelable`);
    }
  }
  return st;
}

// Prove ONE rewrite equivalent to `baseOp` over all 32-bit inputs, or report why
// it cannot be (skipped) or is not (a concrete counterexample). `Z3` is a Context
// API object exposing `BitVec` and `Solver` (from `z3-solver`). Returns one of:
//   { status: "proven" }
//   { status: "skipped", reason }          // DIV/MOD or an op outside the model
//   { status: "counterexample", model }    // the base op and rewrite disagree
//   { status: "unknown" }                  // solver returned 'unknown' (shouldn't)
export async function proveRewrite(baseOp, ops, Z3) {
  if (!SMT_MODELABLE.has(baseOp)) {
    return { status: "skipped", reason: `base op '${baseOp}' is not SMT-modelable (trap/wrap)` };
  }
  const { BitVec, Solver } = Z3;
  const arity = ARITY[baseOp];
  const a = BitVec.const("a", 32);
  const b = BitVec.const("b", 32);
  const operands = arity === 1 ? [a] : [a, b];
  let want, got;
  try {
    want = symEvalOps([baseOp], operands.slice());
    got = symEvalOps(ops, operands.slice());
  } catch (e) {
    return { status: "skipped", reason: e.message };
  }
  // stack-neutral: exactly one result, like verifyRewrite.
  if (got.length !== 1 || want.length !== 1) {
    return { status: "counterexample", model: `not stack-neutral (|got|=${got.length})` };
  }
  const solver = new Solver();
  solver.add(got[0].neq(want[0])); // seek an input where rewrite != base op
  const res = await solver.check();
  if (res === "unsat") return { status: "proven" };
  if (res === "sat") {
    const m = solver.model();
    const detail = arity === 1 ? `a=${m.eval(a)}` : `a=${m.eval(a)}, b=${m.eval(b)}`;
    return { status: "counterexample", model: detail };
  }
  return { status: "unknown" };
}

// Prove the WHOLE pool. Returns { ok, proven, skipped, failures } where failures
// lists any rewrite the solver found a counterexample for (ok iff none). Skipped
// (DIV/MOD) are counted but are not failures — they are covered by verifyPool.
export async function provePool(Z3, pool = POOL) {
  let proven = 0,
    skipped = 0;
  const failures = [];
  for (const [op, rewrites] of Object.entries(pool)) {
    for (let index = 0; index < rewrites.length; index++) {
      const ops = rewrites[index];
      const r = await proveRewrite(op, ops, Z3);
      if (r.status === "proven") proven++;
      else if (r.status === "skipped") skipped++;
      else failures.push({ op, index, ops, status: r.status, model: r.model });
    }
  }
  return { ok: failures.length === 0, proven, skipped, failures };
}

// --- M45-D: SMT proof of the FUSE superoperator -----------------------------
//
// FUSE folds the whole FUSE_POOL and pushes pool[k & 7] (vm.rs h_fuse). The
// compiler emits it with a build-time-constant key, so for a given build each
// FUSE instance behaves as exactly one pool op. This proves that behavior is
// EXACT over all 2^32 inputs, for every residue class of the key: for each idx
// 0..7, `FUSE` with any key k where k & 7 == idx computes FUSE_POOL[idx](a, b)
// for all a, b. We check representative keys per class — idx itself, idx + 8
// (a higher multiple), and a NEGATIVE key whose low 3 bits are idx — so the
// proof also pins that the selector is the low 3 bits (two's complement), the
// property the opaque-key builder relies on (docs/design/
// handler-semantic-merging.md §7). Each check is a real `unsat` over symbolic
// a, b — a proof, not a sample — reusing the same symEvalOps model as the VM.

// The key values proved per index: the index, a wrapped-around higher value, and
// a negative whose low 3 bits equal the index (two's complement).
function fuseKeysFor(idx) {
  return [idx, idx + 8, idx - 8];
}

// Prove FUSE for one (idx, key) pair: FUSE with that concrete key equals
// FUSE_POOL[idx] over all a, b. Returns a proveRewrite-shaped result.
export async function proveFuseKey(idx, key, Z3) {
  const { BitVec, Solver } = Z3;
  const baseOp = FUSE_POOL[idx];
  const a = BitVec.const("a", 32);
  const b = BitVec.const("b", 32);
  let want, got;
  try {
    want = symEvalOps([baseOp], [a, b]);
    // FUSE consumes [a, b, k]; the key is a concrete bitvector literal.
    got = symEvalOps(["FUSE"], [a, b, BitVec.val(key, 32)]);
  } catch (e) {
    return { status: "skipped", reason: e.message };
  }
  if (got.length !== 1 || want.length !== 1) {
    return { status: "counterexample", model: `not stack-neutral (|got|=${got.length})` };
  }
  const solver = new Solver();
  solver.add(got[0].neq(want[0])); // seek a, b where FUSE(key) != base op
  const res = await solver.check();
  if (res === "unsat") return { status: "proven" };
  if (res === "sat") {
    const m = solver.model();
    return {
      status: "counterexample",
      model: `key=${key} idx=${idx}: a=${m.eval(a)}, b=${m.eval(b)}`,
    };
  }
  return { status: "unknown" };
}

// Prove the WHOLE FUSE superoperator: every pool index, every representative key
// class. Returns { ok, proven, failures } (ok iff no counterexample), with
// `failures` listing any (idx, key) the solver disproved or could not model.
export async function proveFuse(Z3) {
  let proven = 0;
  const failures = [];
  for (let idx = 0; idx < FUSE_POOL.length; idx++) {
    for (const key of fuseKeysFor(idx)) {
      const r = await proveFuseKey(idx, key, Z3);
      if (r.status === "proven") proven++;
      else failures.push({ idx, key, op: FUSE_POOL[idx], status: r.status, model: r.model });
    }
  }
  return { ok: failures.length === 0, proven, failures };
}
