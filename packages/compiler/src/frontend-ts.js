// TypeScript-subset front-end (M2).
//
// Replaces the hand-written parser: developers write a strict, Wasm-friendly
// subset of real TypeScript in a `.ts2` file, and this walks the TypeScript
// Compiler API's AST to produce the same IR the code generator consumes
// (`{ globals, globalIndex, stmts }`). Anything outside the subset is a
// CompileError — the point is that only statically-typed, i32-shaped logic
// compiles, so the output can run on the integer stack VM.
//
// Subset:
//   let hp: i32;                       // module-level state slots (declaration
//   let atk: i32;                      //   order = global index order)
//   function dmg(a: i32, d: i32): i32 {// user-defined function (M6): typed i32
//     let x: i32 = a - d;              //   params + i32 locals; returns i32
//     return max(x, 1);
//   }
//   export function tick(): void {     // exactly one entry function named tick
//     let got: i32 = dmg(atk, 3);      // local variable + user call
//     hp = max(hp - got, 0);           // assignment to a state slot
//     for (let i: i32 = 0; i < 3; i = i + 1) { ... }   // for loop (-> while)
//     if (hp <= 0) { ... } else { ... }
//   }
// Expressions: + - * / %, unary - and !, comparisons (== === != !== < <= > >=),
//   logical && || (see note), min(a,b), max(a,b), user function calls, integer
//   literals, state/local identifiers, parentheses.
// Statements: assignment (incl. compound += -= *= /= %=), local `let` decls,
//   draw calls, if/else, while, for, return, blocks.
// Not supported (clear error): other types, any/unions, floats, strings,
//   ~, member access, do loops, recursion-via-mutual-forward-ref before decl.
//
// Functions (M6): compile to a real VM call frame (CALL/RET). Params and locals
// live frame-relative on the operand stack (LOADL/STOREL); a call pushes a
// return frame. `tick()` is the entry (no params, returns void); other
// functions take i32 params and must return i32. Each function is flattened
// independently, so the per-build control-flow obfuscation applies to all of
// them. Locals shadow same-named globals inside a function.
//
// Note on && / ||: expressions in this subset are pure (no assignment or
// side-effecting call is an expression — assignments are statements, and the
// only calls are the pure min/max). So evaluating both operands is
// *observationally identical* to short-circuiting, and we lower && / || to
// branch-free integer logic. That keeps every expression side-effect-free and
// stack-balanced, which is exactly what the control-flow-flattening generator
// relies on (no jumps inside an expression).

import ts from "typescript";
import { DRAW } from "./opcodes.js";

// Draw intrinsics usable as statements: name -> { tag, argc }.
const DRAW_FNS = {
  clear: { tag: DRAW.CLEAR, argc: 1 }, // clear(color)
  rect: { tag: DRAW.RECT, argc: 5 }, //   rect(x, y, w, h, color)
  number: { tag: DRAW.NUMBER, argc: 4 }, // number(x, y, value, color)
};

/**
 * A compile failure that points at the offending source. Beyond the message it
 * carries `line`/`column` (1-based) and a `frame`: the source line with a caret
 * under the column, so a developer sees *where* the subset was violated, not
 * just that it was. `message` includes the frame when a position is known.
 */
export class CompileError extends Error {
  constructor(msg, pos) {
    const loc = pos
      ? ` (line ${pos.line}${pos.column != null ? `:${pos.column}` : ""})`
      : "";
    const frame = pos && pos.frame ? `\n\n${pos.frame}` : "";
    super(`ts2vault: ${msg}${loc}${frame}`);
    this.name = "CompileError";
    this.reason = msg; // the message without location/frame decoration
    this.line = pos ? pos.line : undefined;
    this.column = pos ? pos.column : undefined;
    this.frame = pos ? pos.frame : undefined;
  }
}

/**
 * Parse ts2vault TypeScript-subset source into the IR.
 * @param {string} src
 * @returns {{ globals: string[], globalIndex: Map<string,number>,
 *   stmts: any[], tickLocals: number,
 *   functions: Array<{ name: string, nparams: number, nlocals: number,
 *     stmts: any[] }> }}
 *   `stmts` is the tick() body; `tickLocals` the number of local slots it uses
 *   (0 for code that declares none). `functions` are the other user functions.
 */
export function compileSource(src) {
  const sf = ts.createSourceFile(
    "game.ts2",
    src,
    ts.ScriptTarget.Latest,
    /*setParentNodes*/ true,
    ts.ScriptKind.TS
  );

  // Surface hard syntax errors (unbalanced braces, etc.) rather than silently
  // walking a broken tree. parseDiagnostics is not in the public .d.ts but is
  // stable in practice; guard defensively.
  const diags = sf.parseDiagnostics;
  if (diags && diags.length) {
    const d = diags[0];
    const pos = d.start != null ? positionInfo(sf, d.start) : undefined;
    throw new CompileError(
      ts.flattenDiagnosticMessageText(d.messageText, "\n"),
      pos
    );
  }

  const b = new Builder(sf);
  b.run();
  return {
    globals: b.globals,
    globalIndex: b.globalIndex,
    stmts: b.stmts,
    tickLocals: b.tickLocals,
    functions: b.functions,
  };
}

