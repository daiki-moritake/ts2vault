// Code generator: walks the parsed program and emits an instruction list for
// the assembler. Each `if` gets fresh, unique labels. Integer literals are
// emitted here as PUSHI (i32 immediate), which is simplest for codegen; the
// assembler's Pass 0 (M27) then interns every surviving PUSHI into the masked
// constant pool as PUSHC, so no plaintext immediate reaches the shipped module.

import { foldI32Bin, foldI32Unary, foldFixedPointBin, foldMulDiv } from "./i32.js";
import { loopBodyMask } from "./assembler.js";

const INT_MIN = -2147483648;

// Unique labels for control flow *inside* one expression (short-circuit &&/||,
// lazy ?:, array bounds checks — M16). Such a jump never leaves the
// expression's own instructions, and both paths reach the join label with the
// same stack depth, so the expression stays one stack-balanced value: a
// flattened block can still hold it whole. Module-level so labels never
// collide between generators or bodies; label names never reach the output
// (the assembler resolves them to offsets), so the counter's value does not
// change the emitted bytes.
let exprLabelSeq = 0;
const exprLabel = (p) => `x$${p}${exprLabelSeq++}`;

/**
 * Does this IR expression call a user function (and so possibly write state)?
 * Walks every field, so a node kind added later cannot be forgotten here.
 */
export function irHasCall(node) {
  if (!node || typeof node !== "object") return false;
  if (node.kind === "call") return true;
  for (const v of Object.values(node)) {
    if (Array.isArray(v) ? v.some(irHasCall) : irHasCall(v)) return true;
  }
  return false;
}

const LOOP_KINDS = new Set(["while", "dowhile", "for"]);

/**
 * At most how many times one tick runs each function's body: the number of calls
 * that lead to it, or Infinity where a loop or a recursion takes part. tick()
 * itself runs once. The obfuscation passes that add instructions go easy on code
 * that runs often (see the rates in assembler.js).
 *
 * @returns {Map<string, number>} by function name
 */
export function runsPerTick(program) {
  const functions = program.functions || [];
  const callers = new Map(functions.map((f) => [f.name, []])); // [{ from, inLoop }]
  const walk = (node, from, inLoop) => {
    if (!node || typeof node !== "object") return;
    if (node.kind === "call") callers.get(node.name)?.push({ from, inLoop });
    const looped = inLoop || LOOP_KINDS.has(node.kind);
    for (const v of Object.values(node)) walk(v, from, looped);
  };
  walk(program.stmts, null, false);
  for (const f of functions) walk(f.stmts, f.name, false);

  const runs = new Map([[null, 1]]);
  const count = (name) => {
    if (!runs.has(name)) {
      runs.set(name, Infinity); // what a call back into it, a recursion, finds
      runs.set(
        name,
        callers.get(name).reduce((n, c) => n + (c.inLoop ? Infinity : count(c.from)), 0),
      );
    }
    return runs.get(name);
  };
  for (const f of functions) count(f.name);
  return runs;
}

/**
 * Is this IR expression a bare literal or slot read? Such an operand is one
 * instruction, so emitting it twice is as cheap as copying the value and cannot
 * repeat an effect. Anything larger must be emitted ONCE and duplicated on the
 * operand stack (DUP/OVER): emitting the subtree twice doubles the code at every
 * nesting level, and would run a call inside it twice.
 */
export function isLeafOperand(node) {
  return node.kind === "num" || node.kind === "load" || node.kind === "local-load";
}

/**
 * Can evaluating this IR expression trap or have a side effect? True for a
 * user-function call, a bounds-checked subscript, a division/modulo whose
 * divisor is not a nonzero constant, and a fixed-point DIVFP whose divisor is
 * not a nonzero constant (the VM traps on /0; INT_MIN / -1 wraps). Where it is
 * false, evaluating the expression eagerly is observably identical to skipping
 * it, so &&/|| and ?: may keep their branch-free lowering; where it is true
 * they must really skip it (M16).
 */
export function mayTrapOrEffect(node) {
  if (!node || typeof node !== "object") return false;
  if (node.kind === "call" || node.kind === "bounds") return true;
  if (node.kind === "binop" && (node.op === "DIV" || node.op === "MOD")) {
    if (!(node.right.kind === "num" && node.right.v !== 0)) return true;
  }
  // fpop: MULFP never traps; DIVFP traps on a zero divisor (its `b`), exactly
  // like DIV. Its operand keys are a/b/shift, so recurse into them explicitly.
  if (node.kind === "fpop") {
    if (node.op === "DIVFP" && !(node.b.kind === "num" && node.b.v !== 0)) return true;
    for (const k of ["a", "b", "shift"]) {
      if (node[k] && mayTrapOrEffect(node[k])) return true;
    }
  }
  // muldiv traps on a zero divisor too.
  if (node.kind === "muldiv") {
    if (!(node.d.kind === "num" && node.d.v !== 0)) return true;
    return mayTrapOrEffect(node.a) || mayTrapOrEffect(node.b);
  }
  // seq (M42, dynamic const-array read): writes a temp slot (an effect) and
  // carries a bounds check that can trap. Always treat as trap/effect.
  if (node.kind === "seq") return true;
  if (node.kind === "lerp") {
    return ["a", "b", "t", "shift"].some((k) => mayTrapOrEffect(node[k]));
  }
  if (node.kind === "pipe") {
    if (node.steps.some((s) => s.arg && mayTrapOrEffect(s.arg))) return true;
  }
  for (const k of ["expr", "left", "right", "index", "cond", "whenTrue", "whenFalse"]) {
    if (node[k] && mayTrapOrEffect(node[k])) return true;
  }
  if (node.args) for (const a of node.args) if (mayTrapOrEffect(a)) return true;
  return false;
}

