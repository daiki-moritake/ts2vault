// The fixed limits of the VM and the wire format, met at build time.
//
// Each used to surface late or not at all: a module that wrote to the wrong slot,
// one that trapped on every tick, or a plain Error with no source position.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compile, CompileError } from "../src/index.js";
import { Assembler } from "../src/assembler.js";
import { generate } from "../src/codegen.js";
import { compileSource } from "../src/frontend-ts.js";
import { stackNeed } from "../src/limits.js";
import { load, runTick, CODEGENS } from "../fuzz/vm.js";

const rejects = (src, line, reason, opts) =>
  assert.throws(
    () => compile(src, opts),
    (e) => {
      assert.ok(e instanceof CompileError, `${e.name}: ${e.message}`);
      assert.match(e.reason, reason);
      assert.equal(e.line, line, e.message);
      assert.ok(e.column >= 1 && e.frame.startsWith(`${line} | `), e.frame);
      return true;
    },
  );

const arrays = (n) =>
  Array.from({ length: n }, (_, i) => `let a${i}: i32[4096];`).join("\n") + "\n";

test("limits: state beyond 65,535 slots is refused at the declaration that crosses it", () => {
  // 15 full arrays leave 4,095 slots.
  const fits = `${arrays(15)}let r: i32[4094];\nlet y: i32;\nexport function tick(): void { y = 5; }`;
  const c = compile(fits, { flatten: false });
  assert.equal(c.globals.length, 65535);
  const m = load(c);
  assert.equal(m.numGlobals, 65535);
  assert.equal(m.tick(), "ok");
  assert.equal(m.get("y"), 5);

  const over = `${arrays(15)}let r: i32[4095];\nlet y: i32;\nexport function tick(): void { y = 5; }`;
  rejects(over, 17, /'y' brings the total to 65536 slots, and the VM addresses at most 65535/);
  rejects(
    `${arrays(16)}export function tick(): void { a0[0] = 5; }`,
    16,
    /'a15' brings the total to 65536 slots/,
  );
});

test("limits: the assembler refuses a value that does not fit its u16 field", () => {
  const asm = new Assembler(65536, 1, { weave: false, fuse: false });
  assert.throws(() => asm.assemble([{ op: "HALT" }]), /65536 does not fit a u16 field/);
});

const params = (n) => Array.from({ length: n }, (_, i) => `p${i}: i32`).join(", ");

test("limits: a function takes at most 255 parameters", () => {
  const src = (n) =>
    `let x: i32;
function f(${params(n)}): i32 { return p0 + p${n - 1}; }
export function tick(): void { x = f(${Array.from({ length: n }, (_, i) => i).join(", ")}); }`;
  const m = load(compile(src(255)));
  assert.equal(m.tick(), "ok");
  assert.equal(m.get("x"), 254);
  rejects(src(256), 2, /'f' takes 256 parameters; the VM allows at most 255/);
});

const locals = (n) => Array.from({ length: n }, (_, i) => `let v${i}: i32 = ${i};`).join(" ");

// The largest number of locals tick() may declare here: 1,024 slots, less the
// reserve for the obfuscation passes, less the two slots `x + v0` needs.
const MOST_LOCALS = 990;

test("limits: a tick() with as many locals as are accepted never overflows the stack", () => {
  const src = `let x: i32;\nexport function tick(): void { ${locals(MOST_LOCALS)} x = x + v${MOST_LOCALS - 1}; }`;
  for (const opts of CODEGENS) {
    for (let i = 0; i < 10; i++) {
      const m = load(compile(src, opts));
      m.set("x", 1);
      assert.equal(m.tick(), "ok");
      assert.equal(m.get("x"), MOST_LOCALS);
    }
  }
});

test("limits: a tick() that cannot fit the operand stack is refused", () => {
  const src = `let x: i32;\nexport function tick(): void { ${locals(MOST_LOCALS + 1)} x = x + v0; }`;
  for (const opts of CODEGENS) {
    rejects(src, 2, /`tick\(\)` needs 993 operand-stack slots .* at most 992 are available/, opts);
  }
});