// Build a { line, column, frame } for a source offset. `frame` is the offending
// source line plus a caret line pointing at the column, e.g.:
//
//     3 | hp = max(hp - atk, 0.5);
//       |                     ^
//
function positionInfo(sf, pos) {
  const { line, character } = sf.getLineAndCharacterOfPosition(pos);
  const text = sf.getFullText();
  const lineStart = sf.getPositionOfLineAndCharacter(line, 0);
  let lineEnd = text.indexOf("\n", lineStart);
  if (lineEnd === -1) lineEnd = text.length;
  const srcLine = text.slice(lineStart, lineEnd).replace(/\t/g, " ");
  const lineNo = line + 1;
  const col = character + 1;
  const gutter = `${lineNo} | `;
  const pad = " ".repeat(gutter.length + character);
  const frame = `${gutter}${srcLine}\n${pad}^`;
  return { line: lineNo, column: col, frame };
}

class Builder {
  constructor(sf) {
    this.sf = sf;
    this.globals = [];
    this.globalIndex = new Map();
    // Fixed-size arrays: name -> { base, len }. An array occupies `len`
    // consecutive slots in the globals window starting at `base`; element
    // access compiles to base+index indexed load/store (LOADI/STOREI).
    this.arrays = new Map();
    // Module-level compile-time constants: name -> i32 value. A reference to a
    // const inlines its value (no runtime slot), so consts are free. Declared
    // with `const`, initialized by a constant expression over literals and
    // earlier consts.
    this.consts = new Map();
    this.stmts = []; // tick() body
    this.tickLocals = 0; // local slot count used by tick()
    this.tickSeen = false;
    // User functions (besides tick): name -> signature. Collected first so
    // bodies may call functions declared later (forward references).
    this.sigs = new Map(); // name -> { nparams, node }
    this.functions = []; // [{ name, nparams, nlocals, stmts }]
    // Active local scope while parsing a function/tick body. null at top level.
    // `names` maps a local/param name to its frame slot; `count` is the next
    // free slot (params occupy 0..nparams-1, locals grow after).
    this.scope = null;
  }

  err(node, msg) {
    return new CompileError(msg, positionInfo(this.sf, node.getStart(this.sf)));
  }

  run() {
    // Pass 0: collect top-level `const` declarations, in source order, so a
    // const initializer may reference earlier consts. Consts are compile-time
    // values (inlined at use), not runtime slots.
    for (const st of this.sf.statements) {
      if (ts.isVariableStatement(st) && this.isConst(st)) this.collectConst(st);
    }
    // Pass 1: collect all top-level `let` state declarations (any order).
    for (const st of this.sf.statements) {
      if (ts.isVariableStatement(st) && !this.isConst(st)) this.collectState(st);
    }
    // Pass 2: collect function signatures (names + arities), so a body can call
    // a function declared further down. `tick` is the entry, not a callable.
    for (const st of this.sf.statements) {
      if (!ts.isFunctionDeclaration(st)) continue;
      if (!st.name) throw this.err(st, "functions must be named");
      const name = st.name.text;
      if (name === "tick") continue;
      this.collectSig(st);
    }
    // Pass 3: find and walk every function body, then the single tick().
    for (const st of this.sf.statements) {
      if (ts.isVariableStatement(st)) continue; // handled
      if (ts.isFunctionDeclaration(st)) {
        if (st.name && st.name.text === "tick") this.collectTick(st);
        else this.collectFunction(st);
        continue;
      }
      if (st.kind === ts.SyntaxKind.EndOfFileToken) continue;
      throw this.err(
        st,
        "only `let <name>: i32;` state declarations, `function name(...)` definitions, and one `tick()` are allowed at the top level"
      );
    }
    if (!this.tickSeen) {
      throw new CompileError("no `tick()` function found");
    }
  }

  // --- function signatures + bodies ---

