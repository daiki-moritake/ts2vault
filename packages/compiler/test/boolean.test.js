// `boolean`, `true`, `false`, and the value of `&&` and `||` in .ts2 (M85).
//
// The promise is that they are what they are in TypeScript. So the expected values come
// from the same source run as JavaScript, the actual ones from the real VM with both code
// generators, and what counts as a boolean is compared with TypeScript's own type checker.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { compile, CompileError } from "../src/index.js";
import { runTick } from "../fuzz/vm.js";

const NUMBERS = [0, 1, 2, -1, 7, 10, -300, 2147483647, -2147483648];

// The module as JavaScript, which is what TypeScript makes of it. `state` has a value for
// every slot, a list for an array. Returns the state after one tick, by slot name.
function runAsJs(src, state) {
  const { outputText } = ts.transpileModule(src, { compilerOptions: { target: "ES2022" } });
  const names = Object.keys(state);
  const run = new Function(
    "$state",
    `${outputText.replace("export function", "function")}
    ({ ${names} } = structuredClone($state)); tick(); return { ${names} };`,
  );
  return flat(run(state));
}
const flat = (state) =>
  Object.fromEntries(
    Object.entries(state).flatMap(([name, v]) =>
      Array.isArray(v) ? v.flat().map((e, i) => [`${name}[${i}]`, e | 0]) : [[name, v | 0]],
    ),
  );

function sameAsJs(src, state) {
  const expected = runAsJs(src, state);
  for (const { trap, state: actual } of runTick(src, flat(state))) {
    assert.equal(trap, "ok");
    assert.deepEqual(actual, expected, JSON.stringify(state));
  }
}

const reasonOf = (src) => {
  try {
    compile(src);
  } catch (e) {
    assert.ok(e instanceof CompileError, `${e.stack}`);
    return e;
  }
  return assert.fail(`it compiles: ${src}`);
};

test("&& and || give the operand that decides, as in TypeScript", () => {
  const expressions = [
    ...["a || b", "a && b", "a || 10", "a && 10", "10 && a", "0 || a", "0 && a", "10 || a"],
    ...["a || b || c", "a && b && c", "a || b && c", "(a || b) && c", "a && b || c"],
    ...["(a || 3) + (b && 4)", "!(a || b)", "!(a && b)", "-(a || b)", "(a || b) === a"],
    ...[
      "(a > b || b) + 1",
      "(a > b && b) * 2",
      "a > b || b > c",
      "+(a > b || 6)",
      "+(6 && a > b)",
      "+(a > b && c)",
      "a > b && c || 5",
      "(a > b || c) && b",
      "(a || b) ? c : 5",
    ],
    // A right side that can trap, or has a call: it is jumped over.
    ...["a || tab[c & 3]", "a && tab[c & 3]", "a || 100 / (b | 1)", "a && 100 % (b | 1)"],
    ...["a || next()", "a && next()", "(a || next()) && next()", "+(a > b || next())"],
    // The left side writes what the right one reads.
    ...["next() || count", "next() && count", "(next() && 0) || count", "+(next() && !count)"],
    ...["set(a) || count", "set(a) && count", "+(set(a) || count > 1)", "set(a) > 0 || count > 1"],
  ];
  const slots = expressions.map((_, i) => `r${i}`);
  // `100 / x` has a fraction in TypeScript.
  const src = `let a: i32; let b: i32; let c: i32; let count: i32; let tab: i32[4];
    ${slots.map((s) => `let ${s}: i32;`).join(" ")}
    function next(): i32 { count = count + 1; return count & 3; }
    function set(v: i32): i32 { count = v & 7; return v; }
    export function tick(): void {
      ${expressions.map((e, i) => `r${i} = ${e.replace("100 / (b | 1)", "Math.trunc(100 / (b | 1))")};`).join("\n")}
    }`;
  const outputs = Object.fromEntries(slots.map((s) => [s, 9]));
  for (const a of NUMBERS)
    for (const b of [0, 1, -5, 2147483647])
      for (const c of [0, 1, 6])
        sameAsJs(src, { a, b, c, count: 0, tab: [0, 3, 0, -8], ...outputs });
});

test("&&= and ||= assign what TypeScript assigns, and run the right side only then", () => {
  const src = `let a: i32; let b: i32; let log: i32; let n: i32; let arr: i32[4]; let on: boolean;
    let seen: boolean[2][2];
    function f(v: i32): i32 { log = log * 10 + 1; return v; }
    function at(i: i32): i32 { log = log * 10 + 2; return i; }
    export function tick(): void {
      a ||= f(b);
      b &&= f(4);
      let t: i32 = a;
      t &&= n; t ||= f(-6);
      n = t;
      arr[at(1)] ||= f(5);
      arr[at(2)] &&= f(6);
      arr[at(3)] ||= b;
      (arr[0]) &&= a;
      on ||= n > 2;
      on &&= f(1) === 1;
      seen[at(1)][n & 1] ||= on;
      seen[0][at(0)] &&= !on;
      for (let i = 3; i; i &&= i - 1) log ||= i;
    }`;
  for (const a of [0, 1, -9])
    for (const b of [0, 2])
      for (const on of [true, false])
        for (const e of [0, 8])
          sameAsJs(src, {
            ...{ a, b, on, log: 0, n: b + 3 },
            ...{
              arr: [e, e, 8 - e, e],
              seen: [on, !on, on, !on]
                .map((v, i, s) => s.slice(i, i + 2))
                .filter((_, i) => i % 2 === 0),
            },
          });
});

