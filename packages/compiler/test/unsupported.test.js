// The gate of the subset: TypeScript that docs/language.md lists as unsupported
// is refused with a position, and nothing the project ships is refused.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { compile, CompileError } from "../src/index.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

// Each used to compile as if the extra syntax were not there. `@` marks where
// the error must point.
const TOP = [
  ["async tick", "export @async function tick(): void { x = 1; }"],
  ["generator tick", "export function@* tick(): void { x = 1; }"],
  ["generic tick", "export function tick<@T>(): void { x = 1; }"],
  ["async function", "@async function f(): i32 { return 4; }"],
  ["generator", "function@* f(): i32 { return 4; }"],
  ["generic function", "function f<@T>(a: i32): i32 { return a; }"],
  ["optional parameter", "function f(@a?: i32): i32 { return a; }"],
  ["this parameter", "function f(@this: i32): i32 { return 1; }"],
  ["parameter property", "function f(@public a: i32): i32 { return a; }"],
  ["decorator", "@@dec function f(a: i32): i32 { return a; }"],
  ["declared state", "@declare let q: i32;"],
  ["declared enum", "@declare enum Q { A }"],
  ["exported state", "@export let q: i32;"],
  ["exported const", "@export const Q: i32 = 1;"],
  ["exported enum", "@export enum Q { A }"],
  ["exported function", "@export function f(): i32 { return 1; }"],
  ["number[] table", "const @Q: number[] = [1, 2];"],
  ["asserted const", "const Q: i32 = 1 as @any;"],
  ["type arguments on a state type", "let q: i32<@number>;"],
  ["type arguments on an array type", "let q: i32<@number>[3];"],
  ["type arguments on a const type", "const Q: i32<@number> = 1;"],
  ["type arguments on a table type", "const Q: i32<@number>[] = [1, 2];"],
  ["type arguments on a parameter type", "function f(a: i32<@any>): i32 { return a; }"],
  ["type arguments on a return type", "function f(a: i32): i32<@any> { return a; }"],
  ["unsigned shift by 0 in a const", "const Q: i32 = 0x9e3779b9 @>>> 0;"],
  ["unsigned shift by 0 in a table", "const Q: i32[] = [1, -1 @>>> 0];"],
  ["unsigned shift by 0 in an enum", "enum Q { A = 1 @>>> 0 }"],
];
const IN_TICK = [
  ["optional index", "x = arr@?.[1];"],
  ["optional index store", "arr@?.[1] = 2;"],
  ["optional index in a grid", "x = grid@?.[1][0];"],
  ["optional const index", "x = T@?.[1];"],
  ["optional call", "x = g@?.(3);"],
  ["optional call statement", "g@?.(3);"],
  ["optional built-in call", "x = min@?.(3, 4);"],
  ["optional draw call", "clear@?.(3);"],
  ["optional enum member", "x = E@?.A;"],
  ["type arguments", "x = g<@i32>(3);"],
  ["type arguments on a built-in", "x = max<@i32>(3, 4);"],
  ["type arguments on a local's type", "let q: i32<@string, 3> = 1; x = q;"],
  ["type arguments on a loop variable's type", "for (let i: i32<@any> = 0; i < 2; i++) { x = i; }"],
  ["type arguments in an assertion", "x = x as i32<@any>;"],
  ["a loop variable of another type", "for (let @i: string = 0; i < 2; i++) { x = i; }"],
  [
    "a second loop variable of another type",
    "for (let i = 0, @j: number = 9; i < j; i++) { x = i; }",
  ],
  ["as any", "x = x as @any;"],
  ["as a union", "x = x as @(i32 | string);"],
  ["as const", "x = 3 as @const;"],
  ["satisfies number", "x = x satisfies @number;"],
  ["old-style assertion", "x = <@any>x;"],
  ["unknown name after break", "switch (x) { case 1: x = 2; break; @zzz = 4; }"],
  ["unsigned shift by 0", "x = (x @>>> 0) % 7;"],
  ["unsigned shift by 0, the second of two", "x = (x ^ (x >>> 14)) @>>> 0;"],
  ["unsigned shift by 0 in code that is never reached", "x = x + 1; return; x = x @>>> 0;"],
  ["unsigned shift by 32", "x = x @>>> 32;"],
  ["unsigned shift by -64", "x = x @>>> -64;"],
  ["unsigned shift by a const 0", "x = x @>>> E.A;"],
  ["unsigned shift by an expression that is 0", "x = x @>>> (abs(E.A) as i32);"],
  ["unsigned shift by a table element that is 0", "x = x @>>> Z[1];"],
  ["unsigned shift by 0 in a case label", "switch (x) { case 5 @>>> 0: x = 1; }"],
  ["compound unsigned shift by 0", "x @>>>= 0;"],
  ["compound unsigned shift by 0 on a local", "let q: i32 = x; q @>>>= 0; x = q;"],
  ["compound unsigned shift by 32 on an element", "arr[x] @>>>= 32;"],
];
const PRELUDE = `let x: i32; let arr: i32[3]; let grid: i32[2][2]; enum E { A }
const T: i32[] = [1, 2]; const Z: i32[] = [7, 0]; function g(a: i32): i32 { return a; }
`;

