// Code generator: walks the parsed program and emits an instruction list for
// the assembler. Each `if` gets fresh, unique labels. Large integer literals
// that don't fit the inline PUSHI niche could be interned via PUSHC; for M1 we
// always use PUSHI (i32 immediate) since it is simplest and the VM supports it.

export function generate(program) {
  const instrs = [];
  let labelSeq = 0;
  const freshLabel = (base) => `${base}_${labelSeq++}`;

  function emitExpr(node) {
    switch (node.kind) {
      case "num":
        instrs.push({ op: "PUSHI", i: node.v | 0 });
        break;
      case "load":
        instrs.push({ op: "LOADG", g: node.g });
        break;
      case "neg":
        emitExpr(node.expr);
        instrs.push({ op: "NEG" });
        break;
      case "binop":
        emitExpr(node.left);
        emitExpr(node.right);
        instrs.push({ op: node.op }); // ADD/SUB/.../MIN/MAX/EQ/...
        break;
      default:
        throw new Error(`cannot generate expr kind: ${node.kind}`);
    }
  }

  function emitStmt(node) {
    switch (node.kind) {
      case "assign":
        emitExpr(node.expr);
        instrs.push({ op: "STOREG", g: node.g });
        break;
      case "emit": {
        // push [tag, ...args] then EMIT the total count; the VM copies them
        // verbatim into the draw buffer in push order.
        instrs.push({ op: "PUSHI", i: node.tag | 0 });
        for (const a of node.args) emitExpr(a);
        instrs.push({ op: "EMIT", n: node.args.length + 1 });
        break;
      }
      case "block":
        for (const s of node.stmts) emitStmt(s);
        break;
      case "if": {
        // cond; JZ else; then; JMP end; else: els; end:
        const elseLabel = freshLabel("else");
        const endLabel = freshLabel("end");
        emitExpr(node.cond);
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