// Emit an expression's instructions (leaves one value on the stack). Shared by
// the straight-line generator and the control-flow-flattening generator.
// M36: emit a source marker for `node` at the CURRENT position in `instrs`, if
// the node carries a `.src` (frontend attaches one unless srcMap is off). A
// marker is a no-op entry `{ src: {line, col} }` — no `op`, no `label` — that
// the assembler binds to the NEXT real emitted byte and then drops (zero bytes).
// Pushed at expression/statement ENTRY, before any operands, so it never lands
// inside a `PUSHI; PUSHI; OP` peephole fold window. Harmless when `.src` is
// absent (nothing pushed), which keeps the no-srcMap path byte-identical.
function emitSrcMarker(instrs, node) {
  if (node && node.src !== undefined) instrs.push({ src: node.src });
}

// M36: fold the `{src}` marker entries into a `.src` field on the next REAL
// instruction, returning a marker-free stream. Run BEFORE peephole so peephole
// (and flatten, and the assembler passes) see the exact instruction sequence
// they would without srcMap — the markers can't sit inside a `PUSHI; PUSHI; OP`
// fold window or shift any offset, so emitted bytes are provably unchanged.
// Each real instruction inherits the MOST RECENT marker's src (an expression's
// operands all map to that expression's position); the first real instruction
// after a marker wins, and a run with no marker keeps whatever it had. `{label}`
// markers pass through untouched (they are real jump targets). Mutating `.src`
// onto the shared instruction objects is fine: they are freshly built per emit.
export function bindSrcMarkers(instrs) {
  const out = [];
  let pending;
  for (const ins of instrs) {
    const isSrcMarker = ins.op === undefined && ins.label === undefined && ins.src !== undefined;
    if (isSrcMarker) {
      pending = ins.src;
      continue; // drop the marker entry; its position rides on the next real op
    }
    if (pending !== undefined && ins.op !== undefined && ins.src === undefined) {
      ins.src = pending;
    }
    out.push(ins);
  }
  return out;
}

