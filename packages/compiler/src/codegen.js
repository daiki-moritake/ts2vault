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
    case "neg":
      emitExpr(instrs, node.expr);
      instrs.push({ op: "NEG" });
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

// Emit a single straight-line (non-control-flow) statement's instructions.
// Shared helper; `assign` and `emit` only. Used by both generators.
export function emitLinearStmt(instrs, node) {
  switch (node.kind) {
    case "assign":
      emitExpr(instrs, node.expr);
      instrs.push({ op: "STOREG", g: node.g });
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
      default:
        throw new Error(`cannot generate stmt kind: ${node.kind}`);
    }
  }

  for (const s of program.stmts) emitStmt(s);
  instrs.push({ op: "HALT" });
  return instrs;
}