test("a boolean goes wherever a value goes", () => {
  const src = `
    const DEBUG = false;
    const STRICT: boolean = !DEBUG && 3 > 2;
    const SOLID: boolean[] = [true, false, STRICT];
    const OPEN = [false, DEBUG, true];
    let on: boolean; let off: boolean; let hp: i32; let hits: i32;
    let flags: boolean[4]; let walls: boolean[2][3];
    function alive(x: i32): boolean { return x > 0; }
    function both(p: boolean, q: boolean): boolean { if (p) return q; return false; }
    function signed(minus: boolean, x: i32): i32 { return minus ? -x : x; }
    function shut(p: boolean): void { p = !p; off = p; }
    export function tick(): void {
      let hit = hp > 3;
      let again: boolean = on;
      const strict = STRICT;
      hit = hit !== again;
      again = both(hit, strict) || SOLID[hp & 1];
      if (again) hits += 1;
      if (again === true) hits += 10;
      if (on !== false) hits += 100;
      flags[hp & 3] = alive(hp) as boolean;
      walls[1][2] = OPEN[2];
      walls[0][hp & 1] = !walls[1][0];
      for (const f of flags) if (f) hits += 1000;
      for (let f: boolean of flags) { f = !f; if (f) hits += 10000; }
      for (const s of SOLID) hits += s ? 1 : 2;
      for (let i = 0, go = true; go; go = i < 3) i++;
      switch (hit) { case true: hits += 5; break; case false: hits += 7; break; }
      on = hp > 5 ? again : hit;
      hp = signed(on, hp);
      shut(on);
      while (on) { on = false; }
      do { hits++; } while (false);
    }`;
  for (const hp of [0, 1, 4, 6, 7, -2])
    for (const on of [true, false])
      for (const v of [true, false])
        sameAsJs(src, {
          ...{ on, off: v, hp, hits: 0, flags: [v, !v, v, on] },
          // The same slots in both: JavaScript indexes it as walls[r][c].
          walls: [
            [v, on, !v],
            [on, v, v],
          ],
        });
});

test("a number may be made of a boolean, but not the other way round", () => {
  const src = `let a: i32; let b: i32; let x: i32; let on: boolean;
    export function tick(): void { x = a > b; x += on; b = true; let k = 0; k = !on; a = k; }`;
  for (const { state } of runTick(src, { a: 3, b: 1, on: true }))
    assert.deepEqual(state, { a: 0, b: 1, x: 2, on: 1 });
});

test("a boolean where a number belongs is TypeScript's to report, and compiles", () => {
  const src = `const OFF = false; const T: i32[] = [true, 3]; let x: i32; let n: i32;
    export function tick(): void {
      if (T[n] === 1) x += 1;
      if (OFF === n) x += 10;
      switch (n) { case OFF: x += 100; break; }
    }`;
  for (const { state } of runTick(src, { x: 0, n: 0 })) assert.equal(state.x, 111);
});

test("a slot declared boolean is not trusted to hold 0 or 1", () => {
  // The host can write any i32 there.
  const src = `let on: boolean; let n: i32; let and: i32; let or: i32; let not: i32; let pick: i32;
    let both: i32;
    export function tick(): void {
      and = +(on && n); or = +(on || n); not = !on; pick = on ? 3 : 4; both = on && n > 0;
    }`;
  for (const { state } of runTick(src, { on: 6, n: 5 }))
    assert.deepEqual(state, { on: 6, n: 5, and: 5, or: 6, not: 0, pick: 3, both: 1 });
});

test("a local that starts as a boolean or a number can be given either", () => {
  const src = `let on: boolean; let n: i32; let r: i32[3];
    export function tick(): void {
      let k = on && n; r[0] = +k; k = on && 7; r[1] = +k; k = on || n; r[2] = +k;
    }`;
  for (const { state } of runTick(src, { on: 1, n: 5 }))
    assert.deepEqual(Object.values(state), [1, 5, 5, 7, 1]);
});

test("a constant on the left of && and || decides when the module is built", () => {
  const program = (value) => `const DEBUG = false; const FAST = true; let x: i32;
    function f(v: i32): i32 { return v; }
    export function tick(): void { f(1); x = +(${value}); }`;
  const plain = { seed: 1, layoutSeed: 1, hashSeed: 1, profile: "none" };
  const size = (value) => compile(program(value), plain).plaintextSize;
  assert.equal(size("DEBUG && f(x) / x"), size("0"));
  assert.equal(size("FAST || f(x) / x"), size("1"));
  assert.equal(size("DEBUG || x"), size("x"));
  assert.match(reasonOf(program("DEBUG && nope(1)")).reason, /unknown function 'nope'/);
  const src = `const A = 0 || 5; const B = 7 && 9; const C: boolean = 1 > 2 || true; enum E { X = 0 || 4, Y }
    const T: i32[] = [3 && 2, 0 && 1 / 0]; let r: i32[5];
    export function tick(): void { r[0] = A; r[1] = B; r[2] = C; r[3] = E.Y; r[4] = T[0]; }`;
  // As in TypeScript the right side of \`0 && 1 / 0\` never runs, but it is still a constant.
  assert.match(reasonOf(src).reason, /division by zero/);
  for (const { state } of runTick(src.replace("1 / 0", "1")))
    assert.deepEqual(Object.values(state), [5, 9, 1, 5, 2]);
});