  collectSig(fn) {
    const name = fn.name.text;
    if (DRAW_FNS[name] || name === "min" || name === "max") {
      throw this.err(fn, `'${name}' is a built-in and cannot be redefined`);
    }
    if (this.sigs.has(name)) {
      throw this.err(fn, `duplicate function '${name}'`);
    }
    // All params must be typed i32; return type must be i32 (non-void).
    for (const p of fn.parameters) {
      if (!ts.isIdentifier(p.name)) {
        throw this.err(p, "parameters must be plain identifiers");
      }
      if (!p.type || !isI32Type(p.type)) {
        throw this.err(p, `parameter '${p.name.getText(this.sf)}' must be typed i32`);
      }
      if (p.initializer) {
        throw this.err(p, "default parameter values are not supported");
      }
      if (p.dotDotDotToken) {
        throw this.err(p, "rest parameters are not supported");
      }
    }
    // Return type must be either `i32` (a value function) or `void` (a
    // side-effect function, callable only as a statement). An absent type is
    // ambiguous and rejected so the intent is always explicit in the source.
    if (!fn.type) {
      throw this.err(fn, `function '${name}' must declare a return type: ): i32 or ): void`);
    }
    const isVoid = fn.type.kind === ts.SyntaxKind.VoidKeyword;
    if (!isVoid && !isI32Type(fn.type)) {
      throw this.err(fn.type, `function '${name}' must return i32 or void`);
    }
    this.sigs.set(name, { nparams: fn.parameters.length, node: fn, isVoid });
  }

  collectFunction(fn) {
    const name = fn.name.text;
    const sig = this.sigs.get(name);
    if (!fn.body) throw this.err(fn, `function '${name}' needs a body`);

    // Fresh scope: params are slots 0..nparams-1.
    const prev = this.scope;
    this.scope = { names: new Map(), count: 0 };
    for (const p of fn.parameters) {
      this.declareLocal(p, p.name.text);
    }
    const stmts = fn.body.statements.map((s) => this.stmt(s));
    const nlocals = this.scope.count - sig.nparams; // slots beyond the params
    this.scope = prev;

    this.functions.push({ name, nparams: sig.nparams, nlocals, stmts });
  }

  // Declare a local/param in the active scope; returns its frame slot.
  declareLocal(node, name) {
    if (!this.scope) throw this.err(node, "local declared outside a function");
    if (this.scope.names.has(name)) {
      throw this.err(node, `duplicate local '${name}'`);
    }
    const slot = this.scope.count++;
    this.scope.names.set(name, slot);
    return slot;
  }

  isConst(vs) {
    return (vs.declarationList.flags & ts.NodeFlags.Const) !== 0;
  }

