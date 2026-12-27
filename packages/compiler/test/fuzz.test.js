// The fuzzer itself: that its programs reach the shapes the compiler rewrites,
// that invalid programs are refused, and that a run split over several processes
// checks and reports the same as one process.
//
// A generator can only find a bug in a shape it produces. Three wrong lowerings
// (a switch directly in a clause, a default that runs on, a call run twice inside
// a built-in) went unnoticed because it never wrote them down.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { compile, CompileError } from "../src/index.js";
import { generate, tsParseRejects } from "../fuzz/generate.js";
import { corrupt, checkRefused, CORRUPTIONS } from "../fuzz/corrupt.js";
import { checkInProcesses } from "../fuzz/pool.js";

const RUN = fileURLToPath(new URL("../fuzz/run.mjs", import.meta.url));

const READS_TWICE = new Set(["abs", "sign", "clamp", "avg", "lerp", "Math.abs", "Math.sign"]);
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

// Is this Math.floor/ceil/round over a division? `product`: with a product above the line.
const roundsQuotient = (n, product) => {
  if (!ts.isCallExpression(n) || !/^Math\.(floor|ceil|round)$/.test(n.expression.getText()))
    return false;
  const [value] = n.arguments;
  if (!ts.isBinaryExpression(value) || value.operatorToken.getText() !== "/") return false;
  const { left } = value;
  return product === (ts.isBinaryExpression(left) && left.operatorToken.getText() === "*");
};

const isLogical = (n) => ts.isBinaryExpression(n) && /^(&&|\|\|)$/.test(n.operatorToken.getText());
const isSum = (n) => ts.isBinaryExpression(n) && /^[-+*]$/.test(n.operatorToken.getText());
const isBooleanType = (n) => n.type?.kind === ts.SyntaxKind.BooleanKeyword;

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
  "a quotient rounded by Math": (n) => roundsQuotient(n, false),
  "a product divided and rounded by Math": (n) => roundsQuotient(n, true),
  "a quotient of a call rounded by Math": (n) =>
    (roundsQuotient(n, false) || roundsQuotient(n, true)) && contains(n, isUserCall),
  "Math.max or Math.min of three or more": (n) =>
    ts.isCallExpression(n) &&
    /^Math\.(max|min)$/.test(n.expression.getText()) &&
    n.arguments.length > 2,
  "a power of a runtime value": (n) =>
    ts.isBinaryExpression(n) &&
    n.operatorToken.getText() === "**" &&
    /[a-z]/i.test(n.left.getText()),
  "a compound power": (n) => ts.isBinaryExpression(n) && n.operatorToken.getText() === "**=",
  "the length of an array": (n) =>
    ts.isPropertyAccessExpression(n) && n.name.getText() === "length",
  "the value of && or || used as a number": (n) =>
    isLogical(n) && ts.isBinaryExpression(n.parent.parent) && isSum(n.parent.parent),
  "&& or || with a call on the left and a plain right side": (n) =>
    isLogical(n) && contains(n.left, isUserCall) && ts.isIdentifier(n.right),
  "a compound && or ||": (n) =>
    ts.isBinaryExpression(n) && /^(&&|\|\|)=$/.test(n.operatorToken.getText()),
  "a compound && or || of an element": (n) =>
    ts.isBinaryExpression(n) &&
    /^(&&|\|\|)=$/.test(n.operatorToken.getText()) &&
    ts.isElementAccessExpression(n.left),
  "a parameter that is a boolean": (n) =>
    ts.isParameter(n) && isBooleanType(n) && /^h\d/.test(n.parent.name.getText()),
  "a function that returns a boolean": (n) =>
    ts.isFunctionDeclaration(n) && isBooleanType(n) && /^h\d/.test(n.name.getText()),
  "a boolean without a type": (n) =>
    ts.isVariableDeclaration(n) && !n.type && !!n.initializer && /^!/.test(n.initializer.getText()),
  "a loop over an array of booleans": (n) =>
    ts.isForOfStatement(n) && /^(flags|walls|BITS)$/.test(n.expression.getText()),
  "a boolean used as a number": (n) => ts.isIdentifier(n) && n.text === "on" && isSum(n.parent),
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
let flags: boolean[5];
function f(x: i32): i32 { return x; }
function either(p: boolean, x: i32): i32 { return p ? x : -x; }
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
  for (const [args, env, message] of [
    [["many"], {}, /count must be a whole number/],
    [["0"], {}, /count must be a whole number/],
    [["1", "x"], {}, /start seed must be a whole number/],
    [["1"], { FUZZ_TICKS: "" }, /FUZZ_TICKS must be a whole number/],
    [["1"], { FUZZ_JOBS: "0" }, /FUZZ_JOBS must be a whole number/],
    [["1"], { FUZZ_MIN_OK: "half" }, /FUZZ_MIN_OK must be a number/],
  ]) {
    const { status, stderr } = spawnSync(process.execPath, [RUN, ...args], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.match(stderr, message);
    assert.equal(status, 3, args.join(" "));
  }
});