export function emitExpr(instrs, node) {
  emitSrcMarker(instrs, node);
  switch (node.kind) {
    case "num":
      instrs.push({ op: "PUSHI", i: node.v | 0 });
      break;
    case "load":
      instrs.push({ op: "LOADG", g: node.g });
      break;
    case "local-load":
      instrs.push({ op: "LOADL", l: node.slot });
      break;
    case "seq":
      // M42: a store-then-value sequence used by a dynamic const-array read:
      // evaluate `store.expr`, write it to a temp local (so the index + its
      // bounds check run exactly once), then evaluate `value` (which reads the
      // local). Leaves exactly `value` on the stack.
      emitExpr(instrs, node.store.expr);
      instrs.push({ op: "STOREL", l: node.store.slot });
      emitExpr(instrs, node.value);
      break;
    case "call":
      // Push args left-to-right (so arg0 is deepest), then CALL. The assembler
      // resolves the function label to an absolute code offset. nargs/nlocals
      // come from the function's signature (filled in by the program emitter).
      for (const a of node.args) emitExpr(instrs, a);
      instrs.push({ op: "CALL", fn: node.name });
      break;
    case "index":
      // arr[i]  ->  push (base + i), LOADI. `index` is the flat offset within
      // the array; each dynamic subscript in it is wrapped in a `bounds` node
      // (M16), so an out-of-range subscript traps instead of reaching a
      // neighbouring state slot. The VM additionally checks the globals window.
      instrs.push({ op: "PUSHI", i: node.base });
      emitExpr(instrs, node.index);
      instrs.push({ op: "ADD" });
      instrs.push({ op: "LOADI" });
      break;
    case "bounds": {
      // A subscript checked against its dimension (M16): yields i when
      // 0 <= i < n, else traps. Comparing the values with the sign bit
      // flipped is the unsigned compare i <u n (a negative i becomes huge), so
      // one test covers both ends.
      //   i; DUP; PUSHI MIN; BXOR; PUSHI n^MIN; LT; JNZ ok;
      //   DROP; PUSHI -1; LOADI     <- globals[-1]: the VM traps (bad-global)
      //   ok:
      // The trap path keeps the stack depth of the in-range path, so the
      // expression stays balanced even though it is never resumed.
      const ok = exprLabel("in");
      emitExpr(instrs, node.expr);
      instrs.push({ op: "DUP" });
      instrs.push({ op: "PUSHI", i: INT_MIN });
      instrs.push({ op: "BXOR" });
      instrs.push({ op: "PUSHI", i: (node.n ^ INT_MIN) | 0 });
      instrs.push({ op: "LT" });
      instrs.push({ op: "JNZ", label: ok });
      instrs.push({ op: "DROP" });
      instrs.push({ op: "PUSHI", i: -1 });
      instrs.push({ op: "LOADI" });
      instrs.push({ label: ok });
      break;
    }
    case "neg":
      emitExpr(instrs, node.expr);
      instrs.push({ op: "NEG" });
      break;
    case "isqrt":
      // Integer square root (M47): push x, then the single ISQRT opcode (it pops
      // x and pushes floor(sqrt(x)), 0 for x < 0). A fully-constant call folds in
      // the bytecode peephole below (the `PUSHI x; ISQRT` window).
      emitExpr(instrs, node.expr);
      instrs.push({ op: "ISQRT" });
      break;
    case "not":
      // Logical NOT: NOT maps 0 -> 1 and nonzero -> 0 (see vm.rs h_not).
      emitExpr(instrs, node.expr);
      instrs.push({ op: "NOT" });
      break;
    case "logic":
      // The value is that of the operand which decides, as in TS (M85): `a || 10` is
      // a, or 10 where a is 0.
      if (mayTrapOrEffect(node.right)) {
        // Real short-circuit (M16): the right operand could trap or has a side
        // effect (`x != 0 && 100 / x > 2`, `i < n && a[i] == 0`, `ok && f()`),
        // so it must not run when the left operand already decides the result.
        //   a; DUP; JZ end (&&) / JNZ end (||); DROP; b; end:
        // Both paths leave exactly one value.
        const end = exprLabel(node.op === "AND" ? "and" : "or");
        emitExpr(instrs, node.left);
        instrs.push({ op: "DUP" });
        instrs.push({ op: node.op === "AND" ? "JZ" : "JNZ", label: end });
        instrs.push({ op: "DROP" });
        emitExpr(instrs, node.right);
        instrs.push({ label: end });
        break;
      }
      // Branch-free &&/|| when the right operand is pure and cannot trap, so
      // evaluating it eagerly is observably identical to short-circuiting. The
      // left operand runs first: a call in it may write what the right one reads.
      if (node.op === "AND") {
        // a && b  ->  bool(a) * b
        emitBool(instrs, node.left);
        emitExpr(instrs, node.right);
        instrs.push({ op: "MUL" });
      } else if (node.right.kind === "logic" && node.right.op === "OR") {
        // a || (b || c)  ->  (a || b) || c, the same value, so that a long chain needs
        // no more of the operand stack than a short one.
        let { left, right } = node;
        while (right.kind === "logic" && right.op === "OR") {
          left = { kind: "logic", op: "OR", left, right: right.left };
          right = right.right;
        }
        emitExpr(instrs, { kind: "logic", op: "OR", left, right });
      } else if (isZeroOrOne(node)) {
        // a || b  ->  a | b, where both are 0 or 1
        emitExpr(instrs, node.left);
        emitExpr(instrs, node.right);
        instrs.push({ op: "BOR" });
      } else {
        // a || b  ->  a + !a * b
        emitExpr(instrs, node.left); // a
        instrs.push({ op: "DUP" });
        instrs.push({ op: "NOT" }); // a !a
        emitExpr(instrs, node.right); // a !a b
        instrs.push({ op: "MUL" });
        instrs.push({ op: "ADD" });
      }
      break;
    case "binop":
      emitExpr(instrs, node.left);
      emitExpr(instrs, node.right);
      instrs.push({ op: node.op }); // ADD/SUB/.../MIN/MAX/EQ/...
      break;
    case "pipe":
      // A long left-to-right chain over one running value: `expr`, then each
      // step in turn. The same code a left-nested tree of binops would give,
      // but flat, so a thousand-element hash() or table is a loop here rather
      // than a thousand levels of recursion.
      //   { op, arg }   v OP arg
      //   { xorshr: k } v ^ (v >>> k), reading v through a DUP so that the
      //                 chain below is emitted once however many steps follow
      emitExpr(instrs, node.expr);
      for (const step of node.steps) {
        if (step.xorshr !== undefined) {
          instrs.push({ op: "DUP" });
          instrs.push({ op: "PUSHI", i: step.xorshr });
          instrs.push({ op: "USHR" });
          instrs.push({ op: "BXOR" });
        } else {
          emitExpr(instrs, step.arg);
          instrs.push({ op: step.op });
        }
      }
      break;
    // The built-ins below read an operand more than once. Each operand is
    // emitted once, in source order, and re-read through DUP/OVER.
    case "abs":
      // |x| = max(x, -x)
      emitExpr(instrs, node.expr); // x
      instrs.push({ op: "DUP" }); // x x
      instrs.push({ op: "NEG" }); // x -x
      instrs.push({ op: "MAX" });
      break;
    case "sign":
      // sign(x) = (x > 0) - (x < 0)
      emitExpr(instrs, node.expr); // x
      instrs.push({ op: "DUP" }); // x x
      instrs.push({ op: "PUSHI", i: 0 });
      instrs.push({ op: "GT" }); // x gt
      instrs.push({ op: "SWAP" }); // gt x
      instrs.push({ op: "PUSHI", i: 0 });
      instrs.push({ op: "LT" }); // gt lt
      instrs.push({ op: "SUB" });
      break;
    case "avg":
      // floor((a + b) / 2) = (a & b) + ((a ^ b) >> 1). With d = a ^ b, a & b is
      // a - (a & d), so the sum is a - ((a & d) - (d >> 1)): exact modulo 2^32,
      // and it needs `b` only once.
      emitExpr(instrs, node.left); // a
      emitExpr(instrs, node.right); // a b
      instrs.push({ op: "OVER" });
      instrs.push({ op: "BXOR" }); // a d
      instrs.push({ op: "OVER" });
      instrs.push({ op: "OVER" }); // a d a d
      instrs.push({ op: "BAND" }); // a d (a&d)
      instrs.push({ op: "SWAP" }); // a (a&d) d
      instrs.push({ op: "PUSHI", i: 1 });
      instrs.push({ op: "SHR" }); // a (a&d) (d>>1)
      instrs.push({ op: "SUB" });
      instrs.push({ op: "SUB" });
      break;
    case "lerp":
      // a + mulfp(b - a, t, shift)
      emitExpr(instrs, node.a); // a
      instrs.push({ op: "DUP" }); // a a
      emitExpr(instrs, node.b); // a a b
      instrs.push({ op: "SWAP" }); // a b a
      instrs.push({ op: "SUB" }); // a (b-a)
      emitExpr(instrs, node.t);
      emitExpr(instrs, node.shift);
      instrs.push({ op: "MULFP" });
      instrs.push({ op: "ADD" });
      break;
    case "fpop":
      // Fixed-point mulfp/divfp (M40): push a, b, shift, then the single
      // MULFP/DIVFP opcode (it pops shift, b, a and uses a 64-bit intermediate).
      // A fully-constant call folds in the bytecode peephole below (the
      // `PUSHI PUSHI PUSHI MULFP/DIVFP` window), matching the VM bit-for-bit.
      emitExpr(instrs, node.a);
      emitExpr(instrs, node.b);
      emitExpr(instrs, node.shift);
      instrs.push({ op: node.op }); // MULFP / DIVFP
      break;
    case "muldiv":
      // a * b / d rounded once (M84): the three operands, the rounding mode, MULDIV.
      emitExpr(instrs, node.a);
      emitExpr(instrs, node.b);
      emitExpr(instrs, node.d);
      instrs.push({ op: "PUSHI", i: node.mode });
      instrs.push({ op: "MULDIV" });
      break;
    case "pow":
      // x ** n for a constant n, by repeated squaring, highest bit of n first.
      emitExpr(instrs, node.expr); // x
      emitPower(instrs, node.n);
      break;
    case "ternary": {
      if (node.lazy || mayTrapOrEffect(node.whenTrue) || mayTrapOrEffect(node.whenFalse)) {
        // Lazy ?: (M16): an arm could trap or has a side effect, so only the
        // selected arm may run. `lazy` asks for it where the arms are merely long.
        //   cond; JZ else; a; JMP end; else: b; end:
        const els = exprLabel("te");
        const end = exprLabel("tx");
        emitExpr(instrs, node.cond);
        instrs.push({ op: "JZ", label: els });
        emitExpr(instrs, node.whenTrue);
        instrs.push({ op: "JMP", label: end });
        instrs.push({ label: els });
        emitExpr(instrs, node.whenFalse);
        instrs.push({ label: end });
        break;
      }
      // Both arms pure and trap-free: branch-free. Three shapes, because the
      // arm that is read twice must not be emitted twice unless it is a leaf —
      // in a chain `c1 ? v1 : c2 ? v2 : ...` every further arm sits in
      // whenFalse, so a second copy would double the code at each level.
      if (isLeafOperand(node.whenFalse)) {
        // bool(cond) * (a - b) + b. The condition runs FIRST, as in TS: a call
        // in it may write state an arm reads (`h() > 0 ? 1 : e` where h() does
        // `e++` must see the new e in both reads of b). M19, found by the
        // fuzzer.
        emitBool(instrs, node.cond); // t            (t in {0,1})
        emitExpr(instrs, node.whenTrue); // t a
        emitExpr(instrs, node.whenFalse); // t a b
        instrs.push({ op: "SUB" }); // t (a-b)
        instrs.push({ op: "MUL" }); // t*(a-b)
        emitExpr(instrs, node.whenFalse); // t*(a-b) b
        instrs.push({ op: "ADD" }); // t*(a-b) + b
      } else if (!irHasCall(node.cond)) {
        // b + (a - b) * bool(cond), arms first. Nothing the condition does can
        // change what a pure arm reads, so the order is unobservable, and a
        // chain in whenFalse is finished before anything else is pushed: the
        // stack depth does not grow with the number of arms.
        emitExpr(instrs, node.whenFalse); // b
        emitExpr(instrs, node.whenTrue); // b a
        instrs.push({ op: "OVER" });
        instrs.push({ op: "SUB" }); // b (a-b)
        emitBool(instrs, node.cond); // b (a-b) t
        instrs.push({ op: "MUL" });
        instrs.push({ op: "ADD" });
      } else {
        // a * t + b * (1 - t), the condition first: it calls a function, which
        // may write what the arms read.
        emitBool(instrs, node.cond); // t
        emitExpr(instrs, node.whenTrue); // t a
        instrs.push({ op: "OVER" });
        instrs.push({ op: "MUL" }); // t a*t
        instrs.push({ op: "SWAP" }); // a*t t
        emitExpr(instrs, node.whenFalse); // a*t t b
        instrs.push({ op: "SWAP" });
        instrs.push({ op: "NOT" }); // a*t b (1-t)
        instrs.push({ op: "MUL" });
        instrs.push({ op: "ADD" });
      }
      break;
    }
    default:
      throw new Error(`cannot generate expr kind: ${node.kind}`);
  }
}

