// What a name refers to: one namespace at the top level, locals before
// everything else, and enums and consts evaluated in source order.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compile, CompileError } from "../src/index.js";
import { runTick } from "../fuzz/vm.js";

const TICK = "\nexport function tick(): void { }";

const rejects = (src, reason, at) =>
  assert.throws(
    () => compile(src),
    (e) => {
      assert.ok(e instanceof CompileError, `${e.name}: ${e.message}`);
      assert.match(e.reason, reason, src);
      if (at) assert.deepEqual([e.line, e.column], at, e.message);
      else assert.ok(e.line >= 1 && e.column >= 1, e.message);
      return true;
    },
  );

test("names: an enum may use earlier consts, and a const earlier enums", () => {
  const src = `
    const BASE: i32 = 10;
    enum E { A = BASE, B, C = E.B * 2, D = max(A, C) + 1, F = -(B as i32) }
    const K: i32 = E.D + BASE;
    enum G { X = K, Y = E.F }
    const T: i32[] = [G.X, G.Y, E.C];
    let i: i32; let a: i32; let b: i32; let c: i32;
    export function tick(): void { a = G.X; b = T[i]; c = E.B; }`;
  for (const { state } of runTick(src, { i: 1 })) {
    assert.deepEqual([state.a, state.b, state.c], [33, -11, 11]);
  }
});

test("names: a const may still name an enum declared below it", () => {
  const src = `
    const K: i32 = E.B;
    enum F { X = 3 }
    enum E { A = F.X, B }
    let a: i32;
    export function tick(): void { a = K; }`;
  for (const { state } of runTick(src)) assert.equal(state.a, 4);
});

test("names: a value used before it exists is refused, not guessed", () => {
  rejects(`enum A { X = B.Y }\nenum B { Y = 1 }${TICK}`, /enum 'B' is used before its/, [1, 14]);
  rejects(`enum A { X = B.Y }\nenum B { Y = A.X }${TICK}`, /enum 'B' is used before its/);
  rejects(`const K: i32 = B.Y;\nenum A { X = B.Y }\nenum B { Y = A.X }${TICK}`, /used before its/);
  rejects(
    `enum A { X = A.Y, Y }${TICK}`,
    /enum member 'A\.Y' is used before it has a value/,
    [1, 16],
  );
  rejects(`enum A { X = K }\nconst K: i32 = 1;${TICK}`, /'K' is not a constant/, [1, 14]);
  rejects(`const K: i32 = A.X;\nenum A { X = K }${TICK}`, /'K' is not a constant/, [2, 14]);
});

test("names: an enum member hides a const of its name before it has a value too", () => {
  // Each of these used to compile, with the outer const's value.
  const later = /enum member 'E\.B' is used before it has a value/;
  rejects(`const B: i32 = 5;\nenum E { A = B, B = 1 }${TICK}`, later, [2, 14]);
  rejects(`const B: i32 = 5;\nenum E { A = max(B, 0) + 1, C, B = 1 }${TICK}`, later, [2, 18]);
  rejects(`const B: i32 = 5;\nenum E { B = B }${TICK}`, later, [2, 14]);
  // Evaluated early, for a const above it.
  rejects(`const B: i32 = 5;\nconst K: i32 = E.A;\nenum E { A = B, B }${TICK}`, later, [3, 14]);
  // A const of that name is still an ordinary const everywhere else.
  const src = `
    const B: i32 = 5;
    enum E { B = 1, A = B + 1 }
    enum F { X = B }
    let a: i32; let b: i32;
    export function tick(): void { a = E.A; b = F.X; }`;
  for (const { state } of runTick(src)) assert.deepEqual([state.a, state.b], [2, 5]);
});

test("names: an enum used early may need only constants above that use", () => {
  const between = "const X: i32 = E.A;\nconst Y: i32 = 1;\nenum E { A = Y }";
  rejects(
    between + TICK,
    /'Y' is not a constant yet .*enum 'E' is needed on line 1, so it may use only constants declared above/,
    [3, 14],
  );
  rejects(
    `const X: i32 = E.A;\nconst Y: i32 = 1;\nenum F { B = Y }\nenum E { A = F.B }${TICK}`,
    /'Y' is not a constant yet .*enum 'F' is needed on line 1/,
    [3, 14],
  );
  // No enum is involved here, so none is named.
  assert.throws(
    () => compile(`const X: i32 = Y;\nconst Y: i32 = 1;${TICK}`),
    (e) => /'Y' is not a constant yet \([^;]*\)$/.test(e.reason),
  );
  const src = `const Y: i32 = 6;\nconst X: i32 = E.A;\nenum E { A = Y }\nlet a: i32;
    export function tick(): void { a = X; }`;
  for (const { state } of runTick(src)) assert.equal(state.a, 6);
});