test("fuzz: several processes report what one process reports", async () => {
  const [one, three] = await Promise.all(
    ["1", "3"].map((jobs) =>
      promisify(execFile)(process.execPath, [RUN, "8", "1"], {
        env: { ...process.env, FUZZ_JOBS: jobs, FUZZ_TICKS: "20" },
      }),
    ),
  );
  assert.match(one.stdout, /across 8 seeds agreed/);
  assert.deepEqual(three, one);
});

// Stands in for worker.mjs. The plan says what happens at a seed: it can fail, end the
// process, or wait until another seed has been handed out ("13 got") or answered
// ("13 done"), which fixes the order without relying on time. After 20 s it gives up, so
// that a pool that waits for something that never comes fails its test instead of hanging.
const FAKE_WORKER = `
import { existsSync, writeFileSync } from "node:fs";
const [plan, folder] = [JSON.parse(process.argv[2]), process.argv[3]];
if (plan.start?.exit != null) process.exit(plan.start.exit);
setTimeout(() => process.exit(3), 20_000);
process.on("disconnect", () => process.exit());
process.on("message", async (seed) => {
  const { after, exit, fails } = plan[seed] ?? {};
  writeFileSync(folder + "/" + seed + " got", "");
  while (after && !existsSync(folder + "/" + after)) await new Promise((r) => setTimeout(r, 5));
  if (exit != null) process.exit(exit);
  const failure = fails ? { code: 1, message: "failed at " + seed } : null;
  process.send({ seed, failure }, () => writeFileSync(folder + "/" + seed + " done", ""));
});
process.send("ready");
`;

async function runPool(t, plan, opts) {
  const folder = mkdtempSync(join(tmpdir(), "ts2vault-fuzz-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const worker = join(folder, "worker.mjs");
  writeFileSync(worker, FAKE_WORKER);
  const seeds = [];
  const failure = await checkInProcesses({
    worker,
    args: [JSON.stringify(plan), folder],
    onResult: (r) => seeds.push(r.seed),
    ...opts,
  });
  return { failure, seeds: seeds.sort((a, b) => a - b) };
}

test("fuzz: every seed is checked once, side by side", async (t) => {
  // Seeds 10 and 11 can only be answered while other processes go on to 12 and 13.
  const plan = { 10: { after: "12 done" }, 11: { after: "13 done" } };
  const { failure, seeds } = await runPool(t, plan, { start: 10, count: 30, jobs: 3 });
  assert.equal(failure, null);
  assert.deepEqual(
    seeds,
    Array.from({ length: 30 }, (_, i) => 10 + i),
  );

  // More processes than seeds.
  const few = await runPool(t, {}, { start: 5, count: 2, jobs: 4 });
  assert.deepEqual(few, { failure: null, seeds: [5, 6] });
});

test("fuzz: the lowest failing seed is reported", async (t) => {
  // One process holds 12 while the other goes on to 15, which fails first. The run must
  // wait for 12, and must not hand out anything after 15.
  const later = { 12: { after: "15 done", fails: true }, 15: { fails: true } };
  assert.deepEqual(await runPool(t, later, { start: 10, count: 50, jobs: 2 }), {
    failure: { code: 1, message: "failed at 12" },
    seeds: [10, 11, 13, 14],
  });

  // The other way round: 13 fails after 11, while 10 still keeps the run open.
  const earlier = {
    10: { after: "13 done" },
    11: { after: "13 got", fails: true },
    13: { after: "11 done", fails: true },
  };
  assert.deepEqual(await runPool(t, earlier, { start: 10, count: 50, jobs: 3 }), {
    failure: { code: 1, message: "failed at 11" },
    seeds: [10, 12],
  });
});

test("fuzz: a process that ends early fails the run", async (t) => {
  // Exit code 0 on purpose: it must not count as a success.
  const opts = { start: 10, count: 20, jobs: 3 };
  const during = await runPool(t, { 14: { exit: 0 } }, opts);
  assert.equal(during.failure.code, 1);
  assert.match(during.failure.message, /CRASHED seed=14: .*exit code 0/);

  const before = await runPool(t, { start: { exit: 9 } }, opts);
  assert.equal(before.failure.code, 1);
  assert.match(before.failure.message, /ended without a seed to check \(exit code 9\)/);
  assert.deepEqual(before.seeds, []);

  // And run.mjs passes the failure on. The preloaded line ends its workers at once.
  const preload = 'if (process.argv[1].endsWith("worker.mjs")) process.exit(0);';
  const { status, stdout, stderr } = spawnSync(process.execPath, [RUN, "4"], {
    env: {
      ...process.env,
      FUZZ_JOBS: "2",
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
    },
    encoding: "utf8",
  });
  assert.match(stderr, /ended without a seed to check \(exit code 0\)/);
  assert.equal(stdout, "");
  assert.equal(status, 1);
});
