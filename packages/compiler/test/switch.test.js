// `switch` against JavaScript, over every small shape.
//
// The compiler lowers a switch to an if/else chain, so where a clause ends and
// what runs next is decided by the lowering, not by the VM. These tests build
// switches systematically — every kind of clause, with `default` in every
// position and absent — and compare each with the same source run by the
// JavaScript engine, on the real VM and with both code generators.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compile, CompileError } from "../src/index.js";
import { load, runTick, CODEGENS } from "../fuzz/vm.js";

// What the source may do in clause number `k`. Each leaves a mark in `out`, so
// the order in which bodies ran can be read from it. Every non-empty `case` body
// leaves the switch: one that did not would be refused.
const mark = (k) => `out = out * 10 + ${k + 1};`;
const CASE_BODIES = {
  empty: () => "",
  break: (k) => `${mark(k)} break;`,
  braced: (k) => `{ let t: i32 = ${k + 1}; out = out * 10 + t; break; }`,
  return: (k) => `${mark(k)} return;`,
  continue: (k) => `${mark(k)} continue;`,
  breakInIf: (k) => `if (b == 1) { break; } ${mark(k)} break;`,
  bothArms: (k) => `if (b == 1) { ${mark(k)} break; } else { return; }`,
  breakThenMore: (k) => `${mark(k)} break; out = 7777;`,
  nested: (k) =>
    `switch (b) { case 0: ${mark(k)} break; case 1: out = out + 500; break; default: out = 9; } ${mark(k)} break;`,
  nestedLast: (k) => `switch (b) { case 0: ${mark(k)} return; default: out = 9; continue; }`,
  loop: (k) => `for (let i: i32 = 0; i < 3; i++) { if (i == b) { break; } ${mark(k)} } break;`,
};
// A `default` may also run on into the clause below it.
const DEFAULT_BODIES = {
  ...CASE_BODIES,
  falls: (k) => mark(k),
  fallsUnlessB: (k) => `if (b == 1) { break; } ${mark(k)}`,
  nestedFalls: (k) => `switch (b) { case 0: ${mark(k)} break; default: out = out + 3; }`,
};

function* shapes(cases, kinds, defaultKinds) {
  function* lists(n) {
    if (n === 0) return void (yield []);
    for (const rest of lists(n - 1)) for (const k of kinds) yield [...rest, k];
  }
  for (const list of lists(cases)) {
    yield list.map((k) => [false, k]);
    for (let at = 0; at <= cases; at++) {
      for (const d of defaultKinds) {
        const clauses = list.map((k) => [false, k]);
        clauses.splice(at, 0, [true, d]);
        yield clauses;
      }
    }
  }
}

// A tick that runs the switch twice inside a loop, so that `continue` has a
// target and a jump that lands in the wrong place shows up in `after`.
const program = (clauses) => {
  const text = clauses.map(([isDefault, kind], k) => {
    const body = (isDefault ? DEFAULT_BODIES : CASE_BODIES)[kind](k);
    return `${isDefault ? "default" : `case ${k}`}: ${body}`;
  });
  return `for (let n: i32 = 0; n < 2; n++) { switch (a) { ${text.join(" ")} } after = after + 1; }`;
};

const HEADER = "let a: i32;\nlet b: i32;\nlet out: i32;\nlet after: i32;\n";

// The same statements in the JavaScript engine: only the types are removed.
function inJavaScript(body, a, b) {
  const js = body.replace(/: i32/g, "");
  return new Function(
    "a",
    "b",
    `let out = 0, after = 0; (() => { ${js} })(); return [out | 0, after | 0];`,
  )(a, b);
}

function check(clauses) {
  const body = program(clauses);
  const src = `${HEADER}export function tick(): void { ${body} }`;
  for (const opts of CODEGENS) {
    let m;
    try {
      m = load(compile(src, opts));
    } catch (e) {
      assert.fail(`${e.message}\n${body}`);
    }
    for (let a = -1; a <= clauses.length; a++) {
      for (const b of [0, 1, 2]) {
        m.set("a", a).set("b", b).set("out", 0).set("after", 0);
        assert.equal(m.tick(), "ok");
        assert.deepEqual(
          [m.get("out"), m.get("after")],
          inJavaScript(body, a, b),
          `a=${a} b=${b} flatten=${opts.flatten}\n${body}`,
        );
      }
    }
  }
}