// What TypeScript, checking strictly, takes for a boolean and nothing else.
test("an expression is a boolean when TypeScript says so", () => {
  const atoms = [
    "n",
    "p",
    "na[1]",
    "pa[1]",
    "fn()",
    "fp()",
    "n > m",
    "!n",
    "n + 1",
    "(p as boolean)",
  ];
  const right = [...atoms, "true", "false", "5", "K", "Y"];
  const pairsWith = (list) =>
    atoms.flatMap((a) => list.flatMap((b) => [`${a} && ${b}`, `${a} || ${b}`]));
  const pairs = pairsWith(right);
  const expressions = [
    ...right,
    ...pairs,
    ...pairs
      .filter((_, i) => i % 3 === 0)
      .map((e, i) => `n > m ? ${e} : ${right[i % right.length]}`),
    // Without the literals: TypeScript knows that `p && false` is false.
    ...pairsWith(atoms)
      .filter((_, i) => i % 3 === 1)
      .flatMap((e, i) => ["&&", "||"].map((op) => `(${e}) ${op} ${right[i % right.length]}`)),
    ...right.map((b) => `!(${b})`),
    ...["-n", "~n", "Math.max(n, 1)", "na.length", "n === m", "p !== fp()"],
  ];
  const typed = `declare let n: number, m: number, p: boolean, b: boolean, na: number[], pa: boolean[];
declare const K: number, Y: boolean; declare function fn(): number; declare function fp(): boolean;`;
  const file = "check.ts";
  const text = `${typed}\n${expressions.map((e) => `b = ${e};`).join("\n")}`;
  const host = ts.createCompilerHost({});
  const { getSourceFile } = host;
  host.getSourceFile = (name, ...rest) =>
    name === file
      ? ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true)
      : getSourceFile.call(host, name, ...rest);
  const program = ts.createProgram(
    [file],
    { strict: true, target: ts.ScriptTarget.ES2022, types: [], noEmit: true },
    host,
  );
  const sf = program.getSourceFile(file);
  const checker = program.getTypeChecker();
  // TypeScript takes the expression for a boolean or a number.
  const mixed = sf.statements.slice(-expressions.length).map(({ expression }) => {
    const type = checker.getTypeAtLocation(expression.right);
    const has = (flag) => (type.isUnion() ? type.types : [type]).some((t) => t.flags & flag);
    return has(ts.TypeFlags.BooleanLike) && has(ts.TypeFlags.NumberLike);
  });
  const refused = new Set();
  const constant = new Set(); // "always truthy" and the like
  for (const d of [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)]) {
    const said = ts.flattenDiagnosticMessageText(d.messageText, "\n");
    const i = sf.getLineAndCharacterOfPosition(d.start).line - 2;
    if (d.code === 2322) refused.add(i);
    else if (d.code === 2872 || d.code === 2873) constant.add(i);
    else assert.fail(`${expressions[i]}: ${said}`);
  }
  assert.ok(refused.size > 100 && expressions.length - refused.size > 100);
  assert.ok(mixed.filter(Boolean).length > 100);

  const top = `const K: i32 = 3; const Y: boolean = true;
    let n: i32; let m: i32; let p: boolean; let b: boolean; let na: i32[4]; let pa: boolean[4];
    function fn(): i32 { return n; } function fp(): boolean { return p; }`;
  for (const [i, e] of expressions.entries()) {
    if (constant.has(i)) continue;
    const src = (value) => `${top}\nexport function tick(): void { b = ${value}; }`;
    if (mixed[i])
      assert.match(reasonOf(src(`(${e}) === n`)).reason, /can be a boolean or a number/, e);
    else assert.ok(compile(src(`(${e}) === n`), { flatten: false }), e);
    if (!refused.has(i)) {
      assert.ok(compile(src(e), { flatten: false }), e);
      continue;
    }
    // What the error says to write is a boolean.
    const { reason } = reasonOf(src(e));
    const [, instead] =
      reason.match(/^'b' is a boolean, and this value (?:is|can be) a number; write `(.*)`$/) ??
      assert.fail(reason);
    assert.ok(compile(src(instead), { flatten: false }), `${e}: ${instead}`);
  }
});

const TOP = `const T: i32[] = [4, 8]; const MIX = [true, 0]; const YES = [true, true]; const OFF = false; const HARD: boolean = false; const PART = [OFF && 5, 3]; const ZERO = [0 && true, true]; const ONE = 1; const LIMIT: i32 = 3; const LETTER = 'A'; const LETTERS = ['A', 'B']; enum Kind { None, Some } let x: i32; let on: boolean; let arr: i32[3]; let flags: boolean[3];
function is(v: i32, sure: boolean): boolean { return sure || v > 0; } function next(): i32 { return x; }`;
// The error for `code`, which must point at the \`@\` in it.
function refusal(code) {
  const at = code.indexOf("@");
  const e = reasonOf(`${TOP}\n${code.replace("@", "")}`);
  assert.deepEqual([e.line, e.column], [3, at + 1], `${code}: ${e.reason}`);
  return e.reason;
}

// The same for a statement in tick().
function inTick(statement) {
  const at = statement.indexOf("@");
  const e = reasonOf(`${TOP}\nexport function tick(): void {\n${statement.replace("@", "")}\n}`);
  assert.deepEqual([e.line, e.column], [4, at + 1], `${statement}: ${e.reason}`);
  return e.reason;
}

