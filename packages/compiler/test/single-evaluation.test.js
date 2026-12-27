// Every operand is evaluated once, in source order, and emitted once.
//
// abs/sign/avg/lerp and the branch-free `?:` read an operand more than once, and
// hash() reads its running value twice in each finalizer round. When the
// lowering copied the operand's CODE, a call inside it ran twice and nesting
// doubled the size at every level. Each program here runs on the real VM with
// both code generators.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compile, CompileError } from "../src/index.js";
import { Reference } from "../fuzz/reference.js";
import { load, runTick, CODEGENS } from "../fuzz/vm.js";

// `next()` counts its calls in `n` and returns a value that depends on the
// count, so both a repeated and a reordered call change the result.
const HEADER = `
  const K: i32[] = [4, -9, 25, 7];
  let n: i32; let x: i32; let g: i32; let arr: i32[4];
  function next(): i32 { n = n + 1; g = g + n; return n * 7 - 20; }
`;

// Every way to put a call inside an operand.
const HIDDEN = [
  "next()",
  "(next() + 1)",
  "mulfp(next(), 3, 1)",
  "mulfp(3, next(), 1)",
  "divfp(next(), 3, 1)",
  "divfp(9, next(), 1)",
  "lerp(1, 90, next(), 4)",
  "K[next() & 3]",
  "arr[next() & 3]",
  "isqrt(next() & 255)",
  "tofp(next(), 2)",
  "min(next(), next())",
  "(next() > 0 ? next() : g)",
  "(g > 0 && next() > 0)",
  "abs(next())",
  "-next()",
  "Math.abs(next())",
  "Math.max(next(), g, next())",
  "Math.floor(next() / 2)",
  "Math.round(next() * next() / 9)",
  "next() ** 3",
];
const MACROS = [
  (e) => `abs(${e})`,
  (e) => `sign(${e})`,
  (e) => `clamp(${e}, g, 9)`,
  (e) => `clamp(g, ${e}, 9)`,
  (e) => `clamp(g, -5, ${e})`,
  (e) => `avg(${e}, g)`,
  (e) => `avg(g, ${e})`,
  (e) => `avg(${e}, next())`,
  (e) => `lerp(${e}, g, 7, 3)`,
  (e) => `lerp(g, ${e}, 7, 3)`,
  (e) => `lerp(g, 50, ${e}, 3)`,
  (e) => `lerp(${e}, ${e}, ${e}, 3)`,
  (e) => `(${e} > 0 ? g + 1 : g - 1)`,
  (e) => `(${e} > 0 ? abs(g + 1) : avg(g, n + 3))`,
  (e) => `abs(sign(${e}) - avg(${e}, g + 1))`,
  (e) => `Math.abs(${e})`,
  (e) => `Math.sign(${e})`,
  (e) => `Math.min(${e}, g, ${e})`,
  (e) => `Math.floor(${e} / 5)`,
  (e) => `Math.ceil(g * ${e} / 5)`,
  (e) => `Math.round(${e} * g / 4)`,
  (e) => `Math.trunc(100 / ${e})`,
  (e) => `Math.round(100 / ${e})`,
  (e) => `Math.floor(Math.sqrt(${e}))`,
  (e) => `(${e}) ** 2`,
  (e) => `Math.pow(${e}, 5)`,
  (e) => `(${e}) ** 0`,
];

test("a call in any operand of any built-in runs once, in source order", () => {
  for (const macro of MACROS) {
    for (const hidden of HIDDEN) {
      const src = `${HEADER} export function tick(): void { x = ${macro(hidden)}; }`;
      const state = { n: 2, g: -3, "arr[0]": 5, "arr[1]": -6, "arr[2]": 70, "arr[3]": 8 };
      const names = compile(src).globals;
      const ref = new Reference(src);
      for (const [k, v] of Object.entries(state)) ref.setSlot(names.indexOf(k), v);
      const trap = ref.tick();
      const expected = Object.fromEntries(ref.snapshot().map((v, i) => [names[i], v]));
      for (const got of runTick(src, state)) {
        assert.deepEqual(got, { trap, state: expected }, macro(hidden));
      }
    }
  }
});

test("abs(mulfp(call)) calls the function once", () => {
  const src = `${HEADER} export function tick(): void { x = abs(mulfp(next(), 1, 0)); }`;
  for (const { state } of runTick(src)) {
    assert.deepEqual([state.n, state.x], [1, 13]);
  }
});

