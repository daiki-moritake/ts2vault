// Breaks a generated program in one place, for the other half of the contract:
// what is outside the subset must be refused, and the error must point at it.
//
// The generator only makes programs the compiler accepts, so on its own the
// fuzzer cannot see an invalid program that compiles as if the bad part were not
// there. Each fragment below is wrong wherever it lands: it uses only names the
// generator never shadows (KH, LUT, Dir, arr, grid, flags, f, noop, either) and one it
// never declares (zz).

import ts from "typescript";
import { tsParseRejects } from "./generate.js";

// In place of a value. `@` stands for the expression that was there.
const EXPRESSIONS = [
  // values outside i32
  "1.5",
  '"ab"',
  "null",
  "undefined",
  "[1]",
  "({})",
  "1n",
  "`x`",
  "/x/",
  "(() => 1)",
  "new Foo(1)",
  "this",
  // names, and names of the wrong kind
  "zz",
  "zz(1)",
  "arr",
  "LUT",
  "Dir",
  "f",
  "KH(1)",
  "KH[0]",
  "f[0]",
  "Dir.Nope",
  "KH.x",
  "KH.length",
  "grid[3].length",
  "grid[f(1)].length",
  "grid[0][0].length",
  "Math",
  "Math.PI",
  "Math.sin(1)",
  "Math.sqrt(KH)",
  "noop(1)",
  "clear(1)",
  // arguments and subscripts
  "f(1, 2)",
  "f()",
  "either(1, 2)",
  "max(1)",
  "abs(1, 2)",
  "isqrt()",
  "mulfp(1, 2)",
  "tofp(1, 40)",
  "f(...arr)",
  "Math.max()",
  "Math.max(...arr)",
  "Math.floor(1, 2)",
  "arr[6]",
  "arr[-1]",
  "LUT[6]",
  "arr[0][0]",
  "grid[0]",
  "hash(KH)",
  "hash(grid, 2)",
  "hash(arr, 7)",
  "hash(arr, arr[0])",
  // operators
  "(KH ** arr[0])",
  "(arr[0] ** -1)",
  "(2 ** -1)",
  "Math.pow(2, arr[0])",
  "Math.floor(@)",
  "Math.floor((@) / 2 * 3)",
  "Math.floor((@) / 2 / 3)",
  "Math.max(KH, 0xffffffff)",
  "Math.round(Math.max(KH / 2, 1))",
  "((@) ?? 1)",
  "((@), 1)",
  "(KH = 1)",
  "(arr[0]++)",
  "((@) >>> 0)",
  "typeof (@)",
  "void 0",
  // syntax that would mean nothing if it were ignored
  "f?.(1)",
  "arr?.[1]",
  "LUT?.[1]",
  "Dir?.Up",
  "f<i32>(1)",
  "((@) as any)",
  "((@) as i32<any>)",
  "((@) as const)",
  "(KH as boolean)",
  "((@) satisfies number)",
];

// Before a statement.
const STATEMENTS = [
  "zz = 1;",
  "zz(1);",
  "KH = 3;",
  "KH++;",
  "arr = 1;",
  "arr[6] = 1;",
  "arr[0][0] = 1;",
  "grid[0] = 1;",
  "LUT[0] = 2;",
  "Dir.Up = 1;",
  "f = 1;",
  "arr?.[0] = 1;",
  "noop();",
  "noop?.(1);",
  "f<i32>(1);",
  "rect(1, 2);",
  "arr[0] ??= 1;",
  "flags[0] = 1;",
  "flags[0] ||= arr[0];",
  "flags[0] &= true;",
  "flags[0]++;",
  "arr[0] **= arr[0];",
  "arr.length = 2;",
  "arr[0] >>>= 32;",
  "KH + 1;",
  "var zz: i32 = 1;",
  "let zz: i32;",
  "let zz: number = 1;",
  "let zz: boolean = 1;",
  "let zz = KH > 1; zz = 2;",
  "let zz: i32<number> = 1;",
  "let [zz] = arr;",
  "const zz: i32 = 1; zz = 2;",
  "{ let zz: i32 = 1; let zz: i32 = 2; }",
  "{ arr[0] = zz; let zz: i32 = 1; }",
  "{ let zz: i32 = 1; } zz = 2;",
  "if (KH) let zz: i32 = 1;",
  "{ let f: i32 = 1; f(1); }",
  "{ let arr: i32 = 1; arr[0] = 1; }",
  "for (const zz in arr) { f(1); }",
  "for (const zz of KH) { f(1); }",
  "for (const zz: boolean of arr) { f(1); }",
  "for (var zz: i32 = 0; zz < 1; zz++) { f(1); }",
  "for (let zz: number = 0; zz < 1; zz++) { f(1); }",
  "break Nowhere;",
  "continue Nowhere;",
  "zz: f(1);",
  "switch (KH) { case arr[0]: break; }",
  "switch (KH) { case 1: f(1); case 2: break; }",
  "switch (KH) { default: break; default: break; }",
  "switch (KH) { case 1: f(1); break; zz = 1; }",
  "try { f(1); } catch { f(2); }",
  "throw 1;",
  "debugger;",
  "class Foo { }",
  "function zz(): void { }",
  "type Zz = i32;",
];