  // `const NAME: i32 = <constexpr>;` — a module-level compile-time constant.
  // The initializer is a constant expression (literals, earlier consts, and
  // the arithmetic/bitwise/comparison/logical operators), folded to one i32 now.
  collectConst(vs) {
    for (const decl of vs.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) {
        throw this.err(decl, "const name must be a plain identifier");
      }
      const name = decl.name.text;
      if (decl.type && !isI32Type(decl.type)) {
        throw this.err(decl, `const '${name}' must be typed i32 (or untyped)`);
      }
      if (this.consts.has(name)) {
        throw this.err(decl, `duplicate const '${name}'`);
      }
      if (this.globalIndex.has(name) || this.arrays.has(name)) {
        throw this.err(decl, `'${name}' is already a state slot`);
      }
      if (!decl.initializer) {
        throw this.err(decl, `const '${name}' needs a constant initializer, e.g. const ${name}: i32 = 0;`);
      }
      const v = this.evalConst(decl.initializer);
      this.consts.set(name, v | 0);
    }
  }

  // Fold a constant expression to a 32-bit integer at compile time. Supports
  // the same operators as the runtime, over integer literals, earlier consts,
  // parentheses, unary -/!, and the built-in min/max. Anything referencing a
  // runtime value (state, local, array, user call) is rejected.
  evalConst(node) {
    if (ts.isParenthesizedExpression(node)) return this.evalConst(node.expression);
    if (ts.isNumericLiteral(node) || node.kind === ts.SyntaxKind.NumericLiteral) {
      return this.intLiteral(node);
    }
    if (ts.isPrefixUnaryExpression(node)) {
      const v = this.evalConst(node.operand);
      if (node.operator === ts.SyntaxKind.MinusToken) return (-v) | 0;
      if (node.operator === ts.SyntaxKind.ExclamationToken) return v === 0 ? 1 : 0;
      throw this.err(node, "unsupported unary operator in a constant expression");
    }
    if (ts.isIdentifier(node)) {
      if (this.consts.has(node.text)) return this.consts.get(node.text);
      throw this.err(node, `'${node.text}' is not a constant (only literals and earlier consts are allowed here)`);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const fn = node.expression.text;
      if ((fn === "min" || fn === "max") && node.arguments.length === 2) {
        const a = this.evalConst(node.arguments[0]);
        const b = this.evalConst(node.arguments[1]);
        return fn === "min" ? Math.min(a, b) | 0 : Math.max(a, b) | 0;
      }
      throw this.err(node, "only min()/max() may be called in a constant expression");
    }
    if (ts.isBinaryExpression(node)) {
      const a = this.evalConst(node.left);
      const b = this.evalConst(node.right);
      return foldBinary(node.operatorToken.kind, a, b, (m) => this.err(node, m));
    }
    throw this.err(node, "constant initializer must be a constant expression (literals, consts, +-*/% & | ^ << >> >>>, comparisons, min/max)");
  }

  collectState(vs) {
    const flags = vs.declarationList.flags;
    if (!(flags & ts.NodeFlags.Let)) {
      throw this.err(vs, "state must be declared with `let` (not const/var)");
    }
    for (const decl of vs.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) {
        throw this.err(decl, "state name must be a plain identifier");
      }
      const name = decl.name.text;
      if (decl.initializer) {
        throw this.err(
          decl,
          `state '${name}' may not have an initializer; initial values are provided by the host at runtime`
        );
      }
      if (this.globalIndex.has(name) || this.arrays.has(name)) {
        throw this.err(decl, `duplicate state slot: ${name}`);
      }

      // Fixed-size array: `let board: i32[N];`
      const arr = decl.type && arrayI32(decl.type);
      if (arr) {
        const len = this.arraySize(decl, arr);
        const base = this.globals.length;
        this.arrays.set(name, { base, len });
        // Reserve `len` consecutive slots. Synthetic element names keep the
        // globals window dense and give the host a stable name per element.
        for (let i = 0; i < len; i++) {
          const el = `${name}[${i}]`;
          this.globalIndex.set(el, this.globals.length);
          this.globals.push(el);
        }
        continue;
      }

      // Unsized array `i32[]` is not allowed — the layout is static.
      if (decl.type && ts.isArrayTypeNode(decl.type)) {
        throw this.err(
          decl,
          `array '${name}' must have a fixed size, e.g. i32[9] (not i32[])`
        );
      }

      // Scalar: `let hp: i32;`
      if (!decl.type || !isI32Type(decl.type)) {
        throw this.err(
          decl,
          `state '${name}' must be typed as i32 or i32[N]`
        );
      }
      this.globalIndex.set(name, this.globals.length);
      this.globals.push(name);
    }
  }

  // Validate and read the literal size N from `i32[N]`. The size must be a
  // positive integer literal (no expressions — the layout is static).
  arraySize(decl, arrType) {
    // arrType is the ArrayTypeNode; a size isn't part of a TS array type, so we
    // read it from the declaration's type text pattern `i32[N]` via the AST:
    // TypeScript parses `i32[N]` as an IndexedAccessType, not ArrayType. See
    // arrayI32 for how we detect and extract N.
    const n = arrType.size;
    if (!Number.isInteger(n) || n <= 0) {
      throw this.err(decl, "array size must be a positive integer literal, e.g. i32[9]");
    }
    if (n > 4096) {
      throw this.err(decl, `array too large (${n}); max 4096 elements`);
    }
    return n;
  }

  collectTick(fn) {
    if (!fn.name || fn.name.text !== "tick") {
      throw this.err(fn, "the only function allowed is `tick()`");
    }
    if (this.tickSeen) {
      throw this.err(fn, "more than one `tick()` function");
    }
    this.tickSeen = true;
    if (fn.parameters.length !== 0) {
      throw this.err(fn, "`tick()` takes no parameters");
    }
    if (fn.type && fn.type.kind !== ts.SyntaxKind.VoidKeyword) {
      throw this.err(fn, "`tick()` must return void");
    }
    if (!fn.body) throw this.err(fn, "`tick()` needs a body");
    // tick() has no params but may declare locals (frame slots 0..).
    const prev = this.scope;
    this.scope = { names: new Map(), count: 0 };
    for (const s of fn.body.statements) {
      this.stmts.push(this.stmt(s));
    }
    this.tickLocals = this.scope.count;
    this.scope = prev;
  }

  // --- statements ---

  stmt(node) {
    if (ts.isExpressionStatement(node)) return this.exprStmt(node);
    if (ts.isIfStatement(node)) return this.ifStmt(node);
    if (ts.isWhileStatement(node)) return this.whileStmt(node);
    if (ts.isForStatement(node)) return this.forStmt(node);
    if (ts.isReturnStatement(node)) return this.returnStmt(node);
    if (ts.isVariableStatement(node)) return this.localDecl(node);
    if (ts.isBlock(node)) {
      return { kind: "block", stmts: node.statements.map((s) => this.stmt(s)) };
    }
    throw this.err(
      node,
      "only assignments, local `let` decls, draw calls, `if`/`else`, `while`, `for`, `return`, and blocks are allowed in a function body"
    );
  }

  // `let x: i32 = expr;` — a function-local variable. Must be inside a function
  // (the top-level `let` form is state, handled by collectState). An initializer
  // is required (locals start defined); it lowers to a store into the new slot.
  localDecl(node) {
    if (!this.scope) {
      throw this.err(node, "`let` at the top level declares state; only i32 state and functions are allowed there");
    }
    const flags = node.declarationList.flags;
    if (!(flags & ts.NodeFlags.Let)) {
      throw this.err(node, "locals must be declared with `let`");
    }
    const stores = [];
    for (const decl of node.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) {
        throw this.err(decl, "local name must be a plain identifier");
      }
      if (decl.type && !isI32Type(decl.type)) {
        throw this.err(decl, "locals must be typed i32 (or untyped)");
      }
      if (!decl.initializer) {
        throw this.err(decl, `local '${decl.name.text}' needs an initializer, e.g. let ${decl.name.text}: i32 = 0;`);
      }
      // Evaluate the initializer BEFORE the name is in scope, so `let x = x` is
      // a reference to an outer/global x, not to itself.
      const expr = this.expr(decl.initializer);
      const slot = this.declareLocal(decl, decl.name.text);
      stores.push({ kind: "local-store", slot, expr });
    }
    return stores.length === 1 ? stores[0] : { kind: "block", stmts: stores };
  }

  returnStmt(node) {
    if (!this.scope) throw this.err(node, "`return` outside a function");
    // void return (`return;`) -> return 0 by convention (RET always carries a
    // value; a void tick body never RETs, it HALTs). Value return -> that value.
    const expr = node.expression ? this.expr(node.expression) : { kind: "num", v: 0 };
    return { kind: "return", expr };
  }

  // `for (let i: i32 = 0; i < N; i = i + 1) body` desugars to:
  //   { let i = 0; while (i < N) { body; i = i + 1; } }
  // A block wraps it so the loop variable's slot is scoped to the loop. The
  // init must be a `let` decl or assignment; condition and update are optional
  // in TS but we require the common three-part form for clarity.
  forStmt(node) {
    if (!this.scope) throw this.err(node, "`for` outside a function");
    const pre = [];
    if (node.initializer) {
      if (ts.isVariableDeclarationList(node.initializer)) {
        // Wrap the declaration list in a synthetic VariableStatement-like parse.
        for (const decl of node.initializer.declarations) {
          if (!ts.isIdentifier(decl.name)) {
            throw this.err(decl, "for-init variable must be a plain identifier");
          }
          if (!decl.initializer) {
            throw this.err(decl, "for-init variable needs an initializer");
          }
          const expr = this.expr(decl.initializer);
          const slot = this.declareLocal(decl, decl.name.text);
          pre.push({ kind: "local-store", slot, expr });
        }
      } else {
        // An expression initializer, e.g. `i = 0` — treat as an assignment.
        pre.push(this.assignFromExpr(node.initializer, node));
      }
    }
    const cond = node.condition
      ? this.expr(node.condition)
      : { kind: "num", v: 1 }; // `for(;;)` -> while(1), bounded by STEP_LIMIT
    const bodyStmts = [this.stmt(node.statement)];
    if (node.incrementor) {
      bodyStmts.push(this.assignFromExpr(node.incrementor, node));
    }
    const whileNode = { kind: "while", cond, body: { kind: "block", stmts: bodyStmts } };
    return { kind: "block", stmts: [...pre, whileNode] };
  }

  // An expression statement is a draw-intrinsic call, a user-function call used
  // for its side effects (the result, if any, is dropped), or an assignment.
  exprStmt(node) {
    const e = node.expression;
    if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
      const fn = e.expression.text;
      if (DRAW_FNS[fn]) {
        return this.drawCall(node, e);
      }
      // A user-defined function called as a statement. min/max are pure binops
      // with no side effect, so calling them as a statement is a no-op mistake;
      // only real user functions (in `sigs`) are allowed here.
      if (this.sigs.has(fn)) {
        // Reuse call() for arity/name checks; wrap as a discard statement so
        // codegen can CALL then DROP the (possibly void) return value.
        return { kind: "call-stmt", call: this.call(e, { asStatement: true }) };
      }
    }
    return this.assign(node);
  }

  drawCall(stmtNode, call) {
    const name = call.expression.text;
    const { tag, argc } = DRAW_FNS[name];
    if (call.arguments.length !== argc) {
      throw this.err(stmtNode, `${name}() takes exactly ${argc} arguments`);
    }
    return { kind: "emit", tag, args: call.arguments.map((a) => this.expr(a)) };
  }

  assign(node) {
    return this.assignFromExpr(node.expression, node);
  }

  // Lower an assignment expression `lhs = rhs` (or compound `lhs op= rhs`) to an
  // IR statement. `errNode` is used for diagnostics when `e` isn't an assignment.
  // The target may be a local (frame slot), a global state slot, or an array
  // element; locals shadow same-named globals.
  assignFromExpr(e, errNode) {
    if (!ts.isBinaryExpression(e)) {
      throw this.err(errNode, "expected an assignment `name = expr;` or a draw call");
    }
    const compound = COMPOUND_ASSIGN[e.operatorToken.kind];
    if (e.operatorToken.kind !== ts.SyntaxKind.EqualsToken && !compound) {
      throw this.err(errNode, "expected an assignment `name = expr;` or a draw call");
    }

    // Array element target: `board[i] = e` (and compound forms).
    if (ts.isElementAccessExpression(e.left)) {
      const { base, len, index } = this.indexAccess(e.left);
      let expr = this.expr(e.right);
      if (compound) {
        // Desugar `a[i] op= e` to `a[i] = a[i] op e`. The index is pure in this
        // subset (no side-effecting expressions), so evaluating it twice is safe.
        expr = {
          kind: "binop",
          op: compound,
          left: { kind: "index", base, len, index },
          right: expr,
        };
      }
      return { kind: "store-index", base, len, index, expr };
    }

    if (!ts.isIdentifier(e.left)) {
      throw this.err(e.left, "left side of assignment must be a variable or array element");
    }
    const name = e.left.text;

    // Local (frame slot) takes precedence over a same-named global.
    const slot = this.localSlot(name);
    if (slot !== undefined) {
      let expr = this.expr(e.right);
      if (compound) {
        expr = { kind: "binop", op: compound, left: { kind: "local-load", slot }, right: expr };
      }
      return { kind: "local-store", slot, expr };
    }

    if (this.consts.has(name)) {
      throw this.err(e.left, `cannot assign to const '${name}'`);
    }
    if (this.arrays.has(name)) {
      throw this.err(e.left, `cannot assign to whole array '${name}'; assign an element, e.g. ${name}[i] = ...`);
    }
    const g = this.globalIndex.get(name);
    if (g === undefined) {
      throw this.err(e.left, `assignment to undeclared variable '${name}'`);
    }
    let expr = this.expr(e.right);
    // Desugar `x op= e` to `x = x op e`.
    if (compound) {
      expr = { kind: "binop", op: compound, left: { kind: "load", g }, right: expr };
    }
    return { kind: "assign", g, expr };
  }

  // Look up a local/param slot in the active scope, or undefined if none.
  localSlot(name) {
    return this.scope ? this.scope.names.get(name) : undefined;
  }

  // Resolve `arr[expr]` to { base, len, index }. The index expression is lowered
  // now; codegen emits base+index then LOADI/STOREI. Only arrays may be indexed.
  indexAccess(node) {
    if (!ts.isIdentifier(node.expression)) {
      throw this.err(node, "only an array name may be indexed, e.g. board[i]");
    }
    const name = node.expression.text;
    const arr = this.arrays.get(name);
    if (!arr) {
      if (this.globalIndex.has(name)) {
        throw this.err(node, `'${name}' is a scalar state slot, not an array`);
      }
      throw this.err(node, `unknown array '${name}'`);
    }
    if (!node.argumentExpression) {
      throw this.err(node, `missing index for '${name}'`);
    }
    const index = this.expr(node.argumentExpression);
    return { base: arr.base, len: arr.len, index };
  }

  ifStmt(node) {
    const cond = this.expr(node.expression);
    const then = this.stmt(node.thenStatement);
    const els = node.elseStatement ? this.stmt(node.elseStatement) : null;
    return { kind: "if", cond, then, els };
  }

  whileStmt(node) {
    const cond = this.expr(node.expression);
    const body = this.stmt(node.statement);
    return { kind: "while", cond, body };
  }

  // --- expressions ---

  expr(node) {
    if (ts.isParenthesizedExpression(node)) return this.expr(node.expression);

    if (ts.isNumericLiteral(node)) {
      return { kind: "num", v: this.intLiteral(node) };
    }

    if (ts.isIdentifier(node)) {
      // Local/param shadows a same-named const or global.
      const slot = this.localSlot(node.text);
      if (slot !== undefined) return { kind: "local-load", slot };
      // A module-level const inlines to its folded value (no runtime slot).
      if (this.consts.has(node.text)) {
        return { kind: "num", v: this.consts.get(node.text) };
      }
      if (this.arrays.has(node.text)) {
        throw this.err(
          node,
          `array '${node.text}' must be indexed, e.g. ${node.text}[i]`
        );
      }
      const g = this.globalIndex.get(node.text);
      if (g === undefined) throw this.err(node, `unknown variable '${node.text}'`);
      return { kind: "load", g };
    }

    if (ts.isElementAccessExpression(node)) {
      const { base, len, index } = this.indexAccess(node);
      return { kind: "index", base, len, index };
    }

    if (ts.isPrefixUnaryExpression(node)) {
      if (node.operator === ts.SyntaxKind.MinusToken) {
        return { kind: "neg", expr: this.expr(node.operand) };
      }
      if (node.operator === ts.SyntaxKind.PlusToken) {
        return this.expr(node.operand); // unary + is identity
      }
      if (node.operator === ts.SyntaxKind.ExclamationToken) {
        return { kind: "not", expr: this.expr(node.operand) };
      }
      throw this.err(node, "unsupported unary operator (only -, +, ! )");
    }

    if (ts.isCallExpression(node)) return this.call(node);

    if (ts.isBinaryExpression(node)) {
      const k = node.operatorToken.kind;
      // Logical &&/|| : pure operands, so lowered branch-free (see file note).
      if (k === ts.SyntaxKind.AmpersandAmpersandToken) {
        return { kind: "logic", op: "AND", left: this.expr(node.left), right: this.expr(node.right) };
      }
      if (k === ts.SyntaxKind.BarBarToken) {
        return { kind: "logic", op: "OR", left: this.expr(node.left), right: this.expr(node.right) };
      }
      const op = BINOP[k];
      if (!op) {
        throw this.err(
          node,
          `unsupported operator '${node.operatorToken.getText(this.sf)}'`
        );
      }
      return {
        kind: "binop",
        op,
        left: this.expr(node.left),
        right: this.expr(node.right),
      };
    }

    throw this.err(node, "unsupported expression");
  }

  call(node, { asStatement = false } = {}) {
    if (!ts.isIdentifier(node.expression)) {
      throw this.err(node, "only direct function calls are supported (name(args))");
    }
    const fn = node.expression.text;

    // Built-in min/max lower to pure binops (no call frame).
    if (fn === "min" || fn === "max") {
      if (node.arguments.length !== 2) {
        throw this.err(node, `${fn}() takes exactly 2 arguments`);
      }
      return {
        kind: "binop",
        op: fn === "min" ? "MIN" : "MAX",
        left: this.expr(node.arguments[0]),
        right: this.expr(node.arguments[1]),
      };
    }

    // User-defined function call -> a real CALL frame.
    const sig = this.sigs.get(fn);
    if (!sig) {
      if (DRAW_FNS[fn]) {
        throw this.err(node, `'${fn}()' is a draw command and may only be used as a statement, not in an expression`);
      }
      throw this.err(node, `unknown function '${fn}'`);
    }
    if (fn === "tick") {
      throw this.err(node, "`tick()` is the entry point and cannot be called");
    }
    if (node.arguments.length !== sig.nparams) {
      throw this.err(node, `${fn}() takes exactly ${sig.nparams} argument(s)`);
    }
    // A void function has no value, so it may not appear in an expression.
    if (sig.isVoid && !asStatement) {
      throw this.err(node, `'${fn}()' returns void and can only be called as a statement, not used in an expression`);
    }
    return {
      kind: "call",
      name: fn,
      args: node.arguments.map((a) => this.expr(a)),
    };
  }

  intLiteral(node) {
    const text = node.getText(this.sf);
    if (/[.eE]/.test(text) && !/^0[xX]/.test(text)) {
      throw this.err(node, "only integer literals are allowed (no floats)");
    }
    const n = Number(text.replace(/_/g, ""));
    // Accept signed i32 and unsigned u32 (e.g. 0xRRGGBBAA color constants);
    // both are stored as the i32 bit pattern.
    if (!Number.isInteger(n) || n < -2147483648 || n > 4294967295) {
      throw this.err(node, `integer literal out of 32-bit range: ${text}`);
    }
    return n | 0;
  }
}

