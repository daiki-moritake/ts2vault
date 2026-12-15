// Code generator: walks the parsed program and emits an instruction list for
// the assembler. Each `if` gets fresh, unique labels. Large integer literals
// that don't fit the inline PUSHI niche could be interned via PUSHC; for M1 we
// always use PUSHI (i32 immediate) since it is simplest and the VM supports it.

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
 * Can evaluating this IR expression trap or have a side effect? True for a
 * user-function call, a bounds-checked subscript, and a division/modulo whose
 * divisor is not a nonzero constant (the VM traps on /0; INT_MIN / -1 wraps).
 * Where it is false, evaluating the expression eagerly is observably identical
 * to skipping it, so &&/|| and ?: may keep their branch-free lowering; where it
 * is true they must really skip it (M16).
 */
export function mayTrapOrEffect(node) {
  if (!node || typeof node !== "object") return false;
  if (node.kind === "call" || node.kind === "bounds") return true;
  if (node.kind === "binop" && (node.op === "DIV" || node.op === "MOD")) {
    if (!(node.right.kind === "num" && node.right.v !== 0)) return true;
  }
  for (const k of ["expr", "left", "right", "index", "cond", "whenTrue", "whenFalse"]) {
    if (node[k] && mayTrapOrEffect(node[k])) return true;
  }
  if (node.args) for (const a of node.args) if (mayTrapOrEffect(a)) return true;
  return false;
}

// Emit an expression's instructions (leaves one value on the stack). Shared by
// the straight-line generator and the control-flow-flattening generator.
export function emitExpr(instrs, node) {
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
    case "not":
      // Logical NOT: NOT maps 0 -> 1 and nonzero -> 0 (see vm.rs h_not).
      emitExpr(instrs, node.expr);
      instrs.push({ op: "NOT" });
      break;
    case "logic":
      if (mayTrapOrEffect(node.right)) {
        // Real short-circuit (M16): the right operand could trap or has a side
        // effect (`x != 0 && 100 / x > 2`, `i < n && a[i] == 0`, `ok && f()`),
        // so it must not run when the left operand already decides the result.
        //   bool(a); DUP; JZ end (&&) / JNZ end (||); DROP; bool(b); end:
        // Both paths leave exactly one 0/1 value.
        const end = exprLabel(node.op === "AND" ? "and" : "or");
        emitBool(instrs, node.left);
        instrs.push({ op: "DUP" });
        instrs.push({ op: node.op === "AND" ? "JZ" : "JNZ", label: end });
        instrs.push({ op: "DROP" });
        emitBool(instrs, node.right);
        instrs.push({ label: end });
        break;
      }
      // Branch-free &&/|| when the right operand is pure and cannot trap, so
      // evaluating it eagerly is observably identical to short-circuiting.
      // Both operands are normalized to 0/1 via NOT;NOT, then combined with a
      // pure op — no jumps at all.
      //   a && b  ->  bool(a) * bool(b)              (1 iff both nonzero)
      //   a || b  ->  bool(bool(a) + bool(b))        (1 iff either nonzero)
      emitBool(instrs, node.left);
      emitBool(instrs, node.right);
      if (node.op === "AND") {
        instrs.push({ op: "MUL" });
      } else {
        // OR: sum (0,1,2) then normalize to 0/1 with NOT;NOT.
        instrs.push({ op: "ADD" });
        instrs.push({ op: "NOT" });
        instrs.push({ op: "NOT" });
      }
      break;
    case "binop":
      emitExpr(instrs, node.left);
      emitExpr(instrs, node.right);
      instrs.push({ op: node.op }); // ADD/SUB/.../MIN/MAX/EQ/...
      break;
    case "ternary": {
      if (mayTrapOrEffect(node.whenTrue) || mayTrapOrEffect(node.whenFalse)) {
        // Lazy ?: (M16): an arm could trap or has a side effect, so only the
        // selected arm may run.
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
      // Both arms pure and trap-free: branch-free as  bool(cond) * (a - b) + b.
      // Evaluating b twice and a once is then observably identical to `?:` —
      // provided the condition runs FIRST, as in TS: a call in it may write
      // state an arm reads (`h() > 0 ? 1 : e` where h() does `e++` must see
      // the new e in both reads of b). M19, found by the fuzzer.
      emitBool(instrs, node.cond);           // t            (t in {0,1})
      emitExpr(instrs, node.whenTrue);       // t a
      emitExpr(instrs, node.whenFalse);      // t a b
      instrs.push({ op: "SUB" });            // t (a-b)
      instrs.push({ op: "MUL" });            // t*(a-b)
      emitExpr(instrs, node.whenFalse);      // t*(a-b) b
      instrs.push({ op: "ADD" });            // t*(a-b) + b
      break;
    }
    default:
      throw new Error(`cannot generate expr kind: ${node.kind}`);
  }
}

// Emit an expression and normalize its value to 0/1 (NOT;NOT: nonzero->1,
// 0->0). Used to build branch-free &&/||. If the subexpression is already a
// comparison/logic/not (which yield 0/1), the normalization is redundant but
// harmless; we keep it unconditional for simplicity and correctness.
function emitBool(instrs, node) {
  emitExpr(instrs, node);
  instrs.push({ op: "NOT" });
  instrs.push({ op: "NOT" });
}

// Emit a single straight-line (non-control-flow) statement's instructions.
// Shared helper; `assign` and `emit` only. Used by both generators.
export function emitLinearStmt(instrs, node) {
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
  return instrs;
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