// An expression whose value is used and which has no meaning beyond its value:
// a literal or a name, and not a name that is being declared, called, indexed,
// assigned or iterated, a constant the grammar asks for, or a type.
function isValue(node) {
  const p = node.parent;
  if (!ts.isNumericLiteral(node) && !ts.isIdentifier(node)) return false;
  if (ts.isBinaryExpression(p)) {
    const op = p.operatorToken.kind;
    if (op === ts.SyntaxKind.AsteriskAsteriskToken) return p.left === node;
    const assigns =
      op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment && p.left === node;
    return !assigns;
  }
  if (ts.isCallExpression(p)) {
    const name = p.expression.text;
    return p.expression !== node && !["hash", "tofp", "fromfp"].includes(name);
  }
  if (ts.isVariableDeclaration(p)) return p.initializer === node;
  if (ts.isConditionalExpression(p) || ts.isReturnStatement(p)) return true;
  return ts.isElementAccessExpression(p) && p.argumentExpression === node;
}

/**
 * Put one invalid fragment into a program made by generate().
 *
 * @param {string} src   the valid program
 * @param {number} n     which corruption: equal numbers give equal results
 * @returns {{ src: string, what: string, from: number, to: number }}  the
 *   program, the fragment, and the offsets in `src` it occupies
 */
export function corrupt(src, n) {
  const sf = ts.createSourceFile("m.ts2", src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const values = [];
  const statements = [];
  const visit = (node) => {
    if (isValue(node)) values.push(node);
    if (ts.isBlock(node) || ts.isCaseOrDefaultClause(node)) statements.push(...node.statements);
    ts.forEachChild(node, visit);
  };
  for (const st of sf.statements) if (ts.isFunctionDeclaration(st)) visit(st.body);

  const kinds = EXPRESSIONS.length + STATEMENTS.length;
  const kind = n % kinds;
  // A different place each time round the list (Knuth's multiplicative hash).
  const place = Math.imul(n + 1, 0x9e3779b1) >>> 0;
  const isExpression = kind < EXPRESSIONS.length;
  const places = isExpression ? values : statements;
  // TypeScript reads the `<` of `a < (b > (c))` as the start of type arguments and
  // reports a syntax error there. A fragment that begins with a parenthesis or a
  // backtick can turn `a < (b > c)` into that, and the error is then not about the
  // fragment: take the next place instead.
  for (let i = 0; i < places.length; i++) {
    const node = places[(place + i) % places.length];
    const from = node.getStart();
    const end = isExpression ? node.end : from;
    const what = isExpression
      ? EXPRESSIONS[kind].replace("@", node.getText())
      : `${STATEMENTS[kind - EXPRESSIONS.length]} `;
    const broken = src.slice(0, from) + what + src.slice(end);
    if (!tsParseRejects(broken)) return { src: broken, what, from, to: from + what.length };
  }
  throw new Error(`corrupt: no place in this program for fragment ${kind}`);
}

/** How many different fragments corrupt() has. */
export const CORRUPTIONS = EXPRESSIONS.length + STATEMENTS.length;

/**
 * Compile a corrupted program and say what is wrong with the answer, or return
 * null when it is refused with an error inside the fragment.
 */
export function checkRefused(compile, CompileError, bad) {
  let accepted;
  try {
    accepted = compile(bad.src);
  } catch (e) {
    if (!(e instanceof CompileError)) return `crashed with ${e.name}: ${e.message}`;
    const lines = bad.src.split("\n");
    let at = (e.column ?? NaN) - 1;
    for (let i = 0; i < e.line - 1; i++) at += lines[i].length + 1;
    if (at >= bad.from && at < bad.to) return null;
    return `refused, but at ${e.line}:${e.column} instead of the fragment: ${e.reason}`;
  }
  return accepted && "compiled";
}