test("a number where a boolean belongs is refused with what to write", () => {
  const cases = [
    ["on = @x;", "'on' is a boolean, and this value is a number; write `x != 0`"],
    ["on = @1;", "write `true`"],
    ["on = @0;", "write `false`"],
    ["on = @x & 4;", "write `(x & 4) != 0`"],
    ["on = @x > 0 ? 1 : 0;", "write `x > 0`"],
    ["on = @x > 0 ? 0 : 1;", "write `x > 0 ? false : true`"],
    ["on = @x ? 1 : 0;", "write `x != 0`"],
    ["on = @on as i32;", "write `(on as i32) != 0`"],
    ["on = @on || arr[x];", "and this value can be a number; write `on || arr[x] != 0`"],
    ["on = @max(x, arr[0] * 2 + arr[1] * 3 + arr[2] * 4 + 5000, 1000000);", undefined],
    ["on ||= @x;", "write `x != 0`"],
    ["on &&= @5;", "write `true`"],
    ["flags[1] = @x;", "'flags[1]' is a boolean"],
    ["flags[x] ||= @x;", "'flags[x]' is a boolean"],
    [
      "@on++;",
      "'on' is a boolean, and `++` makes a number of it; assign true, false or a comparison",
    ],
    ["@--flags[0];", "'flags[0]' is a boolean, and `--` makes a number of it"],
    ["@on += 1;", "`+=` makes a number of it; assign"],
    ["@on &= x > 1;", "write `on &&= ...`"],
    ["@flags[2] |= on;", "write `flags[2] ||= ...`"],
    ["@on ^= on;", "write `on = on != (...)`"],
    ["@on ^= 1;", "write `on = !on`"],
    ["@on ^= x & 1;", "write `on = on != ((x & 1) != 0)`"],
    // TypeScript has no `&`, `|` and `^` for booleans.
    ["on = @on & (x > 1);", "write `on && (x > 1)`"],
    ["on = @on | flags[1];", "write `on || flags[1]`"],
    ["on = @x > 1 ^ on;", "write `(x > 1) != on`"],
    ["on = @(on & flags[0]) ^ (x > 1);", "write `(on && flags[0]) != (x > 1)`"],
    ["on = @on & is(x, on);", "write `(on & is(x, on)) != 0`"],
    // The `||` for a `|` binds looser than the `&&` next to it.
    ["on = @x && on | flags[0];", "write `x != 0 && (on || flags[0])`"],
    ["on = @on | flags[0] && x;", "write `(on || flags[0]) && x != 0`"],
    ["on = @on & flags[0] || x;", "write `on && flags[0] || x != 0`"],
    ["on = @x && x | 1;", "write `x != 0 && (x | 1) != 0`"],
    ["on = @x && on & flags[0];", "write `x != 0 && on && flags[0]`"],
    ["on = @on | flags[0] || x;", "write `on || flags[0] || x != 0`"],
    // TypeScript takes `k` for a boolean and would reject `k != 0`.
    ["const k = x && on; on = @k;", "write `!!k`"],
    ["on = @MIX[x];", "write `!!MIX[x]`"],
    ["on = @on & x;", "write `(on & x) != 0`"],
    // Nor does it compare a constant with 0 where it knows the answer.
    ["on = @ONE;", "write `true`"],
    ["on = @on && Kind.None;", "write `on && false`"],
    ["on = @-1;", "write `true`"],
    ["on = @LIMIT;", "write `LIMIT != 0`"],
    ["@flags[x] ^= x > 1;", "write `flags[x] = flags[x] != (...)`"],
    ["@flags[next()] ^= on;", "compare with `!=` instead, with the index in a const first"],
    // The right side of a logical assignment does not always run.
    ["@on |= is(x, on);", "write `on ||= ...`. It skips the right side if 'on' is already true;"],
    ["@on &= is(x, on);", "write `on &&= ...`. It skips the right side if 'on' is already false;"],
    ["@flags[1] |= 9 / x > 1;", "It skips the right side if 'flags[1]' is already true"],
    ["let k: boolean = @x;", "'k' is a boolean"],
    ["const k: boolean = @2;", "'k' is a boolean"],
    [
      "let k = x > 1; k = @2;",
      "write `true`. 'k' has the type of its first value; to put numbers in it, declare it as `let k: i32 = +(x > 1)`",
    ],
    ["let k = x > 1; @k--;", "a comparison. 'k' has the type of its first value;"],
    ["let k = true; @k += 2;", "declare it as `let k: i32 = 1`"],
    ["let k = false; k = @x;", "declare it as `let k: i32 = 0`"],
    [
      "let k = is(arr[0] + arr[1] + arr[2], on) || is(arr[0] - arr[1], on); @k++;",
      "declare it as `let k: i32 = +(...)`",
    ],
    ["for (let i = 0, k: boolean = @i; k; i++) { }", "'k' is a boolean"],
    ["for (let k = on; k; @k++) { }", "declare it as `let k: i32 = +(on)`"],
    ["for (const @k: boolean of arr) { }", "'k' is a boolean, and 'arr' holds numbers"],
    ["for (const @k: boolean of MIX) { }", "'k' is a boolean, and 'MIX' holds numbers"],
    [
      "for (let k of flags) { k = @3; }",
      "write `true`. 'k' has the type of the elements; put numbers in a variable of their own",
    ],
    ["for (const v of T) { on = @v; }", "write `v != 0`"],
    [
      "on = is(x, @x);",
      "parameter 'sure' of is() is a boolean, and this value is a number; write `x != 0`",
    ],
    ["is(x, @1);", "write `true`"],
    [
      "x = @x as boolean;",
      "an assertion does not turn a number into a boolean; instead of it, write `x != 0`",
    ],
    ["x = @<boolean>x;", "an assertion does not turn"],
    // A value that TypeScript takes for a boolean or a number.
    [
      "x = @(on && x) as i32;",
      "an assertion does not turn a boolean into a number, and this value can be one; instead of it, write `+(on && x)`",
    ],
    [
      "on = @(on && x) === 0;",
      "this value can be a boolean or a number, and `===` tells false from 0 and true from 1 in TypeScript but not here; write `==`, which takes false for 0 and true for 1",
    ],
    ["on = x !== @(on || x);", "write `!=`"],
    ["on = @(x ? on : ONE) === true;", "write `==`"],
    ["on = @(on || 0) === flags[0];", "write `==`"],
    // -4294967295 is 1 here.
    ["on = @(on || -0xFFFFFFFF) === true;", "write `==`"],
    // TypeScript has no value that is surely true: it rejects these two as well.
    ["on = @true || x;", "'on' is a boolean, and this value can be a number"],
    ["x = @true || x;", "'x' is a number, and this value can be a boolean"],
    // Whether the constant is 0 or not, the same code is fine or not.
    ["on = @OFF && x;", "write `OFF && x != 0`"],
    ["x = @OFF && x;", "write `+(OFF && x)`"],
    ["x = @!YES[0] && x;", "'x' is a number, and this value can be a boolean"],
    ["on = @0 || on;", "'on' is a boolean, and this value can be a number"],
    // TypeScript takes the OFF after `!!OFF &&` for `never` and reports nothing here.
    ["x = @!!OFF && OFF && 5;", "write `+(!!OFF && OFF && 5)`"],
    ["on = @(!!OFF && (OFF && x)) === 0;", "write `==`"],
    ["on = @((!!OFF && OFF) || x) === on;", "write `==`"],
    // It takes the type of both sides of a `?:`, whatever the condition is.
    ["on = @(OFF ? x : on) === 0;", "write `==`"],
    // It rejects `k != 0` where k cannot be 0.
    ["const k = OFF || 5; on = @k;", "this value is a number; write `!!k`"],
    ["const k = x ? 2 : 4; on = @k;", "this value is a number; write `!!k`"],
    ["const k = x ? 2 : x; on = @k;", "this value is a number; write `k != 0`"],
    ["on = @(x || on) === arr[0];", "write `==`"],
    ["on = @MIX[x] === 1;", "write `==`"],
    ["let k = on && x; on = @k === 0;", "write `==`"],
    ["for (const k of MIX) on = @k === 0;", "write `==`"],
    // It may be given true.
    ["let k = on && x; on = @k === 1;", "write `==`"],
    ["for (const k of PART) on = @k === 1;", "write `==`"],
    // TypeScript widens the elements of a table: false to a boolean, 0 to a number.
    ["on = @(PART[x] || 7) === on;", "write `==`"],
    ["x = @(ZERO[x] || on) === 1 ? 1 : 2;", "write `==`"],
    [
      "switch (@on && x) { case 5: break; case 0: break; }",
      "make it a number, as in `switch (+(...))`, where false is 0 and true is 1",
    ],
    ["switch (x) { case 5: break; case @HARD && 9: break; }", "write `+(HARD && 9)`"],
    ["switch (on) { case @HARD || 0: break; }", "make it a boolean: write `false`"],
    // The same value where a number belongs. TypeScript does not report all of these.
    ["x = @on && x;", "'x' is a number, and this value can be a boolean; write `+(on && x)`"],
    ["x = @(x ? on : 5);", "write `+(x ? on : 5)`"],
    ["x ||= @on && x;", "'x' is a number"],
    ["arr[1] &&= @on || x;", "'arr[1]' is a number"],
    ["let k: i32 = @on && x;", "'k' is a number"],
    ["let k = x; k = @on && x;", "'k' is a number"],
    ["for (let k: i32 = @on && x; k; k--) { }", "'k' is a number"],
    ["is(@on && x, on);", "parameter 'v' of is() is a number"],
    ["x = arr[@on && 1];", "an index is a number"],
    ["arr[@on && 1] = 5;", "an index is a number"],
    ["x = T[@on && 1];", "an index is a number"],
    ["let @k: boolean;", "e.g. let k: boolean = false;"],
    ["let @k;", "e.g. let k: i32 = 0;"],
    ["let k = on; x = @k[0];", "'k' is a local boolean here, not an array"],
    ["let k = x; x = @k[0];", "'k' is a local i32 here, not an array"],
    ["@YES[0] = on;", "'let YES: boolean[2];'"],
    ["@T[0] = 1;", "'let T: i32[2];'"],
    ["x = @5 satisfies boolean;", "an assertion does not turn"],
    ["x = Math.floor(@(x / 2) as boolean);", "an assertion does not turn"],
    ["x = Math.max(1, @x as boolean);", "an assertion does not turn"],
  ];
  for (const [statement, message] of cases) {
    const at = statement.indexOf("@");
    const e = reasonOf(`${TOP}\nexport function tick(): void {\n${statement.replace("@", "")}\n}`);
    if (message === undefined) continue; // an error of its own: max() takes two
    assert.deepEqual([e.line, e.column], [4, at + 1], `${statement}: ${e.reason}`);
    assert.ok(e.reason.includes(message), `${statement}: ${e.reason}`);
  }

  const reasonIn = (body) => reasonOf(`${TOP}\nexport function tick(): void { ${body} }`).reason;
  // Nothing is lost by not running a right side that does nothing else.
  assert.match(reasonIn("on |= x > 1;"), /write `on \|\|= \.\.\.`$/);
  // The type is written there already.
  assert.match(reasonIn("let k: boolean = on; k = 2;"), /write `true`$/);

  const tick = "export function tick(): void {}";
  for (const [code, message] of [
    ["const B: boolean = @1;", "'B' is a boolean, and this value is a number; write `true`"],
    ["const B: boolean[] = [true, @0];", "an element of 'B' is a boolean"],
    ["const B: boolean[2] = [true, @T.length];", "write `T.length != 0`"],
    ["function f(): boolean { return @x; }", "the result of f() is a boolean"],
    ["function f(): boolean { if (on) return true; return @1; }", "write `true`"],
    ["const M = [true, 0]; function f(): boolean { return @M[x]; }", "write `!!M[x]`"],
    ["function f(): boolean { @return; }", "a function returning `boolean` must return a value"],
    ["function @f(): boolean { }", "declared to return boolean but never returns a value"],
    ["let @q: boolean[];", "array 'q' must have a fixed size, e.g. boolean[9] (not boolean[])"],
    ["const @Q: boolean[3] = [true];", "typed boolean[3] but has 1 element(s)"],
    ["const @Q: boolean[1][1] = [true];", "must be 1-D (e.g. boolean[1])"],
    ["const @Q: boolean;", "e.g. const Q: boolean = false;"],
    ["const @Q: boolean[];", "e.g. const Q: boolean[] = [true, false];"],
    ["const @Q: boolean[3];", "e.g. const Q: boolean[] = [true, false];"],
    ["const @Q: i32[3];", "e.g. const Q: i32[] = [1, 2, 3];"],
    ["const @Q: i32;", "e.g. const Q: i32 = 0;"],
    ["const @Q: boolean[] = 1;", "e.g. const Q: boolean[] = [true, false];"],
    ["const @Q: boolean[2] = 1;", "e.g. const Q: boolean[] = [true, false];"],
    ["const @Q: i32[2] = 1;", "e.g. const Q: i32[] = [1, 2, 3];"],
    ["const @Q: number[] = 1;", "e.g. const Q: i32[] = [1, 2, 3];"],
    ["const Q = @(T.length > 1 || 3) === 1;", "write `==`"],
    ["const Q: i32 = @HARD && 5;", "'Q' is a number"],
    ["const Q: i32[] = [1, @HARD && 5];", "an element of 'Q' is a number"],
    ["enum E { A, B = @HARD && 5 }", "'E.B' is a number"],
    ["function f(): i32 { return @on && x; }", "the result of f() is a number"],
    ["let @q: Boolean;", "must be typed as i32 or boolean"],
    ["let @q: true;", "must be typed as i32 or boolean"],
    ["let @q: i32 | boolean;", "must be typed as i32 or boolean"],
  ])
    assert.ok(
      refusal(`${code} ${tick}`).includes(message),
      `${code}: ${refusal(`${code} ${tick}`)}`,
    );
});