test("switch: every shape of up to two clauses plus default runs as in JavaScript", () => {
  let n = 0;
  for (const cases of [0, 1, 2]) {
    const all = Object.keys(CASE_BODIES);
    for (const s of shapes(cases, all, Object.keys(DEFAULT_BODIES))) {
      check(s);
      n++;
    }
  }
  assert.ok(n > 5000, `expected thousands of shapes, got ${n}`);
});

test("switch: default in every position among three cases runs as in JavaScript", () => {
  const some = ["empty", "break", "breakInIf", "nested"];
  for (const s of shapes(3, some, [...some, "falls", "fallsUnlessB"])) check(s);
});

test("switch: a repeated label is matched by its first clause, as in JavaScript", () => {
  for (const body of [
    "switch (a) { case 1: out = 1; break; case 1: out = 2; break; default: out = 3; }",
    "switch (a) { case 1: default: out = 1; break; case 1: out = 2; break; }",
    "switch (a) { default: out = 1; case 1: case 2: out = out + 10; break; case 1: out = 4; break; }",
    "switch (a) { case 2: out = 5; break; default: out = 1; case 2: out = out + 10; break; }",
  ]) {
    for (let a = 0; a < 4; a++) {
      const src = `${HEADER}export function tick(): void { ${body} }`;
      for (const { state } of runTick(src, { a })) {
        assert.equal(state.out, inJavaScript(body, a, 0)[0], `a=${a}: ${body}`);
      }
    }
  }
});

test("switch: directly nested switches keep their own names and break targets", () => {
  const src = `
    enum S { Menu, Play }
    let mode: i32; let key: i32; let x: i32; let after: i32;
    function pick(m: i32): i32 {
      switch (m) {
        case S.Menu:
          switch (key) { case 1: return 10; default: return 11; }
        case S.Play:
          switch (key) { case 1: return 20; }
          return 21;
        default:
          switch (key) { case 1: break; default: return 31; }
          return 30;
      }
    }
    export function tick(): void {
      switch (mode) {
        case S.Menu:
          switch (key) { case 1: { let t: i32 = 5; x = t; break; } case 2: x = 6; break; }
          x = x + 100;
          break;
        default:
          switch (key) { case 1: x = 7; break; default: x = 8; }
      }
      after = pick(mode);
    }`;
  const expected = {
    "0,1": [105, 10],
    "0,2": [106, 11],
    "0,3": [100, 11],
    "1,1": [7, 20],
    "1,2": [8, 21],
    "2,1": [7, 30],
    "2,2": [8, 31],
  };
  for (const [k, [x, after]] of Object.entries(expected)) {
    const [mode, key] = k.split(",").map(Number);
    for (const { trap, state } of runTick(src, { mode, key })) {
      assert.deepEqual([trap, state.x, state.after], ["ok", x, after], `mode,key = ${k}`);
    }
  }
});

test("switch: code after a clause's `break;` is still checked", () => {
  for (const clause of ["case 1:", "default:"]) {
    assert.throws(
      () =>
        compile(
          `${HEADER}export function tick(): void {\n  switch (a) { ${clause} b = 1; break; zzz = 4; }\n}`,
        ),
      (e) =>
        e instanceof CompileError && e.line === 6 && /undeclared variable 'zzz'/.test(e.reason),
    );
  }
});

test("switch: a non-empty case that runs off its end is still refused", () => {
  for (const body of [
    "case 0: b = 1; case 1: b = 2; break;",
    "case 0: if (a) { break; } b = 1; default: b = 2;",
    "case 0: switch (b) { case 0: return; } default: b = 2;",
    "case 0: switch (b) { default: break; } default: b = 2;",
  ]) {
    assert.throws(
      () => compile(`${HEADER}export function tick(): void { switch (a) { ${body} } }`),
      (e) => e instanceof CompileError && /must end with `break;`/.test(e.reason),
      body,
    );
  }
});
