// The fuzzer itself: that its programs reach the shapes the compiler rewrites,
// and that invalid programs are refused.
//
// A generator can only find a bug in a shape it produces. Three wrong lowerings
// (a switch directly in a clause, a default that runs on, a call run twice inside
// a built-in) went unnoticed because it never wrote them down.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { compile, CompileError } from "../src/index.js";
import { generate, tsParseRejects } from "../fuzz/generate.js";
import { corrupt, checkRefused, CORRUPTIONS } from "../fuzz/corrupt.js";

const READS_TWICE = new Set(["abs", "sign", "clamp", "avg", "lerp"]);
const isUserCall = (n) =>
  ts.isCallExpression(n) && /^(f|g|rec|ping|h\d+)$/.test(n.expression.getText());

const contains = (node, wanted) =>
  wanted(node) || ts.forEachChild(node, (c) => contains(c, wanted) || undefined) === true;

// How many `?:` are nested in each other's arms below `node`.
const chainLength = (node) => {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  if (!ts.isConditionalExpression(node)) return 0;
  return 1 + Math.max(chainLength(node.whenTrue), chainLength(node.whenFalse));
};

const leaves = (s) =>
  ts.isBreakStatement(s) ||
  ts.isContinueStatement(s) ||
  ts.isReturnStatement(s) ||
  (ts.isBlock(s) && s.statements.some(leaves)) ||
  (ts.isIfStatement(s) && !!s.elseStatement && leaves(s.thenStatement) && leaves(s.elseStatement));

const SHAPES = {
  "a switch directly in a clause": (n) =>
    ts.isCaseOrDefaultClause(n) && n.statements.some(ts.isSwitchStatement),
  "a switch without a default": (n) =>
    ts.isSwitchStatement(n) && !n.caseBlock.clauses.some(ts.isDefaultClause),
  "a default that is not the last clause": (n) =>
    ts.isDefaultClause(n) && n.parent.clauses.at(-1) !== n,
  "a default that runs on into the next clause": (n) =>
    ts.isDefaultClause(n) &&
    n.parent.clauses.at(-1) !== n &&
    n.statements.length > 0 &&
    !n.statements.some(leaves),
  "a repeated case label": (n) => {
    if (!ts.isSwitchStatement(n)) return false;
    const labels = n.caseBlock.clauses.filter(ts.isCaseClause).map((c) => c.expression.getText());
    return new Set(labels).size < labels.length;
  },
  "a call in an operand that is read twice": (n) =>
    ts.isCallExpression(n) &&
    READS_TWICE.has(n.expression.getText()) &&
    n.arguments.some(isUserCall),
  "a call further down in such an operand": (n) =>
    ts.isCallExpression(n) &&
    READS_TWICE.has(n.expression.getText()) &&
    n.arguments.some((a) => !isUserCall(a) && contains(a, isUserCall)),
  "a chain of five or more ?:": (n) => ts.isConditionalExpression(n) && chainLength(n) >= 5,
  "a hash over more than eight elements": (n) =>
    ts.isCallExpression(n) &&
    n.expression.getText() === "hash" &&
    n.arguments.length === 2 &&
    Number(n.arguments[1].getText()) > 8,
  "a hash of text that is not ASCII": (n) =>
    ts.isCallExpression(n) &&
    n.expression.getText() === "hash" &&
    ts.isStringLiteral(n.arguments[0]) &&
    /[^\0-\x7f]/.test(n.arguments[0].text),
  "a call into mutual recursion": (n) =>
    ts.isCallExpression(n) &&
    n.expression.getText() === "ping" &&
    n.getSourceFile().text.slice(0, n.pos).includes("function h0("),
  "a loop over a const array": (n) => ts.isForOfStatement(n) && n.expression.getText() === "LUT",
  "a loop over a long const array": (n) =>
    ts.isForOfStatement(n) && n.expression.getText() === "LONG",
  "a read of a long const array with a runtime index": (n) =>
    ts.isElementAccessExpression(n) &&
    n.expression.getText() === "LONG" &&
    /[a-z]/i.test(n.argumentExpression.getText()),
  "an unsigned shift by a runtime amount": (n) =>
    ts.isBinaryExpression(n) && n.operatorToken.getText() === ">>>" && ts.isIdentifier(n.right),
  "a compound unsigned shift": (n) =>
    ts.isBinaryExpression(n) && n.operatorToken.getText() === ">>>=",
};

test("fuzz: the generator produces every shape the compiler rewrites", () => {
  const seen = Object.fromEntries(Object.keys(SHAPES).map((k) => [k, 0]));
  for (let seed = 1; seed <= 200; seed++) {
    const sf = ts.createSourceFile("m.ts", generate(seed), ts.ScriptTarget.ES2022, true);
    const programHas = new Set();
    const visit = (n) => {
      for (const [name, is] of Object.entries(SHAPES)) if (is(n)) programHas.add(name);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    for (const name of programHas) seen[name]++;
  }
  for (const [name, programs] of Object.entries(seen)) {
    assert.ok(programs >= 10, `${name}: in ${programs} of 200 programs`);
  }
});

test("fuzz: a program broken in one place is refused there", () => {
  let n = 0;
  for (let seed = 1; n < 6 * CORRUPTIONS; seed++) {
    const src = generate(seed);
    if (tsParseRejects(src)) continue;
    for (let k = 0; k < 8; k++, n++) {
      const bad = corrupt(src, n);
      const wrong = checkRefused((s) => compile(s, { flatten: false }), CompileError, bad);
      assert.equal(wrong, null, `seed ${seed}, fragment ${bad.what}`);
    }
  }
});

test("fuzz: a program is not broken where TypeScript itself would misread it", () => {
  // In place of `c`, a fragment in parentheses gives `a < (b > (`, which TypeScript takes
  // for type arguments. The error is then at the `<`, before the fragment.
  const src = `
const KH: i32 = 5;
const LUT: i32[] = [3, -5, 11, 7, 0, 42];
enum Dir { Up, Down }
let a: i32; let b: i32; let c: i32;
let arr: i32[6];
let grid: i32[3][4];
function f(x: i32): i32 { return x; }
function noop(x: i32): void { a = x; }
export function tick(): void { a = (a < (b > c)) ? b : c; }
`;
  const compiles = (s) => compile(s, { flatten: false });
  assert.ok(compiles(src), "nothing but the fragment is wrong");
  assert.ok(tsParseRejects(src.replace("b > c", "b > (c)")), "TypeScript still misreads it");
  for (let n = 0; n < 8 * CORRUPTIONS; n++) {
    const bad = corrupt(src, n);
    assert.equal(checkRefused(compiles, CompileError, bad), null, `fragment ${bad.what}`);
  }
});

test("fuzz: run.mjs refuses numbers that would make it check nothing", () => {
  const run = fileURLToPath(new URL("../fuzz/run.mjs", import.meta.url));
  for (const [args, env, message] of [
    [["many"], {}, /count must be a whole number/],
    [["0"], {}, /count must be a whole number/],
    [["1", "x"], {}, /start seed must be a whole number/],
    [["1"], { FUZZ_TICKS: "" }, /FUZZ_TICKS must be a whole number/],
    [["1"], { FUZZ_MIN_OK: "half" }, /FUZZ_MIN_OK must be a number/],
  ]) {
    const { status, stderr } = spawnSync(process.execPath, [run, ...args], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.match(stderr, message);
    assert.equal(status, 3, args.join(" "));
  }
});
