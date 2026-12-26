// Symbolic lift of a decoded ts2vault kernel into a Z3 BitVec(32) term, for the
// de-obfuscation-cost measurement (M53). This is the "attacker side" of the same
// Z3 machinery the correctness proof uses (mba.js symEvalOps / mba.smt.test.js):
// instead of proving a rewrite equivalent, it reconstructs the single value an
// arithmetic kernel computes over SYMBOLIC inputs, and reports how large the
// resulting expression tree is before any solver simplification.
//
// WHY node-count, and WHAT IT HONESTLY MEASURES
// ---------------------------------------------
// This is a sibling of test-support/decode.js `evalStream` (which runs concrete
// i32) and src/mba.js `symEvalOps` (which builds Z3 terms for the proof). The lift
// walks the decoded op stream exactly like those, but:
//   - LOADG idx  -> a symbolic input variable `vars[idx]`
//   - PUSHC/PUSHI -> a concrete BitVec literal
//   - FUSE       -> the key sub-expression is pure arithmetic over build
//                   constants, so it folds to a literal; its low 3 bits pick the
//                   pool op (exactly the VM's h_fuse `k & 7`).
// The `nodes` counter is the number of operator/leaf nodes in the built term —
// the size of the expression an automated simplifier (or an analyst's tooling)
// must chew through to recover the original `a OP b`.
//
// A PoC established the honest boundary of this metric (recorded in the M53
// design): node-count DISCRIMINATES obfuscation cleanly and monotonically (a bare
// `a + b` is ~3 nodes; the same op under the default obfuscation is tens to 100+
// nodes, with the FUSE opaque-key chain the dominant contributor). But Z3
// solver-TIME does NOT discriminate — once the kernel is lifted to a bitvector
// term, Z3's decision procedure strips the whole MBA/FUSE chain in ~1ms whether
// obfuscated or not. So this measures STATIC structural-simplification resistance
// (the cost to REACH a clean symbolic form: recover the opcode set, the per-build
// layout permutation, the FUSE pool semantics, and fold the opaque key) — it does
// NOT, and must not be read to, measure resistance to a dynamic instruction-level
// tracer, which docs/security.md §7 states defeats the obfuscation regardless.

import { FUSE_POOL } from "../src/mba.js";

/**
 * Thrown when a stream contains something with no pure-bitvector model here (DIV/MOD, a
 * comparison, an input-dependent FUSE key). A caller may count that as "outside the domain".
 * Every other exception (a malformed stream, a Z3 internal error) is a failure, and has to
 * stay distinguishable from this one so that it is never counted as a harmless skip.
 */
export class NotModelableError extends Error {
  name = "NotModelableError";
}

/**
 * Lift a decoded op `stream` (+ unmasked `pool`) into a Z3 BitVec(32) term over
 * the given symbolic input variables, counting the expression-tree size.
 *
 * @param {Array<{name:string, operand:number|null}>} stream  from decodeModule
 * @param {number[]} pool  the unmasked constant pool from decodeModule
 * @param {object[]} vars  symbolic BitVec(32) inputs; LOADG i -> vars[i]
 * @param {object} Z3  a z3-solver Context API object (BitVec + simplify)
 * @returns {Promise<{ term: object|null, nodes: number }>}
 *   `term` is the value the kernel computes (the first STOREG's operand, else the
 *   final top of stack); `nodes` is the built expression-tree node count.
 *
 * `Z3.simplify` is async in z3-solver, so the FUSE key fold is awaited and this
 * function returns a Promise. Throws NotModelableError on an op it cannot model
 * symbolically (e.g. DIV/MOD — not a pure bitvector identity, same boundary as
 * symEvalOps) and a plain Error on a stack underflow, so a caller can classify
 * rather than get a silent wrong value.
 */
