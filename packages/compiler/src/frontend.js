// M1 front-end: a small, strict, Wasm-friendly expression/statement language.
//
// This is intentionally a hand-written parser for a focused subset so the whole
// pipeline (parse -> instrs -> assemble -> encrypt -> VM) works end to end.
// M2 replaces this front-end with the TypeScript Compiler API walking a real
// `.ts2` AST, emitting the same instruction list this produces.
//
// Language (one "tick" of game logic):
//   state hp, atk, turn          // declare i32 state slots (globals), in order
//   hp = max(hp - atk, 0)        // assignment; rhs is an expression
//   if (hp <= 0) { turn = turn } // if with optional block
//
// Expressions: + - * / %, unary -, comparisons (== != < <= > >=),
//   min(a,b) max(a,b), integer literals, state names, parentheses.
// Comparisons yield 0/1. No floats, no strings, no user functions (M1).

export function compileSource(src) {
  const tokens = tokenize(src);
  const parser = new Parser(tokens);
  const program = parser.parseProgram();
  return program; // { globals: string[], stmts: [...] }
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

const KEYWORDS = new Set(["state", "if", "else", "min", "max"]);

function tokenize(src) {
  const toks = [];
  let i = 0;
  const n = src.length;
  let line = 1;

  const two = {
    "==": "EQ", "!=": "NE", "<=": "LE", ">=": "GE",
  };
  const one = {
    "+": "PLUS", "-": "MINUS", "*": "STAR", "/": "SLASH", "%": "PERCENT",
    "(": "LPAREN", ")": "RPAREN", "{": "LBRACE", "}": "RBRACE",
    ",": "COMMA", "=": "ASSIGN", "<": "LT", ">": "GT",
    ";": "SEMI",
  };

  while (i < n) {
    const c = src[i];
    if (c === "\n") { line++; i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    // line comment
    if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    // number
    if (c >= "0" && c <= "9") {
      let j = i;
      while (j < n && src[j] >= "0" && src[j] <= "9") j++;
      toks.push({ t: "NUM", v: parseInt(src.slice(i, j), 10), line });
      i = j;
      continue;
    }
    // identifier / keyword
    if (isIdentStart(c)) {
      let j = i;
      while (j < n && isIdentPart(src[j])) j++;
      const word = src.slice(i, j);
      if (KEYWORDS.has(word)) toks.push({ t: word.toUpperCase(), line });
      else toks.push({ t: "IDENT", v: word, line });
      i = j;
      continue;
    }
    // two-char operators
    const pair = src.slice(i, i + 2);
    if (two[pair]) { toks.push({ t: two[pair], line }); i += 2; continue; }
    // single-char
    if (one[c]) { toks.push({ t: one[c], line }); i++; continue; }

    throw new CompileError(`unexpected character '${c}'`, line);
  }
  toks.push({ t: "EOF", line });
  return toks;
}

function isIdentStart(c) {
  return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_";
}
function isIdentPart(c) {
  return isIdentStart(c) || (c >= "0" && c <= "9");
}

// ---------------------------------------------------------------------------
// Parser (recursive descent)
// ---------------------------------------------------------------------------

class Parser {
  constructor(tokens) {
    this.toks = tokens;
    this.pos = 0;
    this.globals = [];
    this.globalIndex = new Map();
  }

  peek() { return this.toks[this.pos]; }
  next() { return this.toks[this.pos++]; }
  at(t) { return this.peek().t === t; }
  expect(t) {
    const tok = this.peek();
    if (tok.t !== t) {
      throw new CompileError(`expected ${t} but got ${tok.t}`, tok.line);
    }
    return this.next();
  }

  parseProgram() {
    // leading state declarations
    while (this.at("STATE")) {
      this.next();
      do {
        const id = this.expect("IDENT").v;
        if (this.globalIndex.has(id)) {
          throw new CompileError(`duplicate state slot: ${id}`, this.peek().line);
        }
        this.globalIndex.set(id, this.globals.length);
        this.globals.push(id);
      } while (this.at("COMMA") && this.next());
      if (this.at("SEMI")) this.next();
    }

    const stmts = [];
    while (!this.at("EOF")) {
      stmts.push(this.parseStmt());
    }
    return { globals: this.globals, globalIndex: this.globalIndex, stmts };
  }

  parseStmt() {
    if (this.at("IF")) return this.parseIf();
    if (this.at("LBRACE")) return this.parseBlock();
    // assignment: IDENT = expr ;
    const nameTok = this.expect("IDENT");
    if (!this.globalIndex.has(nameTok.v)) {
      throw new CompileError(`assignment to undeclared state '${nameTok.v}'`, nameTok.line);
    }
    this.expect("ASSIGN");
    const expr = this.parseExpr();
    if (this.at("SEMI")) this.next();
    return { kind: "assign", g: this.globalIndex.get(nameTok.v), expr };
  }

  parseBlock() {
    this.expect("LBRACE");
    const stmts = [];
    while (!this.at("RBRACE") && !this.at("EOF")) {
      stmts.push(this.parseStmt());
    }
    this.expect("RBRACE");
    return { kind: "block", stmts };
  }

  parseIf() {
    this.expect("IF");
    this.expect("LPAREN");
    const cond = this.parseExpr();
    this.expect("RPAREN");
    const then = this.parseStmt();
    let els = null;
    if (this.at("ELSE")) {
      this.next();
      els = this.parseStmt();
    }
    return { kind: "if", cond, then, els };
  }

  // Expression precedence: comparison < add < mul < unary < primary
  parseExpr() { return this.parseComparison(); }

  parseComparison() {
    let left = this.parseAdd();
    const ops = { EQ: "EQ", NE: "NE", LT: "LT", LE: "LE", GT: "GT", GE: "GE" };
    while (ops[this.peek().t]) {
      const op = ops[this.next().t];
      const right = this.parseAdd();
      left = { kind: "binop", op, left, right };
    }
    return left;
  }

  parseAdd() {
    let left = this.parseMul();
    const ops = { PLUS: "ADD", MINUS: "SUB" };
    while (ops[this.peek().t]) {
      const op = ops[this.next().t];
      const right = this.parseMul();
      left = { kind: "binop", op, left, right };
    }
    return left;
  }

  parseMul() {
    let left = this.parseUnary();
    const ops = { STAR: "MUL", SLASH: "DIV", PERCENT: "MOD" };
    while (ops[this.peek().t]) {
      const op = ops[this.next().t];
      const right = this.parseUnary();
      left = { kind: "binop", op, left, right };
    }
    return left;
  }

  parseUnary() {
    if (this.at("MINUS")) {
      this.next();
      return { kind: "neg", expr: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  parsePrimary() {
    const tok = this.peek();
    if (tok.t === "NUM") {
      this.next();
      return { kind: "num", v: tok.v | 0 };
    }
    if (tok.t === "MIN" || tok.t === "MAX") {
      this.next();
      this.expect("LPAREN");
      const a = this.parseExpr();
      this.expect("COMMA");
      const b = this.parseExpr();
      this.expect("RPAREN");
      return { kind: "binop", op: tok.t, left: a, right: b };
    }
    if (tok.t === "IDENT") {
      this.next();
      if (!this.globalIndex.has(tok.v)) {
        throw new CompileError(`unknown state '${tok.v}'`, tok.line);
      }
      return { kind: "load", g: this.globalIndex.get(tok.v) };
    }
    if (tok.t === "LPAREN") {
      this.next();
      const e = this.parseExpr();
      this.expect("RPAREN");
      return e;
    }
    throw new CompileError(`unexpected token ${tok.t}`, tok.line);
  }
}

export class CompileError extends Error {
  constructor(msg, line) {
    super(line ? `ts2vault: ${msg} (line ${line})` : `ts2vault: ${msg}`);
    this.name = "CompileError";
    this.line = line;
  }
}