// Replace the x on top of the stack by x ** n (n >= 0).
function emitPower(instrs, n) {
  if (n === 0) {
    instrs.push({ op: "DROP" }, { op: "PUSHI", i: 1 });
    return;
  }
  const top = 31 - Math.clz32(n);
  const last = 31 - Math.clz32(n & -n); // the lowest bit set: the last use of x
  if (top !== last) instrs.push({ op: "DUP" }); // x r, with r = x
  for (let bit = top - 1; bit >= 0; bit--) {
    instrs.push({ op: "DUP" }, { op: "MUL" }); // r * r
    if (bit === last) instrs.push({ op: "MUL" });
    else if ((n >> bit) & 1) instrs.push({ op: "OVER" }, { op: "MUL" });
  }
}

// Emit an expression and normalize its value to 0/1 (NOT;NOT: nonzero->1,
// 0->0). Used to build the branch-free && and ?:.
function emitBool(instrs, node) {
  emitExpr(instrs, node);
  if (isZeroOrOne(node)) return;
  instrs.push({ op: "NOT" });
  instrs.push({ op: "NOT" });
}

const COMPARISONS = new Set(["EQ", "NE", "LT", "LE", "GT", "GE"]);

// Is the value of this IR expression 0 or 1 whatever the state is? Not known of a
// slot, also of one declared boolean: the host may write any i32 there.
function isZeroOrOne(node) {
  if (node.kind === "logic") return isZeroOrOne(node.left) && isZeroOrOne(node.right);
  if (node.kind === "num") return node.v === 0 || node.v === 1;
  return node.kind === "not" || (node.kind === "binop" && COMPARISONS.has(node.op));
}