test("limits: the stack is counted along calls, and recursion is left to the VM", () => {
  const deep = (n) => `let x: i32;
function f0(a: i32): i32 { ${locals(250)} return a; }
${Array.from({ length: n }, (_, i) => `function f${i + 1}(a: i32): i32 { ${locals(250)} return f${i}(a) + 1; }`).join("\n")}
export function tick(): void { x = f${n}(1); }`;
  const m = load(compile(deep(2)));
  assert.equal(m.tick(), "ok");
  assert.equal(m.get("x"), 3);
  rejects(deep(3), 2, /along tick\(\) -> f3\(\) -> f2\(\) -> f1\(\) -> f0\(\)/);

  const rec = load(
    compile(`let x: i32;
function r(n: i32): i32 { ${locals(100)} if (n <= 0) { return 0; } return r(n - 1) + 1; }
export function tick(): void { x = r(x); }`),
  );
  rec.set("x", 5);
  assert.equal(rec.tick(), "ok");
  rec.set("x", 50);
  assert.equal(rec.tick(), "stack-overflow");
});

test("limits: every kind of expression leaves the counted stack as it found it", () => {
  // A wrong effect of one instruction adds up over a long program, which is then refused
  // or, worse, accepted and overflows. A deep expression after the copies shows both.
  const deep = "x = " + "(y + ".repeat(60) + "1" + ")".repeat(60) + ";";
  const need = (s, copies) => {
    const src = `const T: i32[] = [4, 8, 6]; let x: i32; let y: i32; let a: i32[5];
      function f(v: i32): i32 { return v; }
      export function tick(): void { ${s.repeat(copies)} ${deep} }`;
    return stackNeed(generate(compileSource(src))).slots;
  };
  for (const e of [
    ...["Math.round(x / 7)", "Math.floor(x * y / 7)", "Math.trunc(x / 7)", "Math.floor(x / 8)"],
    ...["Math.max(x, y, 3)", "Math.abs(f(x))", "Math.sign(f(x))", "Math.imul(x, y)"],
    ...["Math.floor(Math.sqrt(x))", "x ** 5", "f(x) ** 0", "mulfp(x, y, 8)", "divfp(x, y, 8)"],
    ...["x ? f(y) : 3", "x && f(y)", "a[x]", "T[x]", "f(x)", "!x", "~x", "-x", "x % 3 == 1"],
  ]) {
    assert.equal(need(`x = ${e};`, 50), need(`x = ${e};`, 2), e);
    assert.equal(need(`a[x] = ${e};`, 50), need(`a[x] = ${e};`, 2), e);
  }
});

const table = (n) => `[${Array.from({ length: n }, (_, i) => (i * 7919) % 100003).join(", ")}]`;

test("limits: code beyond 64 KB names the construct that takes the space", () => {
  rejects(
    `const T: i32[] = ${table(3000)};
let i: i32;
let x: i32;
export function tick(): void {
  i = i + 1;
  x = T[i];
}`,
    6,
    /code too large for u16 jump targets: \d+ bytes, and a module holds at most 65535\. The largest part is the statement at line 6, in tick\(\) \(\d+% of the code\)/,
  );
  const cases = Array.from({ length: 2000 }, (_, i) => `case ${i}: x = ${i * 3}; break;`);
  rejects(
    `let i: i32;
let x: i32;
function look(k: i32): void {
  switch (k) { ${cases.join(" ")} }
}
export function tick(): void { look(i); }`,
    4,
    /the statement at line 4, in look\(\)/,
  );
  // No single statement stands out: the function is named instead.
  const many = Array.from({ length: 4000 }, (_, i) => `x = x * ${i} + i;`);
  rejects(
    `let i: i32;
let x: i32;
export function tick(): void {
  ${many.join("\n  ")}
}`,
    3,
    /The largest part is tick\(\) \(\d+% of the code\)/,
  );
});

const SIZE_SEEDS = Array.from({ length: 40 }, (_, i) => i + 1);
const pinned = (s) => ({ seed: s, layoutSeed: s, flattenSeed: s * 7 + 1, hashSeed: s });

test("limits: whether a program fits does not depend on where a big statement is laid out", () => {
  // Each is about a third to a half of the limit. The arm that ends the tick or
  // the function used to take 3.5 times the bytes in the builds that lay it out
  // last, so about one build in five failed.
  const y = "let b: i32[800]; let x: i32; let y: i32;";
  const programs = {
    "a table read": `const T: i32[] = ${table(600)}; ${y}
      export function tick(): void { y = T[x]; }`,
    "a table read in a function": `const T: i32[] = ${table(600)}; ${y}
      function at(i: i32): i32 { return T[i]; }
      export function tick(): void { y = at(x) + at(y); }`,
    "table reads in several functions": `const T: i32[] = ${table(150)}; ${y}
      function a(i: i32): i32 { return T[i]; } function c(i: i32): i32 { return T[i]; }
      function d(i: i32): i32 { return T[i]; } function e(i: i32): i32 { return T[i]; }
      export function tick(): void { y = a(x) + c(y) + d(x) + e(y); }`,
    "a hash": `${y} export function tick(): void { y = hash(b, 800); }`,
  };
  for (const [name, src] of Object.entries(programs)) {
    const sizes = SIZE_SEEDS.map((s) => compile(src, pinned(s)).report.codeBytes);
    const [least, most] = [Math.min(...sizes), Math.max(...sizes)];
    assert.ok(most < 1.4 * least, `${name}: ${least} to ${most} bytes`);
  }
});