test("a long value is not repeated in the error", () => {
  const long = "x + arr[0] * 1000 + arr[1] * 100 + arr[2] * 10 + flags.length * 2";
  const reason = (value) =>
    reasonOf(`${TOP}\nexport function tick(): void { on = ${value}; }`).reason;
  assert.match(reason(long), /this value is a number; write a comparison, such as `x != 0`$/);
  assert.match(
    reason(`x && ${long.replace("flags.length", "x")} > 1`),
    /can be a number; write `!!\(\.\.\.\)` around it$/,
  );
  assert.match(reason(`(on && ${long}) as i32`), /instead of it, write `\+\(\.\.\.\)` around it$/);
});

test("a value that is a boolean or a number compares as in TypeScript where it is accepted", () => {
  const conditions = [
    ...["(p && n) == 0", "(p || n) != 1", "0 == (n && p)", "+(p && n) === 0", "+(p || n) !== 1"],
    // Neither false nor true is 5 on either side.
    ...["(p && n) === 5", "5 !== (p || n)", "(n ? p : 5) === 5", "!(p && n) === true"],
    // `p && n` is never true, and `p || n` never false.
    ...["(p && n) === 1", "(p || n) === 0", "(n && p) === true"],
    // Only a number, or only a boolean.
    ...["(p && n || 7) === 1", "((p || n) && 3) === 0", "(n && p || p) === true"],
    ...["(p && n) === FIVE", "OFF_OR_FIVE === n", "OFF_AND_FIVE === n - 1"],
    ...["(p && n) === MAX", "MAX !== (p || n)"],
    // A literal is only its own value.
    ...["(p || 5) === p", "(p || -1) === !p", "(n ? p : 5) === true", "(p || 5) === (n > 0)"],
    ...["(p && NO_FIVE) === 1", "(p ? true : n) === 0", "(p ? false : n) === 1"],
  ];
  const src = `const FIVE = 5; const MAX: i32 = 5; const NO_FIVE = false && 5; const OFF: boolean = false; const OFF_OR_FIVE = OFF || 5;
    const OFF_AND_FIVE = (OFF && 5) || 0; enum E { FIVE = 1, B = FIVE }
    let n: i32; let p: boolean; let r: boolean[${conditions.length}]; let s: i32;
    export function tick(): void {
      ${conditions.map((c, i) => `r[${i}] = ${c};`).join("\n")}
      let m = p && n;
      if (m == 0) s += 1;
      switch (m) { case 5: s += 10; break; default: s += 100; }
      const c = p && n;
      if (c === 1) s += 100000;
      switch (c) { case E.B: s += 1000000; break; case 5: s += 2000000; break; }
      switch (+m) { case 0: s += 1000; break; case 1: s += 10000; break; }
      m = 7; m = p;
    }`;
  for (const n of [0, 1, 5, -1])
    for (const p of [true, false]) sameAsJs(src, { n, p, r: conditions.map(() => false), s: 0 });
});