test("the built-ins keep their value over the i32 edges when an operand is not a plain name", () => {
  const src = `
    let a: i32; let b: i32; let t: i32;
    let ab: i32; let si: i32; let av: i32; let le: i32; let te: i32;
    export function tick(): void {
      ab = abs(a + 0 * b); si = sign(a + 0 * b); av = avg(a + 0 * b, b + 0 * a);
      le = lerp(a + 0 * b, b, t, 8);
      te = a < b ? a + 1 : b - 1;
    }`;
  const edges = [0, 1, -1, 2, -2, 7, -8, 2147483647, -2147483648, 2147483646, -2147483647, 65536];
  const modules = CODEGENS.map((o) => load(compile(src, o)));
  for (const a of edges) {
    for (const b of edges) {
      const expected = {
        ab: Math.abs(a) | 0,
        si: Math.sign(a) + 0,
        av: Math.floor((a + b) / 2),
        le: Number(BigInt.asIntN(32, BigInt(a) + ((BigInt((b - a) | 0) * 77n) >> 8n))),
        te: a < b ? (a + 1) | 0 : (b - 1) | 0,
      };
      for (const m of modules) {
        m.set("a", a).set("b", b).set("t", 77);
        assert.equal(m.tick(), "ok");
        for (const [name, v] of Object.entries(expected)) {
          assert.equal(m.get(name), v, `${name} for a=${a}, b=${b}`);
        }
      }
    }
  }
});

// --- code size -----------------------------------------------------------------
// `realOps` is the instruction count before the randomized obfuscation passes, so
// with flattening off it is an exact measure of the lowering.
const ops = (src) => compile(src, { flatten: false }).report.realOps;

test("a ternary chain grows linearly with its arms, and a long one runs", () => {
  const chain = (arms) =>
    `let a: i32; let x: i32; export function tick(): void { x = ${Array.from(
      { length: arms },
      (_, i) => `a == ${i} ? ${i * i + 1} : `,
    ).join("")}-1; }`;
  const sizes = [4, 8, 16, 32].map((n) => ops(chain(n)));
  const perArm = (sizes[1] - sizes[0]) / 4;
  assert.equal((sizes[2] - sizes[1]) / 8, perArm);
  assert.equal((sizes[3] - sizes[2]) / 16, perArm);
  for (const opts of CODEGENS) {
    const m = load(compile(chain(200), opts));
    for (const a of [0, 1, 7, 150, 199, 200, -1]) {
      m.set("a", a);
      assert.equal(m.tick(), "ok");
      assert.equal(m.get("x"), a >= 0 && a < 200 ? a * a + 1 : -1);
    }
  }
});

test("nested built-ins grow linearly with the nesting", () => {
  const nest = (open, close, depth) =>
    `let a: i32; let x: i32; export function tick(): void { x = ${open.repeat(depth)}a - 1${close.repeat(depth)}; }`;
  for (const [open, close] of [
    ["abs(1 - ", ")"],
    ["sign(2 + ", ")"],
    ["avg(3 ^ ", ", a)"],
    ["avg(a, 5 - ", ")"],
    ["lerp(1 + ", ", a, 9, 4)"],
    ["lerp(a, 1 + ", ", 9, 4)"],
    ["(a > 1 ? 4 : 1 + ", ")"],
  ]) {
    const [s4, s8, s16] = [4, 8, 16].map((d) => ops(nest(open, close, d)));
    assert.equal((s16 - s8) / 8, (s8 - s4) / 4, `${open}...${close}: ${s4}, ${s8}, ${s16}`);
    assert.doesNotThrow(() => compile(nest(open, close, 60)));
  }
});

test("hash(buf, N) costs a fixed number of instructions per element", () => {
  const src = (n) =>
    `let b: i32[${n}]; let x: i32; export function tick(): void { x = hash(b, ${n}); }`;
  const [s1, s2, s32, s256] = [1, 2, 32, 256].map((n) => ops(src(n)));
  const per = s2 - s1;
  assert.ok(per <= 8, `${per} instructions per element`);
  assert.equal(s32 - s1, 31 * per);
  assert.equal(s256 - s1, 255 * per);
});

test("two 64-character hash checks fit in a module with room to spare, whatever the seed", () => {
  const src = `let b: i32[64]; let c: i32[64]; let ok: i32;
    export function tick(): void { ok = hash(b, 64) == hash("k") && hash(c, 64) == hash("j"); }`;
  // It took 125 KB while hash() emitted its operand more than once. The filler of a
  // default build varies the size a lot, so the bound is half of what a module can hold.
  for (let s = 1; s <= 20; s++) {
    const seeds = { seed: s, layoutSeed: s * 7919, flattenSeed: s * 104729, hashSeed: s };
    const { codeBytes } = compile(src, seeds).report;
    assert.ok(codeBytes < 0xffff / 2, `seed ${s}: ${codeBytes} bytes`);
  }
});

test("an expression nested beyond what the compiler can walk is a CompileError", () => {
  const deep = `${"-(".repeat(20000)}a${")".repeat(20000)}`;
  assert.throws(
    () => compile(`let a: i32;\nexport function tick(): void {\n  a = 1;\n  a = ${deep};\n}`),
    (e) => e instanceof CompileError && /nested too deeply/.test(e.reason),
  );
});