// Emit a single straight-line (non-control-flow) statement's instructions.
// Shared helper; `assign` and `emit` only. Used by both generators.
export function emitLinearStmt(instrs, node) {
  emitSrcMarker(instrs, node);
  switch (node.kind) {
    case "assign":
      emitExpr(instrs, node.expr);
      instrs.push({ op: "STOREG", g: node.g });
      break;
    case "local-store":
      emitExpr(instrs, node.expr);
      instrs.push({ op: "STOREL", l: node.slot });
      break;
    case "store-index":
      // arr[i] = e  ->  push e, push (base + i), STOREI. STOREI pops index then
      // value, so value must be pushed first. Where that order would be
      // observable (a call in the index or the value), the frontend has already
      // computed the index into a temp slot, so `index` is a plain slot load.
      emitExpr(instrs, node.expr);
      instrs.push({ op: "PUSHI", i: node.base });
      emitExpr(instrs, node.index);
      instrs.push({ op: "ADD" });
      instrs.push({ op: "STOREI" });
      break;
    case "emit":
      instrs.push({ op: "PUSHI", i: node.tag | 0 });
      for (const a of node.args) emitExpr(instrs, a);
      instrs.push({ op: "EMIT", n: node.args.length + 1 });
      break;
    case "call-stmt":
      // A call used for its side effects. CALL always leaves a return value on
      // the stack (void functions RET 0 by convention); drop it so the stack
      // stays balanced — exactly what a statement expects.
      emitExpr(instrs, node.call);
      instrs.push({ op: "DROP" });
      break;
    case "block":
      // A sequence of linear statements, e.g. an element store whose index is
      // first computed into a temp slot (M16) used as a `for` update.
      for (const s of node.stmts) emitLinearStmt(instrs, s);
      break;
    default:
      throw new Error(`not a linear statement: ${node.kind}`);
  }
}