test("after a constant that is true, && is its right side", () => {
  const src = `const DEBUG = false; const FAST = true; const RELEASE = !DEBUG; const LEVEL = 3;
    const HARD = LEVEL > 2; const LIVES: i32 = 3; const SOUND: boolean = true;
    let n: i32; let p: boolean; let x: i32[9]; let on: boolean[3];
    export function tick(): void {
      x[0] = FAST && n; x[1] = RELEASE && n; x[2] = HARD && n; x[3] = LIVES && n; x[4] = SOUND && n;
      x[5] = true && n; x[6] = DEBUG || n; x[7] = false || n; x[8] = (HARD && n) === 1 ? 1 : 2;
      on[0] = LIVES && p; on[1] = LEVEL && FAST && p; on[2] = (LIVES && p) === p;
    }`;
  assert.deepEqual(acceptedByEditor([src]), [true]);
  for (const n of [0, 1, 5])
    for (const p of [true, false])
      sameAsJs(src, { n, p, x: Array(9).fill(9), on: Array(3).fill(false) });
});

test("a long chain of || takes no more of the stack than a short one", () => {
  const nested = (n) => Array.from({ length: n }, (_, i) => `a - ${i + 1} || (`).join("");
  const src = (n) => `let a: i32; let x: i32;
    export function tick(): void { x = ${nested(n)}a - 5${")".repeat(n)}; }`;
  for (const { trap, state } of runTick(src(900), { a: 1 })) {
    assert.equal(trap, "ok");
    assert.equal(state.x, -1);
  }
});