test("limits: weaving and fusion never make a program too large", () => {
  // Outside loops they can take up to four times the bytes, so a program that would
  // grow past half the limit gets less of them. Every program here fits easily without.
  const y = "let b: i32[900]; let x: i32; let y: i32;";
  const programs = {
    "a table read": `const T: i32[] = ${table(900)}; ${y}
      export function tick(): void { y = T[x]; }`,
    "a hash": `${y} export function tick(): void { y = hash(b, 900); }`,
    statements: `${y} export function tick(): void {
      ${Array.from({ length: 160 }, (_, i) => `x = (x * ${i + 3} + y) ^ ${i * 77}; y = y - x;`).join("\n")} }`,
    "a switch": `${y} export function tick(): void { switch (x) {
      ${Array.from({ length: 140 }, (_, i) => `case ${i}: y = ${i * 31}; break;`).join("\n")} } }`,
  };
  const half = 0xffff / 2;
  for (const [name, src] of Object.entries(programs)) {
    for (const flatten of [true, false]) {
      const size = (s, opts) => compile(src, { ...pinned(s), flatten, ...opts }).report.codeBytes;
      for (const s of SIZE_SEEDS.slice(0, 12)) {
        const plain = size(s, { fuseRate: 1 / 16, weaveRate: 1 / 128 });
        const shipped = size(s);
        assert.ok(
          shipped < 1.15 * Math.max(half, plain),
          `${name}, flatten ${flatten}, seed ${s}: ${plain} bytes became ${shipped}`,
        );
      }
    }
  }
});

test("limits: a const array can be iterated whole within one tick", () => {
  // Every length around the runs the loop reads the table in, in order.
  for (const n of [1, 7, 8, 9, 15, 16, 17, 24, 25, 33, 100]) {
    const values = JSON.parse(table(n)).map((v, i) => (i % 3 ? v : -v));
    let want = 0;
    for (const v of values) want = (Math.imul(want, 31) + v) | 0;
    const src = `const T: i32[] = [${values}]; let h: i32; let n: i32;
      export function tick(): void { for (const v of T) { h = h * 31 + v; n++; } }`;
    for (const { trap, state } of runTick(src)) {
      assert.deepEqual([trap, state.h, state.n], ["ok", want, n], `${n} elements`);
    }
  }
  // The steps grow with the length. They grew with its square, so that 200
  // elements passed STEP_LIMIT on every tick.
  const steps = (n) => {
    const src = `const T: i32[] = ${table(n)}; let y: i32;
      export function tick(): void { for (const v of T) { y = y + v; } }`;
    return CODEGENS.map((gen) => {
      const m = load(compile(src, { ...gen, ...pinned(3) }));
      assert.equal(m.tick(), "ok", `${n} elements`);
      return m.lastTickSteps;
    });
  };
  const [short, long] = [steps(100), steps(800)];
  long.forEach((most, i) => assert.ok(most < 16 * short[i], `${short[i]} to ${most} steps`));
});

test("limits: a const array read finds every element, and only those", () => {
  // Every length around the runs a read selects from.
  for (const n of [1, 2, 7, 8, 9, 15, 16, 17, 24, 25, 33, 100]) {
    const values = JSON.parse(table(n)).map((v, i) => (i % 3 ? v : ~v));
    const src = `const T: i32[] = [${values}]; let x: i32; let y: i32;
      export function tick(): void { y = T[x]; }`;
    for (const gen of CODEGENS) {
      const compiled = compile(src, gen);
      const m = load(compiled);
      for (let i = 0; i < n; i++) {
        m.set("x", i);
        assert.deepEqual([m.tick(), m.get("y")], ["ok", values[i]], `element ${i} of ${n}`);
      }
      for (const i of [-1, n, n + 8, -n, 2147483647, -2147483648]) {
        const outside = load(compiled); // a trap ends the use of a VM
        outside.set("x", i);
        assert.equal(outside.tick(), "bad-global", `element ${i} of ${n}`);
      }
    }
  }
});