function isI32Type(typeNode) {
  return (
    ts.isTypeReferenceNode(typeNode) &&
    ts.isIdentifier(typeNode.typeName) &&
    typeNode.typeName.text === "i32"
  );
}

// Detect a fixed-size i32 array type `i32[N]`. TypeScript parses `i32[9]` as an
// IndexedAccessType (objectType `i32`, indexType the literal 9), not an
// ArrayType — the unsized `i32[]` is an ArrayType and is rejected elsewhere.
// Returns { size } on a match, else null. An invalid size yields { size: NaN }
// so the caller can report a precise error.
function arrayI32(typeNode) {
  if (typeNode.kind !== ts.SyntaxKind.IndexedAccessType) return null;
  const obj = typeNode.objectType;
  if (!isI32Type(obj)) return null;
  const idx = typeNode.indexType;
  // indexType must be a numeric literal type.
  if (
    idx.kind === ts.SyntaxKind.LiteralType &&
    idx.literal &&
    ts.isNumericLiteral(idx.literal)
  ) {
    const n = Number(idx.literal.text);
    return { size: Number.isInteger(n) ? n : NaN };
  }
  return { size: NaN };
}

// TypeScript binary operator token -> IR binop op name.
const BINOP = {
  [ts.SyntaxKind.PlusToken]: "ADD",
  [ts.SyntaxKind.MinusToken]: "SUB",
  [ts.SyntaxKind.AsteriskToken]: "MUL",
  [ts.SyntaxKind.SlashToken]: "DIV",
  [ts.SyntaxKind.PercentToken]: "MOD",
  [ts.SyntaxKind.EqualsEqualsToken]: "EQ",
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: "EQ",
  [ts.SyntaxKind.ExclamationEqualsToken]: "NE",
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: "NE",
  [ts.SyntaxKind.LessThanToken]: "LT",
  [ts.SyntaxKind.LessThanEqualsToken]: "LE",
  [ts.SyntaxKind.GreaterThanToken]: "GT",
  [ts.SyntaxKind.GreaterThanEqualsToken]: "GE",
  // Bitwise (distinct from the logical &&/|| which lower to a `logic` node).
  [ts.SyntaxKind.AmpersandToken]: "BAND",
  [ts.SyntaxKind.BarToken]: "BOR",
  [ts.SyntaxKind.CaretToken]: "BXOR",
  [ts.SyntaxKind.LessThanLessThanToken]: "SHL",
  [ts.SyntaxKind.GreaterThanGreaterThanToken]: "SHR",
  [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken]: "USHR",
};

