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
//   export function tick(): void {     // exactly one entry function named tick
//     hp = max(hp - atk, 0);           // assignment to a state slot
//     if (hp <= 0) { ... } else { ... }
//   }
// Expressions: + - * / %, unary - and !, comparisons (== === != !== < <= > >=),
//   logical && || (see note), min(a,b), max(a,b), integer literals, state
//   identifiers, parentheses.
// Statements: assignment (incl. compound += -= *= /= %=), draw calls,
//   if/else, while, blocks.
// Not supported (clear error): other types, any/unions, floats, strings,
//   ~, member access, for/do loops, return values, user functions besides tick.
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
 * @returns {{ globals: string[], globalIndex: Map<string,number>, stmts: any[] }}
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
  return { globals: b.globals, globalIndex: b.globalIndex, stmts: b.stmts };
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
    this.stmts = [];
    this.tickSeen = false;
  }

  err(node, msg) {
    return new CompileError(msg, positionInfo(this.sf, node.getStart(this.sf)));
  }

  run() {
    // Pass 1: collect all top-level state declarations (any order).
    for (const st of this.sf.statements) {
      if (ts.isVariableStatement(st)) this.collectState(st);
    }
    // Pass 2: find and walk the single tick() function.
    for (const st of this.sf.statements) {
      if (ts.isVariableStatement(st)) continue; // handled
      if (ts.isFunctionDeclaration(st)) {
        this.collectTick(st);
        continue;
      }
      if (st.kind === ts.SyntaxKind.EndOfFileToken) continue;
      throw this.err(
        st,
        "only `let <name>: i32;` state declarations and one `tick()` function are allowed at the top level"
      );
    }
    if (!this.tickSeen) {
      throw new CompileError("no `tick()` function found");
    }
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
    for (const s of fn.body.statements) {
      this.stmts.push(this.stmt(s));
    }
  }

  // --- statements ---

  stmt(node) {
    if (ts.isExpressionStatement(node)) return this.exprStmt(node);
    if (ts.isIfStatement(node)) return this.ifStmt(node);
    if (ts.isWhileStatement(node)) return this.whileStmt(node);
    if (ts.isBlock(node)) {
      return { kind: "block", stmts: node.statements.map((s) => this.stmt(s)) };
    }
    throw this.err(
      node,
      "only assignments, draw calls, `if`/`else`, `while`, and blocks are allowed in tick()"
    );
  }

  // An expression statement is either an assignment or a draw-intrinsic call.
  exprStmt(node) {
    const e = node.expression;
    if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) &&
        DRAW_FNS[e.expression.text]) {
      return this.drawCall(node, e);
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
    const e = node.expression;
    if (!ts.isBinaryExpression(e)) {
      throw this.err(node, "expected an assignment `name = expr;` or a draw call");
    }
    const compound = COMPOUND_ASSIGN[e.operatorToken.kind];
    if (e.operatorToken.kind !== ts.SyntaxKind.EqualsToken && !compound) {
      throw this.err(node, "expected an assignment `name = expr;` or a draw call");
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
      throw this.err(e.left, "left side of assignment must be a state slot or array element");
    }
    const name = e.left.text;
    if (this.arrays.has(name)) {
      throw this.err(e.left, `cannot assign to whole array '${name}'; assign an element, e.g. ${name}[i] = ...`);
    }
    const g = this.globalIndex.get(name);
    if (g === undefined) {
      throw this.err(e.left, `assignment to undeclared state '${name}'`);
    }
    let expr = this.expr(e.right);
    // Desugar `x op= e` to `x = x op e`.
    if (compound) {
      expr = { kind: "binop", op: compound, left: { kind: "load", g }, right: expr };
    }
    return { kind: "assign", g, expr };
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
      if (this.arrays.has(node.text)) {
        throw this.err(
          node,
          `array '${node.text}' must be indexed, e.g. ${node.text}[i]`
        );
      }
      const g = this.globalIndex.get(node.text);
      if (g === undefined) throw this.err(node, `unknown state '${node.text}'`);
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

  call(node) {
    if (!ts.isIdentifier(node.expression)) {
      throw this.err(node, "only min()/max() calls are supported");
    }
    const fn = node.expression.text;
    if (fn !== "min" && fn !== "max") {
      throw this.err(node, `unknown function '${fn}' (only min/max)`);
    }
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
};

// Compound assignment token -> the binop applied in `x = x op e`.
const COMPOUND_ASSIGN = {
  [ts.SyntaxKind.PlusEqualsToken]: "ADD",
  [ts.SyntaxKind.MinusEqualsToken]: "SUB",
  [ts.SyntaxKind.AsteriskEqualsToken]: "MUL",
  [ts.SyntaxKind.SlashEqualsToken]: "DIV",
  [ts.SyntaxKind.PercentEqualsToken]: "MOD",
};