export function generate(program) {
  const instrs = [];
  let labelSeq = 0;
  const freshLabel = (base) => `${base}_${labelSeq++}`;
  const fnTable = functionTable(program);
  // Stack of { brk, cont } label pairs for the enclosing loops, so `break`
  // and `continue` resolve to the innermost loop.
  const loops = [];

  function emitStmt(node) {
    // Tag control-flow statements (if/while/return/…) with their source here;
    // the leaf kinds below delegate to emitLinearStmt, which tags them itself —
    // a duplicate consecutive marker, collapsed by the assembler's dedup.
    emitSrcMarker(instrs, node);
    switch (node.kind) {
      case "assign":
      case "local-store":
      case "store-index":
      case "emit":
      case "call-stmt":
        emitLinearStmt(instrs, node);
        break;
      case "return":
        emitExpr(instrs, node.expr);
        instrs.push({ op: "RET" });
        break;
      case "halt":
        // `return;` in tick(): end the tick here, as its final HALT does.
        instrs.push({ op: "HALT" });
        break;
      case "break": {
        const target = resolveLoop(loops, node.label, "break");
        instrs.push({ op: "JMP", label: target.brk });
        break;
      }
      case "continue": {
        const target = resolveLoop(loops, node.label, "continue");
        instrs.push({ op: "JMP", label: target.cont });
        break;
      }
      case "block":
        for (const s of node.stmts) emitStmt(s);
        break;
      case "breakable": {
        // A switch whose case breaks out of the middle of its body (M18): an
        // unlabeled `break` inside jumps past the end. Not a continue target.
        const endLabel = freshLabel("bend");
        loops.push({ brk: endLabel, cont: null, label: undefined, breakOnly: true });
        emitStmt(node.body);
        loops.pop();
        instrs.push({ label: endLabel });
        break;
      }
      case "if": {
        // cond; JZ else; then; JMP end; else: els; end:
        const elseLabel = freshLabel("else");
        const endLabel = freshLabel("end");
        emitExpr(instrs, node.cond);
        instrs.push({ op: "JZ", label: node.els ? elseLabel : endLabel });
        emitStmt(node.then);
        if (node.els) {
          instrs.push({ op: "JMP", label: endLabel });
          instrs.push({ label: elseLabel });
          emitStmt(node.els);
        }
        instrs.push({ label: endLabel });
        break;
      }
      case "while": {
        // top: cond; JZ end; body; JMP top; end:
        // The VM's STEP_LIMIT bounds any loop, so an accidental infinite loop
        // traps rather than hanging the host. continue -> top (re-test cond).
        const topLabel = freshLabel("wtop");
        const endLabel = freshLabel("wend");
        instrs.push({ label: topLabel });
        emitExpr(instrs, node.cond);
        instrs.push({ op: "JZ", label: endLabel });
        loops.push({ brk: endLabel, cont: topLabel, label: node.label });
        emitStmt(node.body);
        loops.pop();
        instrs.push({ op: "JMP", label: topLabel });
        instrs.push({ label: endLabel });
        break;
      }
      case "dowhile": {
        // top: body; cont: cond; JNZ top; end:
        // The body runs once before the first test. continue -> the cond test
        // (so a `continue` still re-evaluates the guard); break -> end.
        const topLabel = freshLabel("dtop");
        const contLabel = freshLabel("dcont");
        const endLabel = freshLabel("dend");
        instrs.push({ label: topLabel });
        loops.push({ brk: endLabel, cont: contLabel, label: node.label });
        emitStmt(node.body);
        loops.pop();
        instrs.push({ label: contLabel });
        emitExpr(instrs, node.cond);
        instrs.push({ op: "JNZ", label: topLabel });
        instrs.push({ label: endLabel });
        break;
      }
      case "for": {
        // top: cond; JZ end; body; upd: update; JMP top; end:
        // continue jumps to `upd` so the update always runs before re-testing.
        const topLabel = freshLabel("ftop");
        const updLabel = freshLabel("fupd");
        const endLabel = freshLabel("fend");
        instrs.push({ label: topLabel });
        emitExpr(instrs, node.cond);
        instrs.push({ op: "JZ", label: endLabel });
        loops.push({ brk: endLabel, cont: updLabel, label: node.label });
        emitStmt(node.body);
        loops.pop();
        instrs.push({ label: updLabel });
        if (node.update) emitLinearStmt(instrs, node.update);
        instrs.push({ op: "JMP", label: topLabel });
        instrs.push({ label: endLabel });
        break;
      }
      default:
        throw new Error(`cannot generate stmt kind: ${node.kind}`);
    }
  }

  // Reserve tick()'s own local slots (fp = 0 at tick entry, so locals live at
  // stack[0..tickLocals]). Unlike a called function, the tick body gets no CALL
  // to reserve its frame, so we zero-fill the slots here.
  const tickLocals = program.tickLocals || 0;
  for (let i = 0; i < tickLocals; i++) instrs.push({ op: "PUSHI", i: 0 });

  // tick() body, then HALT (the entry never RETs).
  for (const s of program.stmts) emitStmt(s);
  instrs.push({ op: "HALT" });

  // Then each user function: label, body, and a safety trailer so a function
  // that falls off its end still returns a value (0) rather than running past.
  for (const fn of program.functions || []) {
    instrs.push({ label: fnLabel(fn.name) });
    for (const s of fn.stmts) emitStmt(s);
    instrs.push({ op: "PUSHI", i: 0 });
    instrs.push({ op: "RET" });
  }

  resolveCalls(instrs, fnTable);
  // Bind M36 source markers onto their instructions BEFORE peephole, so peephole
  // sees a marker-free stream and its folds/offsets are byte-identical to the
  // no-srcMap build.
  const bound = bindSrcMarkers(instrs);
  // Peephole the whole straight-line stream (no decoys here): fold constant
  // sub-sequences left by lowering and drop redundant 0/1 normalization (M22).
  return stateRuns(peephole(bound), program);
}

// Put on every entry of the straight-line stream how often one tick can run it, as
// the flattener does for its own. Inside a function the loops can be read off the
// jumps, but not that a loop elsewhere calls the function: that takes the call graph.
function stateRuns(instrs, program) {
  const runs = runsPerTick(program);
  const ofBody = new Map((program.functions || []).map((f) => [fnLabel(f.name), runs.get(f.name)]));
  const inLoop = loopBodyMask(instrs);
  let own = 1; // tick(), which comes first
  instrs.forEach((ins, i) => {
    if (isLabelMarker(ins)) own = ofBody.get(ins.label) ?? own;
    ins.runs = inLoop[i] ? Infinity : own;
  });
  return instrs;
}