test("a name is a boolean only where its declaration is in scope", () => {
  const tick = (body) => compile(`${TOP}\nexport function tick(): void { ${body} }`);
  assert.ok(tick("{ let on: i32 = 3; on = 4; on++; } on = true;"));
  assert.ok(tick("{ let x = true; x = !x; } x = 5;"));
  assert.ok(tick("{ let x: i32 = true; x = 5; }"));
  assert.ok(tick("for (let f: i32 of flags) f = 5;"));
  assert.ok(
    compile("const A = 1 > 2 && 5; enum E { A = 3, B = A } export function tick(): void {}"),
  );
  assert.throws(() => tick("{ let x: boolean = true; x = 5; }"), /'x' is a boolean/);
  assert.throws(() => tick("{ let on: i32 = 3; } on = 4;"), /'on' is a boolean/);
});

test("a sign in front of a character is refused, because TypeScript does not use its code", () => {
  for (const code of [
    "x = +@'A';",
    "x = -@('A');",
    "x = ~@'A';",
    "x = +@LETTER;",
    "x = -@LETTERS[x];",
  ])
    assert.match(inTick(code), /write the code as a number, such as 65 for 'A'$/);
  for (const code of ["let k = 'A'; x = +@k;", "x = +@(on && 'A');", "x = +@(x ? 'A' : 5);"])
    assert.match(inTick(code), /does not give the code of a character in TypeScript/);
  // Nor is a sign what to write for a character that may be a boolean.
  for (const code of ["x = @on && 'A';", "x = @(on ? on : LETTER);", "x = @(on && 'A') as i32;"])
    assert.match(
      inTick(code),
      /write the code of the character as a number, such as 65 for 'A', and `\+\(\.\.\.\)` around it all$/,
    );
  compile(`${TOP}\nexport function tick(): void { x = +(on && 65); }`);
  assert.match(refusal("const Q: i32 = -@'A'; export function tick(): void {}"), /write the code/);
  const src = `const C: i32 = 'A'; const NO = !'A'; let x: i32; let on: boolean; let no: boolean;
    export function tick(): void { x = -C; on = !'A'; no = NO; }`;
  for (const { state } of runTick(src)) assert.deepEqual(state, { x: -65, on: 0, no: 0 });
});

test("a flag can choose a constant with ?:", () => {
  const src = `const HARD: boolean = true; const EASY = !HARD; enum E { A = HARD ? 4 : 2, B }
    const T: i32[] = [EASY ? 1 : 3]; const LIVES: i32 = EASY ? 5 : 0; const ON = HARD ? !EASY : false;
    let r: i32[5]; export function tick(): void { r[0] = E.A; r[1] = E.B; r[2] = T[0]; r[3] = LIVES; r[4] = ON; }`;
  for (const { state } of runTick(src)) assert.deepEqual(Object.values(state), [4, 5, 3, 0, 1]);
  assert.match(refusal("const Q: i32 = OFF ? @1 / 0 : 3; export function tick(): void {}"), /zero/);
});

test("the errors for TypeScript's own idioms say what to write here", () => {
  assert.match(
    inTick("x += @Number(on);"),
    /unknown function 'Number'; write `\+x` for `Number\(x\)`$/,
  );
  assert.match(inTick("on = @Boolean(x);"), /write `!!x` for `Boolean\(x\)`$/);
  assert.match(inTick("x = @toString(on);"), /unknown function 'toString'$/);
  assert.match(inTick("@on && next();"), /or a call; for `a && f\(\);` write `if \(a\) f\(\);`$/);
  assert.match(inTick("@on || next();"), /for `a \|\| f\(\);` write `if \(!a\) f\(\);`$/);
  assert.match(inTick("@x + 1;"), /expected an assignment `name = expr;` or a call$/);
});