// Compound assignment token -> the binop applied in `x = x op e`.
const COMPOUND_ASSIGN = {
  [ts.SyntaxKind.PlusEqualsToken]: "ADD",
  [ts.SyntaxKind.MinusEqualsToken]: "SUB",
  [ts.SyntaxKind.AsteriskEqualsToken]: "MUL",
  [ts.SyntaxKind.SlashEqualsToken]: "DIV",
  [ts.SyntaxKind.PercentEqualsToken]: "MOD",
  [ts.SyntaxKind.AmpersandEqualsToken]: "BAND",
  [ts.SyntaxKind.BarEqualsToken]: "BOR",
  [ts.SyntaxKind.CaretEqualsToken]: "BXOR",
  [ts.SyntaxKind.LessThanLessThanEqualsToken]: "SHL",
  [ts.SyntaxKind.GreaterThanGreaterThanEqualsToken]: "SHR",
  [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken]: "USHR",
};

// Fold a binary op over two i32 constants, mirroring the VM's runtime
// semantics exactly (wrapping 32-bit, truncating division, masked shifts).
// `opKind` is a TS SyntaxKind; `mkErr(msg)` builds a CompileError for throws.
function foldBinary(opKind, a, b, mkErr) {
  a |= 0; b |= 0;
  switch (opKind) {
    case ts.SyntaxKind.PlusToken: return (a + b) | 0;
    case ts.SyntaxKind.MinusToken: return (a - b) | 0;
    case ts.SyntaxKind.AsteriskToken: return Math.imul(a, b);
    case ts.SyntaxKind.SlashToken:
      if (b === 0) throw mkErr("division by zero in a constant expression");
      return (a / b) | 0;
    case ts.SyntaxKind.PercentToken:
      if (b === 0) throw mkErr("modulo by zero in a constant expression");
      return (a % b) | 0;
    case ts.SyntaxKind.AmpersandToken: return (a & b) | 0;
    case ts.SyntaxKind.BarToken: return (a | b) | 0;
    case ts.SyntaxKind.CaretToken: return (a ^ b) | 0;
    case ts.SyntaxKind.LessThanLessThanToken: return (a << (b & 31)) | 0;
    case ts.SyntaxKind.GreaterThanGreaterThanToken: return (a >> (b & 31)) | 0;
    case ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken: return (a >>> (b & 31)) | 0;
    case ts.SyntaxKind.EqualsEqualsToken:
    case ts.SyntaxKind.EqualsEqualsEqualsToken: return a === b ? 1 : 0;
    case ts.SyntaxKind.ExclamationEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsEqualsToken: return a !== b ? 1 : 0;
    case ts.SyntaxKind.LessThanToken: return a < b ? 1 : 0;
    case ts.SyntaxKind.LessThanEqualsToken: return a <= b ? 1 : 0;
    case ts.SyntaxKind.GreaterThanToken: return a > b ? 1 : 0;
    case ts.SyntaxKind.GreaterThanEqualsToken: return a >= b ? 1 : 0;
    case ts.SyntaxKind.AmpersandAmpersandToken: return a !== 0 && b !== 0 ? 1 : 0;
    case ts.SyntaxKind.BarBarToken: return a !== 0 || b !== 0 ? 1 : 0;
    default:
      throw mkErr("unsupported operator in a constant expression");
  }
}