test("unsupported: syntax that would be ignored is refused where it stands", () => {
  const programs = [
    ...TOP.map(([n, s]) => [n, s.includes("tick") ? s : `${s}\nexport function tick(): void { }`]),
    ...IN_TICK.map(([n, s]) => [n, `export function tick(): void {\n  ${s}\n}`]),
  ];
  for (const [name, marked] of programs) {
    const i = marked.indexOf("@");
    const before = (PRELUDE + marked.slice(0, i)).split("\n");
    const src = PRELUDE + marked.slice(0, i) + marked.slice(i + 1);
    assert.throws(
      () => compile(src),
      (e) => {
        assert.ok(e instanceof CompileError, `${name}: ${e.name}: ${e.message}`);
        assert.deepEqual(
          [e.line, e.column],
          [before.length, before[before.length - 1].length + 1],
          `${name}: ${e.message}`,
        );
        return true;
      },
      name,
    );
  }
});

test("unsupported: the rest of the list in the language reference is refused too", () => {
  for (const s of [
    "x = 1.5;",
    'x = "ab";',
    "x = null;",
    "x = undefined;",
    "x = { a: 1 };",
    "x = [1, 2];",
    "x = (() => 1)();",
    "x = new Foo();",
    "x = this;",
    "x = await x;",
    "x = yield;",
    "x = x ?? 1;",
    "x = (x, 1);",
    "x = x++;",
    "x = x ** x;",
    "x = 2 ** -1;",
    "x = typeof x;",
    "x = void 0;",
    "x = `a`;",
    "x = /a/;",
    "x = 1n;",
    "x = x.length;",
    "arr.length = 1;",
    "arr.push(1);",
    "x = Math.PI;",
    "x = Math.random();",
    "x = Math.sqrt(x);",
    "x = Math.sin(x);",
    "x = Math.max(...arr);",
    "x = nope(1);",
    "x = g(...arr);",
    "x ??= 1;",
    "x = x &&= 1;",
    "x = Boolean(x);",
    "x = x as boolean;",
    "let y: boolean = x;",
    "x **= x;",
    "delete x;",
    "throw x;",
    "try { x = 1; } catch { x = 2; }",
    "for (const k in arr) { x = 1; }",
    "for (var i: i32 = 0; i < 3; i++) { x = i; }",
    "for (const [a] of arr) { x = a; }",
    "var y: i32 = 1;",
    "let y: i32;",
    "let y: number = 1;",
    "let [y] = arr;",
    "using y = x;",
    "function h(): i32 { return 1; }",
    "class C { }",
    "interface I { }",
    "type A = i32;",
    "L: x = 1;",
    "L: { break L; }",
    "with (x) { x = 1; }",
    "debugger;",
  ]) {
    assert.throws(
      () => compile(`${PRELUDE}export function tick(): void { ${s} }`),
      (e) => e instanceof CompileError && e.line === 3 && e.column >= 1,
      s,
    );
  }
  for (const s of [
    'import { a } from "b";',
    "export { x };",
    "interface I { }",
    "type A = i32;",
    "class C { }",
    "namespace N { }",
    "x = 1;",
    "var y: i32;",
    "let y: i32 = 1;",
    "let y: number;",
    "let y: i32[];",
    "function f(a: i32) { }",
    "function f(a: i32 = 1): i32 { return a; }",
    "function f(...a: i32): i32 { return 1; }",
    "function f({ a }: i32): i32 { return 1; }",
    "function f(a: i32): i32;",
    "enum Q { A = 1.5 }",
  ]) {
    assert.throws(
      () => compile(`${PRELUDE}${s}\nexport function tick(): void { }`),
      (e) => e instanceof CompileError && e.line === 3 && e.column >= 1,
      s,
    );
  }
});

test("supported: assertions to i32, `const enum`, `!` on state, unary plus in a const", () => {
  assert.doesNotThrow(() =>
    compile(`
      const enum E { A = 1 }
      const K: i32 = +5 as i32;
      let x!: i32;
      export function tick(): void { x = ((x as i32) satisfies i32)! + <i32>E.A + K; }`),
  );
});

// --- everything shipped ----------------------------------------------------------

function* files(dir, ext) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist", "target", ".git"].includes(e.name)) continue;
    const path = join(dir, e.name);
    if (e.isDirectory()) yield* files(path, ext);
    else if (e.name.endsWith(ext)) yield path;
  }
}

test("supported: every shipped .ts2 file compiles", () => {
  const all = [...files(join(ROOT, "examples"), ".ts2"), ...files(join(ROOT, "packages"), ".ts2")];
  assert.ok(all.length >= 10, `found only ${all.length} .ts2 files`);
  for (const f of all) {
    for (const flatten of [true, false]) {
      assert.doesNotThrow(() => compile(readFileSync(f, "utf8"), { flatten }), f);
    }
  }
});

test("supported: every playground example compiles", async () => {
  const { EXAMPLES } = await import(
    new URL("../../../examples/playground/src/examples.js", import.meta.url)
  );
  assert.ok(EXAMPLES.length > 0);
  for (const ex of EXAMPLES) assert.doesNotThrow(() => compile(ex.source), ex.id ?? ex.label);
});

test("supported: every complete program in the docs compiles", () => {
  const docs = [
    ...files(join(ROOT, "docs"), ".md"),
    ...files(join(ROOT, "examples"), ".md"),
    ...readdirSync(ROOT)
      .filter((f) => /^README.*\.md$/.test(f))
      .map((f) => join(ROOT, f)),
  ];
  let n = 0;
  for (const f of docs) {
    for (const [, code] of readFileSync(f, "utf8").matchAll(
      /```(?:ts|ts2|typescript)\n(.*?)```/gs,
    )) {
      // A whole module, not a fragment or host code.
      if (!/^export function tick\(\)/m.test(code) || /^import /m.test(code)) continue;
      assert.doesNotThrow(() => compile(code), `${f}\n${code}`);
      n++;
    }
  }
  assert.ok(n >= 5, `found only ${n} programs`);
});