export async function liftSymbolic(stream, pool, vars, Z3) {
  const bv31 = Z3.BitVec.val(31, 32);
  const st = [];
  let nodes = 0;
  const need = (n, op) => {
    if (st.length < n) throw new Error(`liftSymbolic: stack underflow at '${op}'`);
  };
  const bin = (op, f) => {
    need(2, op);
    const b = st.pop();
    const a = st.pop();
    nodes += 1;
    st.push(f(a, b));
  };
  // The eight pure FUSE pool semantics, as term builders, in the VM's slot order
  // (shared with FUSE_POOL so this can never drift from vm.rs h_fuse).
  const poolFns = {
    ADD: (a, b) => a.add(b),
    SUB: (a, b) => a.sub(b),
    MUL: (a, b) => a.mul(b),
    BAND: (a, b) => a.and(b),
    BOR: (a, b) => a.or(b),
    BXOR: (a, b) => a.xor(b),
    SHL: (a, b) => a.shl(b.and(bv31)),
    SHR: (a, b) => a.shr(b.and(bv31)), // bvashr: arithmetic, matches h_shr
  };

  for (const { name, operand } of stream) {
    switch (name) {
      case "LOADG":
        st.push(vars[operand]);
        nodes += 1;
        break;
      case "PUSHC":
        st.push(Z3.BitVec.val(pool[operand] | 0, 32));
        nodes += 1;
        break;
      case "PUSHI":
        st.push(Z3.BitVec.val(operand | 0, 32));
        nodes += 1;
        break;
      case "ADD":
        bin("ADD", poolFns.ADD);
        break;
      case "SUB":
        bin("SUB", poolFns.SUB);
        break;
      case "MUL":
        bin("MUL", poolFns.MUL);
        break;
      case "BAND":
        bin("BAND", poolFns.BAND);
        break;
      case "BOR":
        bin("BOR", poolFns.BOR);
        break;
      case "BXOR":
        bin("BXOR", poolFns.BXOR);
        break;
      case "SHL":
        bin("SHL", poolFns.SHL);
        break;
      case "SHR":
        bin("SHR", poolFns.SHR);
        break;
      case "NEG":
        need(1, "NEG");
        nodes += 1;
        st.push(st.pop().neg());
        break;
      case "DUP":
        need(1, "DUP");
        st.push(st[st.length - 1]);
        break;
      case "DROP":
        need(1, "DROP");
        st.pop();
        break;
      case "OVER":
        need(2, "OVER");
        st.push(st[st.length - 2]);
        break;
      case "SWAP": {
        need(2, "SWAP");
        const n = st.length;
        const t = st[n - 1];
        st[n - 1] = st[n - 2];
        st[n - 2] = t;
        break;
      }
      case "FUSE": {
        // Handler semantic merging (M45). The key `k` is a pure arithmetic
        // expression over build constants (the opaque quadratic-residue key,
        // itself split/MBA-rewritten), with no symbolic-input dependency, so it
        // folds to a literal. An analyst must perform exactly this constant-fold
        // across the whole split/MBA'd key chain to learn which op FUSE selects —
        // that fold is part of the static cost this metric reflects.
        need(3, "FUSE");
        const k = st.pop();
        const b = st.pop();
        const a = st.pop();
        const folded = await Z3.simplify(k);
        if (!Z3.isBitVecVal(folded)) {
          throw new NotModelableError("liftSymbolic: FUSE key did not fold to a constant");
        }
        const idx = Number(folded.value() & 7n);
        nodes += 1;
        st.push(poolFns[FUSE_POOL[idx]](a, b));
        break;
      }
      case "STOREG":
        need(1, "STOREG");
        return { term: st.pop(), nodes };
      case "HALT":
        break;
      default:
        // DIV/MOD and anything else: not a pure bitvector identity here (same
        // boundary as mba.js symEvalOps). Kernels for this metric avoid them.
        throw new NotModelableError(`liftSymbolic: op '${name}' is not symbolically modelable`);
    }
  }
  return { term: st.length ? st[st.length - 1] : null, nodes };
}