// --- peephole optimizer (M22) ---------------------------------------------
//
// A label-safe cleanup over an emitted instruction list ({op,...} / {label}
// markers). It removes redundancy that the lowering admits for simplicity —
// `emitBool` appends NOT;NOT to a table read or a `?:` that is already 0/1; `~x`
// becomes NEG then SUB 1; `abs`/branch-free `?:`/bounds checks fold constants —
// and so trims the per-tick instruction count (the STEP_LIMIT headroom that
// M20/M21 kept bumping into) without any new opcode (v5) and without changing
// observable behavior: every rule is value-preserving and stack-neutral, folds
// exactly match the VM's i32 semantics (vm.rs), and a constant `/0`/`%0` is
// left intact so it still traps at run time.
//
// It runs ONLY over semantic code — the straight-line stream, and each real
// flattened block's body — never over the flattener's decoys or its dispatcher,
// so the obfuscation (decoy arms that look like real computation, the binary
// search over arm ids) is untouched.

const PEEPHOLE_FOLDABLE = new Set([
  "ADD",
  "SUB",
  "MUL",
  "MIN",
  "MAX",
  "EQ",
  "NE",
  "LT",
  "LE",
  "GT",
  "GE",
  "BAND",
  "BOR",
  "BXOR",
  "SHL",
  "SHR",
  "USHR",
  "DIV",
  "MOD",
]);
// Ops whose result is already 0/1, so a following NOT;NOT (normalization) is a
// no-op and can be dropped.
const PEEPHOLE_BOOL = new Set(["EQ", "NE", "LT", "LE", "GT", "GE", "NOT"]);

// Fold `a OP b` with the VM's exact i32 semantics. Arithmetic/bitwise ops go
// through the shared i32 evaluator (foldI32Bin); the comparisons (whose result
// is a 0/1 the IR evaluator never folds) stay here. Returns null when the op
// must NOT be folded — DIV/MOD by zero (the VM traps, so leaving the
// instructions preserves that trap), or an op the peephole doesn't fold.
function foldBinConst(op, a, b) {
  switch (op) {
    case "EQ":
      return (a | 0) === (b | 0) ? 1 : 0;
    case "NE":
      return (a | 0) !== (b | 0) ? 1 : 0;
    case "LT":
      return (a | 0) < (b | 0) ? 1 : 0;
    case "LE":
      return (a | 0) <= (b | 0) ? 1 : 0;
    case "GT":
      return (a | 0) > (b | 0) ? 1 : 0;
    case "GE":
      return (a | 0) >= (b | 0) ? 1 : 0;
    default: {
      const v = foldI32Bin(op, a, b);
      // DIV_BY_ZERO and "unhandled op" both become null (don't fold).
      return typeof v === "number" ? v : null;
    }
  }
}

function foldUnaryConst(op, a) {
  if (op === "NOT") return (a | 0) === 0 ? 1 : 0;
  const v = foldI32Unary(op, a);
  return v === undefined ? null : v;
}

// Is `x OP k == x` (a right-operand identity)? Lets `v + 0`, `v * 1`, `v | 0`,
// `v & -1`, `v << 0`, ... collapse to just `v`. Not MOD (x%1 is 0, not x) and
// not MUL by 0 (that would need a DROP + PUSHI 0, no smaller).
function isRightIdentity(op, k) {
  switch (op) {
    case "ADD":
    case "SUB":
    case "BOR":
    case "BXOR":
      return k === 0;
    case "MUL":
    case "DIV":
      return k === 1;
    case "BAND":
      return k === -1;
    case "SHL":
    case "SHR":
    case "USHR":
      return (k & 31) === 0;
    default:
      return false;
  }
}

const isPushi = (x) => x !== undefined && x.op === "PUSHI";
const isLabelMarker = (x) => x !== undefined && x.op === undefined && x.label !== undefined;