// Mean steps of a tick over 20 builds of a program with an `n`-element table.
const tableSteps = (n, tick, opts) => {
  const src = `const T: i32[] = ${table(n)}; let x: i32; let y: i32;
    export function tick(): void { ${tick} }`;
  let steps = 0;
  for (const s of SIZE_SEEDS.slice(0, 20)) {
    const m = load(compile(src, { ...opts, ...pinned(s) }));
    m.set("x", n >> 1);
    assert.equal(m.tick(), "ok", `${n} elements`);
    steps += m.lastTickSteps;
  }
  return steps / 20;
};

test("limits: a const array read costs about the same at any length", () => {
  // It took steps in proportion to the length: 256 elements cost 16 times what 8 did in
  // a default build and 28 times with `flatten: false`, and a loop that reads each of
  // 200 passed STEP_LIMIT in most builds.
  for (const gen of CODEGENS) {
    const [short, long] = [8, 256].map((n) => tableSteps(n, "y = T[x];", gen));
    assert.ok(long < 2 * short, `${short} to ${long} steps`);
    tableSteps(800, "for (let i = 0; i < 800; i++) { y = y + T[i]; }", gen);
  }
});

test("limits: the language guide states what a const array costs", () => {
  const loop = (n, body) => `for (let i = 0; i < ${n}; i++) { ${body} }`;
  const reads = [16, 100, 1000].map((n) => {
    const index = `(i * 37 + 5) % ${n}`;
    const [read, rest] = [`T[${index}]`, index].map((v) => tableSteps(n, loop(40, `y += ${v};`)));
    return (read - rest) / 40;
  });
  const outside = [16, 100, 256].map((n) => {
    const [read, rest] = ["y = T[x];", "y = x;"].map((tick) => tableSteps(n, tick));
    return read - rest;
  });
  const perElement = ["for (const v of T) { y += v; }", loop(1000, "y += T[i];")].map(
    (tick) => tableSteps(1000, tick) / 1000,
  );
  for (const [doc, pattern] of [
    [
      "language.en.md",
      /in a loop, (\d+) to (\d+) on average, and outside loops about (\d+),.* about (\d+) instructions per element on average and .* so about 1,000 elements/,
    ],
    [
      "language.md",
      /ループの中では平均 (\d+)〜(\d+) 命令、 ?ループの外では平均約 (\d+) 命令.*1 要素あたり平均で約 (\d+) 命令、.*約 1,000 要素/,
    ],
  ]) {
    const text = readFileSync(new URL(`../../../docs/${doc}`, import.meta.url), "utf8");
    const quoted = text.replace(/\s+/g, " ").match(pattern);
    assert.ok(quoted, `${doc} does not state the cost`);
    const [least, most, once, element] = quoted.slice(1).map(Number);
    for (const steps of reads)
      assert.ok(steps > 0.9 * least && steps < 1.1 * most, `${doc}: a read takes ${steps}`);
    for (const steps of outside)
      assert.ok(Math.abs(steps / once - 1) < 0.2, `${doc}: a read outside loops takes ${steps}`);
    for (const steps of perElement)
      assert.ok(Math.abs(steps / element - 1) < 0.1, `${doc}: an element takes ${steps}`);
  }
});

test("limits: the position is found with the source map turned off too", () => {
  rejects(
    `const T: i32[] = ${table(3000)};\nlet i: i32;\nexport function tick(): void { i = T[i]; }`,
    3,
    /the statement at line 3/,
    { srcMap: false },
  );
});

test("limits: nesting too deep to walk is refused with a position", () => {
  const n = 20000;
  for (const [name, stmt] of [
    ["parentheses", `x = ${"(".repeat(n)}x${")".repeat(n)};`],
    ["unary minus", `x = ${"- ".repeat(n)}x;`],
    ["ternary chain", `x = ${Array.from({ length: n }, (_, i) => `x == ${i} ? 1 : `).join("")}0;`],
    ["sum", `x = x${" + 1".repeat(n)};`],
    ["else-if", Array.from({ length: n }, (_, i) => `if (x == ${i}) { x = 1; }`).join(" else ")],
    [
      "switch",
      `switch (x) { ${Array.from({ length: n }, (_, i) => `case ${i}: x = 1; break;`).join(" ")} }`,
    ],
  ]) {
    assert.throws(
      () => compile(`let x: i32;\nexport function tick(): void {\n  x = 1;\n  ${stmt}\n}`),
      (e) => {
        assert.ok(e instanceof CompileError, `${name}: ${e.name}: ${e.message.slice(0, 200)}`);
        assert.match(e.reason, /nested too deeply|code too large/, name);
        assert.equal(e.line, 4, name);
        return true;
      },
    );
  }
});
