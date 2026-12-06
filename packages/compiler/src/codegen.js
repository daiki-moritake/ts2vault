// Code generator: walks the parsed program and emits an instruction list for
// the assembler. Each `if` gets fresh, unique labels. Large integer literals
// that don't fit the inline PUSHI niche could be interned via PUSHC; for M1 we
// always use PUSHI (i32 immediate) since it is simplest and the VM supports it.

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
    case "index":
      // arr[i]  ->  push (base + i), LOADI. The VM bounds-checks the resulting
      // absolute index against the globals window (out of range -> trap).
      instrs.push({ op: "PUSHI", i: node.base });
      emitExpr(instrs, node.index);
      instrs.push({ op: "ADD" });
      instrs.push({ op: "LOADI" });
      break;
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
      // Branch-free &&/|| on pure operands (see frontend-ts.js note). Both
      // operands are normalized to 0/1 via NOT;NOT, then combined with a pure
      // op so the whole thing is one stack-balanced value — no jumps, which is
      // what the flattening generator relies on.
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
    case "store-index":
      // arr[i] = e  ->  push e, push (base + i), STOREI. STOREI pops index then
      // value, so value must be pushed first.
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
    default:
      throw new Error(`not a linear statement: ${node.kind}`);
  }
}

export function generate(program) {
  const instrs = [];
  let labelSeq = 0;
  const freshLabel = (base) => `${base}_${labelSeq++}`;

  function emitStmt(node) {
    switch (node.kind) {
      case "assign":
      case "store-index":
      case "emit":
        emitLinearStmt(instrs, node);
        break;
      case "block":
        for (const s of node.stmts) emitStmt(s);
        break;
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
        // traps rather than hanging the host.
        const topLabel = freshLabel("wtop");
        const endLabel = freshLabel("wend");
        instrs.push({ label: topLabel });
        emitExpr(instrs, node.cond);
        instrs.push({ op: "JZ", label: endLabel });
        emitStmt(node.body);
        instrs.push({ op: "JMP", label: topLabel });
        instrs.push({ label: endLabel });
        break;
      }
      default:
        throw new Error(`cannot generate stmt kind: ${node.kind}`);
    }
  }

  for (const s of program.stmts) emitStmt(s);
  instrs.push({ op: "HALT" });
  return instrs;
}