const KINDS = {
  "a state slot": "let foo: i32;",
  "a state array": "let foo: i32[2];",
  "a const": "const foo: i32 = 1;",
  "a const array": "const foo: i32[] = [5, 6];",
  "an enum": "enum foo { A }",
  "a function": "function foo(): i32 { return 1; }",
};

test("names: two top-level declarations of one name clash, whatever their kinds", () => {
  for (const first of Object.values(KINDS)) {
    for (const second of Object.values(KINDS)) {
      rejects(
        `${first}\n${second}${TICK}`,
        /duplicate (state slot: foo|const 'foo'|enum 'foo'|function 'foo')|'foo' is already declared as (a (state slot|const|function)|an enum) \(line 1\)/,
      );
    }
  }
  rejects(`let tick: i32;${TICK}`, /'tick' is already declared as a state slot \(line 1\)/, [2, 1]);
  rejects(`${TICK}${TICK}`, /more than one `tick\(\)`/, [3, 1]);
  rejects(`const speed: i32 = 1;\nlet speed: i32;${TICK}`, /'speed' is already/, [2, 5]);
});

// Each use of `foo` needs one kind of thing. `foo` is then declared as each of
// the others, and as a parameter hiding the right one.
const USES = {
  "foo[1]": ["a state array", "a const array"],
  "hash(foo, 2)": ["a state array"],
  "foo()": ["a function"],
  "foo.A": ["an enum"],
  foo: ["a state slot", "a const"],
};

test("names: a name of the wrong kind says what it is", () => {
  for (const [use, right] of Object.entries(USES)) {
    for (const [kind, decl] of Object.entries(KINDS)) {
      const src = `${decl}\nlet x: i32;\nexport function tick(): void { x = ${use}; }`;
      if (right.includes(kind)) {
        assert.doesNotThrow(() => compile(src), `${use} with ${decl}`);
        continue;
      }
      rejects(src, /'foo' is an? .+ here, not |must be indexed|first argument must be the name of/);
    }
  }
});

test("names: a local hides the array, function, built-in or enum of its name", () => {
  for (const [use, right] of Object.entries(USES)) {
    if (use === "foo") continue;
    for (const kind of right) {
      const src = `${KINDS[kind]}\nfunction g(foo: i32): i32 { return ${use}; }${TICK}`;
      rejects(src, /'foo' is a local i32 here, not |first argument must be the name of/, [2, 36]);
    }
  }
  const inTick = (body) =>
    `let b: i32[3];\nexport function tick(): void { let q: i32 = 1; ${body} }`;
  rejects(inTick("let b: i32 = 2; b[1] = 3;"), /'b' is a local i32 here, not an array/);
  rejects(inTick("let b: i32 = 2; b[1]++;"), /'b' is a local i32 here, not an array/);
  rejects(inTick("let b: i32 = 2; for (const v of b) { q = v; }"), /'b' is a local i32 here/);
  rejects(inTick("let min: i32 = 2; q = min(q, 1);"), /'min' is a local i32 here, not a function/);
  rejects(inTick("let clear: i32 = 2; clear(q);"), /'clear' is a local i32 here, not a function/);
  rejects(inTick("{ q = b[1]; let b: i32 = 2; }"), /'b' is used before its declaration/);
});

test("names: a function may be called what an object property is called", () => {
  const src = `let x: i32; function toString(a: i32): i32 { return a + 1; }
    export function tick(): void { x = toString(7); toString(1); }`;
  for (const { state } of runTick(src)) assert.equal(state.x, 8);
});

test("names: a const array can be iterated, and misuse of one is explained", () => {
  const src = `
    const K: i32[] = [3, -5, 11];
    const ONE: i32[] = [42];
    let sum: i32; let n: i32; let one: i32;
    export function tick(): void {
      for (const v of K) { if (v < 0) { continue; } sum = sum * 10 + v; n++; }
      for (let v of ONE) { v = v + 1; one = v; }
    }`;
  for (const { trap, state } of runTick(src)) {
    assert.deepEqual([trap, state.sum, state.n, state.one], ["ok", 41, 2, 43]);
  }
  const use = (body) =>
    `const K: i32[] = [1, 2];\nlet x: i32;\nexport function tick(): void { ${body} }`;
  rejects(use("x = K;"), /const array 'K' must be indexed, e\.g\. K\[i\]/, [3, 36]);
  rejects(use("x = K[0][1];"), /'K' has 1 dimension\(s\)/);
  rejects(use("K[0] = 1;"), /const array 'K' is read-only/);
  rejects(use("K = 1;"), /cannot assign to const array 'K'/);
  rejects(use("K++;"), /cannot modify const array 'K'/);
});