// The rule behind all of the above: a program that both the compiler and the editor accept
// without a word does what it does in TypeScript.
test("no accepted program differs from TypeScript without a word from it", () => {
  const values = [
    ...["n", "p", "!p", "n > 1", "p && n", "p || n", "n && p", "n || p", "p ? n : m > 1"],
    ...["p && n || m", "(p || n) && m", "(n && p) || p", "p && 1", "p && n > 1", "+(p && n)"],
    ...["p || 5", "FAST && n", "DEBUG || n", "(p && false) && n", "!FAST && n", "0 || p", "n && 0"],
  ];
  const uses = (e) => [
    `r = (${e}) === 0 ? 1 : 2;`,
    `r = (${e}) !== 1 ? 1 : 2;`,
    `r = (${e}) === n ? 1 : 2;`,
    `r = (${e}) === (p && n) ? 1 : 2;`,
    `s = ${e}; r = s === 0 ? 1 : 2;`,
    `s ||= ${e}; r = s === 1 ? 1 : 2;`,
    `b = ${e}; r = b === true ? 1 : 2;`,
    `const k = ${e}; r = k === 1 ? 1 : 2;`,
    `let k = ${e}; k = p && n; r = k === 0 ? 1 : 2;`,
    `let k = n; k = ${e}; r = k === 0 ? 1 : 2;`,
    `let k: i32 = ${e}; r = k === 1 ? 1 : 2;`,
    `const k = ${e}; if (k == 0) { s = k; r = s === 0 ? 1 : 2; }`,
    `const k = ${e}; if (k != 1) return; const j: i32 = k; r = j === 1 ? 1 : 2;`,
    `const k = ${e}; if (k == 0) r = tab[k];`,
    `r = isZero(${e});`,
    `r = pick(${e});`,
    `tab[${e}] = 9;`,
    `switch (${e}) { case 0: r = 1; break; case 1: r = 2; break; default: r = 3; }`,
    `switch (${e}) { case 1: r = 1; break; case 3: r = 2; break; default: r = 3; }`,
  ];
  const constants = [
    ...["OFF", "LEVEL", "OFF && 5", "!OFF || 5", "LEVEL > 1 && 5", "OFF && 5 || 1"],
    ...["LEVEL && OFF", "!OFF && 5", "OFF || 5", "DEBUG && 5", "FAST && 1", "!DEBUG && 5"],
  ];
  const declared = (e) => [
    [`const C = ${e};`, "r = n === C ? 1 : 2;"],
    [`const C: i32 = ${e};`, "r = n === C ? 1 : 2;"],
    [`const C = [${e}, 3];`, "for (const v of C) if (v === 0) r = 1;"],
    [`const C: i32[] = [${e}, 3];`, "for (const v of C) if (v === 1) r = 1;"],
    [`enum C { X = ${e} }`, "r = n === C.X ? 1 : 2;"],
    ["", `switch (n) { case ${e}: r = 1; break; default: r = 2; }`],
    ["", `switch (p) { case ${e}: r = 1; break; default: r = 2; }`],
  ];
  const program = ([
    top,
    body,
  ]) => `const OFF: boolean = false; const LEVEL: i32 = 1; const FAST = true;
    const DEBUG = false; ${top}
    let n: i32; let m: i32; let s: i32; let r: i32; let p: boolean; let b: boolean; let tab: i32[4];
    function isZero(v: i32): i32 { return v === 0 ? 1 : 2; }
    function pick(v: i32): i32 { switch (v) { case 1: return 1; default: return 2; } }
    export function tick(): void { ${body} }`;
  const sources = [
    ...values.flatMap((e) => uses(e).map((body) => ["", body])),
    ...values.map((e) => [`function made(): i32 { return ${e}; }`, "r = made() === 0 ? 1 : 2;"]),
    ...constants.flatMap(declared),
  ].map(program);

  const silent = acceptedByEditor(sources);
  let compared = 0;
  for (const src of sources.filter((_, i) => silent[i])) {
    try {
      compile(src);
    } catch (e) {
      assert.ok(e instanceof CompileError, `${e.stack}`);
      continue;
    }
    compared++;
    for (const n of [0, 1, 3])
      for (const p of [true, false])
        for (const m of [0, 2]) sameAsJs(src, { n, m, p, b: false, s: 0, r: 0, tab: [4, 5, 6, 7] });
  }
  assert.ok(compared > 80 && compared < silent.filter(Boolean).length, `${compared}`);
});

// Which of the programs the editor marks nothing in, with the declarations and the
// settings that the package has for it.
function acceptedByEditor(sources) {
  const TYPES = fileURLToPath(new URL("../types/", import.meta.url));
  const { config } = ts.readConfigFile(`${TYPES}tsconfig.ts2.json`, ts.sys.readFile);
  const { options } = ts.convertCompilerOptionsFromJson(config.compilerOptions, TYPES);
  const files = new Map(sources.map((src, i) => [`${TYPES}program${i}.ts`, src]));
  const host = ts.createCompilerHost(options);
  const { getSourceFile } = host;
  host.getSourceFile = (name, ...rest) =>
    files.has(name)
      ? ts.createSourceFile(name, files.get(name), ts.ScriptTarget.ES2022, true)
      : getSourceFile.call(host, name, ...rest);
  const roots = [`${TYPES}ts2.d.ts`, ...files.keys()];
  const program = ts.createProgram(roots, { ...options, types: [] }, host);
  assert.deepEqual(program.getOptionsDiagnostics(), []);
  return [...files.keys()].map((name) => {
    const sf = program.getSourceFile(name);
    const found = [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)];
    return found.length === 0;
  });
}