// Try to simplify the tail of `out` by one rule. Returns true if it changed.
// Every rule only touches real instructions (those with `.op`); a label marker
// is a jump target and a hard barrier, so no fusion crosses one.
function reducePeepholeTail(out) {
  const n = out.length;
  const t1 = out[n - 1];
  const t2 = out[n - 2];
  const t3 = out[n - 3];
  const t4 = out[n - 4];
  const t5 = out[n - 5];
  if (!t1 || t1.op === undefined) return false;

  // PUSHI a; PUSHI b; PUSHI d; PUSHI m; MULDIV  ->  PUSHI fold(a,b,d,m), unless d is 0.
  if (t1.op === "MULDIV" && isPushi(t2) && isPushi(t3) && isPushi(t4) && isPushi(t5)) {
    const v = foldMulDiv(t5.i, t4.i, t3.i, t2.i);
    if (typeof v === "number") {
      out.splice(n - 5, 5, { op: "PUSHI", i: v });
      return true;
    }
  }

  // PUSHI a; PUSHI b; PUSHI s; MULFP|DIVFP  ->  PUSHI fold(a,b,s)
  // (3-wide: the fixed-point ops take value, value, shift.) A constant DIVFP /0
  // yields DIV_BY_ZERO (not a number), so it is left unfolded to trap at runtime
  // — exactly as the 2-wide DIV/0 fold below is.
  if ((t1.op === "MULFP" || t1.op === "DIVFP") && isPushi(t2) && isPushi(t3) && isPushi(t4)) {
    const v = foldFixedPointBin(t1.op, t4.i, t3.i, t2.i);
    if (typeof v === "number") {
      out.splice(n - 4, 4, { op: "PUSHI", i: v | 0 });
      return true;
    }
  }
  // PUSHI a; PUSHI b; OP  ->  PUSHI fold(a,b)
  if (PEEPHOLE_FOLDABLE.has(t1.op) && isPushi(t2) && isPushi(t3)) {
    const v = foldBinConst(t1.op, t3.i, t2.i);
    if (v !== null) {
      out.splice(n - 3, 3, { op: "PUSHI", i: v | 0 });
      return true;
    }
  }
  // PUSHI a; NEG|NOT|ISQRT  ->  PUSHI fold(a)
  if ((t1.op === "NEG" || t1.op === "NOT" || t1.op === "ISQRT") && isPushi(t2)) {
    const v = foldUnaryConst(t1.op, t2.i);
    out.splice(n - 2, 2, { op: "PUSHI", i: v | 0 });
    return true;
  }
  // <produces 0/1>; NOT; NOT  ->  <produces 0/1>   (normalization is redundant)
  if (t1.op === "NOT" && t2 && t2.op === "NOT" && t3 && PEEPHOLE_BOOL.has(t3.op)) {
    out.splice(n - 2, 2);
    return true;
  }
  // NEG; NEG  ->  (nothing)
  if (t1.op === "NEG" && t2 && t2.op === "NEG") {
    out.splice(n - 2, 2);
    return true;
  }
  // X; PUSHI k; OP  ->  X   when `? OP k` is the identity (X is not a constant,
  // else the fold rule above already handled it).
  if (isPushi(t2) && !isPushi(t3) && isRightIdentity(t1.op, t2.i | 0)) {
    out.splice(n - 2, 2);
    return true;
  }
  return false;
}

/**
 * Peephole a single instruction list in place-safe fashion (returns a new list).
 * Label-safe and stack-neutral; see the block comment above. Iterates to a fixed
 * point so reductions can cascade.
 *
 * @param {Array} instrs  {op,...} instructions and {label} markers
 * @returns {Array} the simplified list
 */
export function peephole(instrs) {
  let cur = instrs;
  for (let pass = 0; pass <= cur.length + 2; pass++) {
    const out = [];
    let changed = false;
    let dead = false; // after an unconditional terminator, until the next label
    for (const ins of cur) {
      if (isLabelMarker(ins)) {
        // A jump target: code is reachable again. Also thread a `JMP L` that
        // sits immediately before `L:` (jump to the next instruction).
        dead = false;
        const last = out[out.length - 1];
        if (last && last.op === "JMP" && last.label === ins.label) {
          out.pop();
          changed = true;
        }
        out.push(ins);
        continue;
      }
      if (dead) {
        // Unreachable instruction between a terminator and the next label: drop.
        changed = true;
        continue;
      }
      out.push(ins);
      while (reducePeepholeTail(out)) changed = true;
      const t = out[out.length - 1];
      if (t && (t.op === "JMP" || t.op === "RET" || t.op === "HALT")) dead = true;
    }
    if (!changed) return out;
    cur = out;
  }
  return cur;
}

// Resolve a break/continue to its target loop on the `loops` stack. With no
// label it is the innermost loop (top of stack); with a label `L` it is the
// nearest enclosing loop whose IR node carried `label === L`. Shared by the
// straight-line and flattening generators so both resolve labels identically.
export function resolveLoop(loops, label, kind) {
  if (label === undefined || label === null) {
    // An unlabeled break targets the innermost entry, which may be a switch's
    // `breakable` block; an unlabeled continue skips those (a switch is not a
    // continue target in TS) and reaches the innermost real loop.
    for (let i = loops.length - 1; i >= 0; i--) {
      if (kind === "continue" && loops[i].breakOnly) continue;
      return loops[i];
    }
    throw new Error(`\`${kind}\` outside a loop`);
  }
  for (let i = loops.length - 1; i >= 0; i--) {
    if (loops[i].label === label) return loops[i];
  }
  throw new Error(`\`${kind} ${label}\` has no enclosing loop labeled '${label}'`);
}

// Label for a function's entry point.
export function fnLabel(name) {
  return `fn$${name}`;
}

// Build name -> { nargs, nlocals } from the program's function signatures.
export function functionTable(program) {
  const t = new Map();
  for (const fn of program.functions || []) {
    t.set(fn.name, { nargs: fn.nparams, nlocals: fn.nlocals });
  }
  return t;
}

// Fill each CALL's label/nargs/nlocals from the function table. Shared by the
// straight-line generator and the flattener so both resolve calls identically.
export function resolveCalls(instrs, fnTable) {
  for (const ins of instrs) {
    if (ins.op === "CALL" && ins.fn !== undefined && ins.label === undefined) {
      const sig = fnTable.get(ins.fn);
      if (!sig) throw new Error(`call to unknown function: ${ins.fn}`);
      ins.label = fnLabel(ins.fn);
      ins.nargs = sig.nargs;
      ins.nlocals = sig.nlocals;
    }
  }
}
