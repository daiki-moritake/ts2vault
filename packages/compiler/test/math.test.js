// `Math.*`, `**` and `.length` in .ts2 (M84).
//
// The promise is that an accepted `Math` call gives the number TypeScript gives. So the
// expected values here come from JavaScript itself, which evaluates the same text, and the
// actual ones from the real VM with both code generators.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compile, CompileError } from "../src/index.js";
import { ROUNDING } from "../src/opcodes.js";
import { foldMulDiv, powI32 } from "../src/i32.js";
import { load, runTick, CODEGENS } from "../fuzz/vm.js";

const INT_MAX = 2147483647;
const INT_MIN = -2147483648;
const EDGES = [
  ...[0, 1, 2, 3, 7, 10, 99, 1000, 9999, 46341, 65536, 12345678, 1 << 30, INT_MAX],
  ...[-1, -2, -3, -8, -15, -100, -46340, -9876543, -INT_MAX, INT_MIN],
];

// Every expression in one program, each in a slot of its own: `values(state)` gives what
// the VM computes for them, once it is the same with both code generators.
function onVm(expressions, { inputs = ["a", "b", "d"], top = "" } = {}) {
  const lines = expressions.map((e, i) => `r${i} = ${e};`);
  const slots = [...inputs, ...expressions.map((_, i) => `r${i}`)];
  const src = `${top}\n${slots.map((s) => `let ${s}: i32;`).join("\n")}
    export function tick(): void {\n${lines.join("\n")}\n}`;
  const modules = CODEGENS.map((gen) => load(compile(src, gen)));
  return (state) => {
    const [flat, structured] = modules.map((m) => {
      for (const [name, v] of Object.entries(state)) m.set(name, v);
      const trap = m.tick();
      return trap === "ok" ? expressions.map((_, i) => m.get(`r${i}`)) : trap;
    });
    assert.deepEqual(flat, structured);
    return flat;
  };
}
// The same expressions as JavaScript, which is TypeScript without its assertions.
const inJs = (expressions, inputs = ["a", "b", "d"]) =>
  new Function(
    ...inputs,
    `return [${expressions.join(", ").replaceAll(" as i32", "")}].map((v) => v | 0);`,
  );

const reasonOf = (src) => {
  try {
    compile(src);
  } catch (e) {
    assert.ok(e instanceof CompileError, `${e.stack}`);
    return e;
  }
  return assert.fail(`it compiles: ${src}`);
};
const PRELUDE = `const KH: i32 = 5; const T: i32[] = [4, 8, 6]; enum E { A = 3 }
let x: i32; let y: i32; let arr: i32[5]; let grid: i32[3][4]; let cube: i32[2][5][6];
function f(v: i32): i32 { y += 1; return v; }
`;
// The error for `statement`, which must point at the `@` in it.
const refusal = (statement) => {
  const at = statement.indexOf("@");
  const e = reasonOf(`${PRELUDE}export function tick(): void {\n${statement.replace("@", "")}\n}`);
  assert.deepEqual([e.line, e.column], [5, at + 1], `${statement}: ${e.reason}`);
  return e.reason;
};

test("Math: a rounded division gives the number TypeScript gives", () => {
  const quotients = ["floor", "ceil", "round", "trunc"].flatMap((f) => [
    `Math.${f}(a / d)`,
    `Math.${f}(a * b / d)`,
    `Math.${f}(a / 8)`,
    `Math.${f}(a / -8)`,
    `Math.${f}(a * 15 / 100)`,
    `Math.${f}(7 / d)`,
    `(Math.${f}(((a) * (b as i32)) / (d)) ^ 5)`,
    `Math.${f}((a / d))`,
    `Math.${f}((a * b / d) as i32)`,
  ]);
  const vm = onVm(quotients);
  const js = inJs(quotients);
  let compared = 0;
  for (const a of EDGES)
    for (const b of EDGES) {
      // From 2^52 on, TypeScript itself rounds the product or misses a half.
      if (Math.abs(a * b) >= 2 ** 52) continue;
      for (const d of EDGES) {
        if (d === 0) continue;
        assert.deepEqual(vm({ a, b, d }), js(a, b, d), `a=${a} b=${b} d=${d}`);
        compared++;
      }
      assert.equal(vm({ a, b, d: 0 }), "div-by-zero");
    }
  assert.ok(compared > 8000, `${compared} compared`);
});

test("Math: a product too large for TypeScript is still divided exactly", () => {
  const vm = onVm(Object.keys(ROUNDING).map((f) => `Math.${f}(a * b / d)`));
  const floor = (n, d) => (n - (((n % d) + d) % d)) / d;
  const large = [INT_MAX, INT_MIN, INT_MAX - 1, -INT_MAX, 2000000011, -1999999973, 1 << 30];
  for (const a of large)
    for (const b of large)
      for (const d of [...large, 3, -3, 2, 1, -1, 10000]) {
        let [n, m] = [BigInt(a) * BigInt(b), BigInt(d)];
        if (m < 0n) [n, m] = [-n, -m];
        const exact = [n / m, floor(n, m), -floor(-n, m), floor(2n * n + m, 2n * m)];
        const expected = exact.map((v) => Number(BigInt.asIntN(32, v)));
        assert.deepEqual(vm({ a, b, d }), expected, `a=${a} b=${b} d=${d}`);
      }
});

test("Math: max, min, abs, sign, imul, pow and sqrt give the number TypeScript gives", () => {
  const expressions = [
    ...["Math.max(a)", "Math.max(a, b)", "Math.max(a, b, d)", "Math.max(b, 3, d, a, -7)"],
    ...["Math.min(a)", "Math.min(a, b)", "Math.min(a, b, d)", "Math.min(b, 3, d, a, -7)"],
    ...["Math.abs(a)", "Math.abs(a >> 3)", "Math.sign(a)", "Math.sign(b & 7)", "Math.sign(-9)"],
    ...[
      "Math.imul(a, b)",
      "Math.imul(a, 0x9e3779b1)",
      "Math.imul(a || 0xffffffff, 3)",
      "Math.max(a || 10, b && 3)",
      "Math.pow(a & 255, 3)",
      "(b & 63) ** 5",
    ],
    ...["Math.floor(Math.sqrt(a & 0x7fffffff))", "Math.trunc(Math.sqrt(b & 0xffff))"],
    ...["Math.floor((Math.sqrt(a & 0x7fffffff)))", "Math.max(-2147483648, a)"],
    ...["Math.max(Math.round(a / 7), Math.ceil(b / 3))", "Math.abs(Math.floor(a / 7))"],
    // Constants around a value that is none.
    ...["Math.abs(Math.round(7 * (a >> 5) / 3))", "Math.max(Math.floor(3 * (a >> 5) / 4), 1)"],
  ];
  const vm = onVm(expressions);
  const js = inJs(expressions);
  for (const a of EDGES)
    for (const b of EDGES) {
      const d = a ^ b;
      assert.deepEqual(vm({ a, b, d }), js(a, b, d), `a=${a} b=${b}`);
    }
});

test("Math: an integer square root is exact around every perfect square", () => {
  const vm = onVm(["Math.floor(Math.sqrt(a))", "isqrt(a)"], { inputs: ["a"] });
  for (let r = 1; r <= 46340; r += r < 200 ? 1 : 997)
    for (const a of [r * r - 1, r * r, r * r + 1])
      assert.deepEqual(vm({ a }), Array(2).fill(Math.floor(Math.sqrt(a))), `${a}`);
  assert.deepEqual(vm({ a: 46340 * 46340 }), [46340, 46340]);
  assert.deepEqual(vm({ a: INT_MAX }), [46340, 46340]);
  // TypeScript gives NaN here, which no i32 can be.
  assert.deepEqual(vm({ a: -4 }), [0, 0]);
});

test("Math: a constant is what the same expression is at run time", () => {
  const samples = [];
  for (const a of [0, 1, -1, 7, -7, 15, -15, 1000, INT_MAX, INT_MIN])
    for (const d of [1, 2, -2, 3, -10, 10000, INT_MAX, INT_MIN])
      samples.push(
        ...["floor", "ceil", "round", "trunc"].map((f) => `Math.${f}(${a} / ${d})`),
        `Math.round(${a} * 1500 / ${d})`,
        `Math.max(${a}, ${d}, 5)`,
      );
  samples.push(
    ...["Math.min(4, -2)", "Math.abs(-9)", "Math.abs(-2147483648)", "Math.sign(-9)"],
    ...["Math.imul(65537, 65537)", "Math.pow(3, 4)", "2 ** 31", "(-3) ** 3", "7 ** 0"],
    ...["Math.floor(Math.sqrt(99))", "Math.floor(Math.sqrt(100))"],
    ...["Math.floor(Math.max(9, 4) * 10 / 4)", "Math.ceil(+(7) / (2 as i32))"],
  );
  const expected = inJs(samples, [])();
  for (const form of [
    // In an initializer, and in a statement, where the peephole pass folds it.
    `const T: i32[] = [${samples.join(", ")}];
     export function tick(): void { for (let i = 0; i < T.length; i++) out[i] = T[i]; }`,
    `export function tick(): void { ${samples.map((s, i) => `out[${i}] = ${s};`).join("\n")} }`,
  ]) {
    for (const { trap, state } of runTick(`let out: i32[${samples.length}];\n${form}`)) {
      assert.equal(trap, "ok");
      for (const [i, s] of samples.entries()) assert.equal(state[`out[${i}]`], expected[i], s);
    }
  }
});

test("Math: an operand that `?:`, && or || skips does not run", () => {
  // The usual guard against a division by zero, and a call that would change y.
  for (const [e, x, inputs] of [
    ["y != 0 ? Math.round(x / y) : 7", 7, { x: 9 }],
    ["y != 0 && Math.ceil(x / y) > 1", 0, { x: 9 }],
    ["y == 0 || Math.floor(x * 3 / y) > 1", 1, { x: 9 }],
    ["x ? 1 : Math.ceil(x / 0)", 1, { x: 9 }],
    ["x > 100 ? Math.ceil(f(6) / 4) : 7", 7, { x: 9 }],
    ["x > 100 ? Math.ceil(x * f(6) / 4) : 7", 7, { x: 9 }],
    ["x > 100 ? Math.ceil(f(6) * x / 4) : 7", 7, { x: 9 }],
    ["+(x > 100 && Math.floor(f(6) / 4))", 0, { x: 9 }],
  ])
    for (const { trap, state } of runTick(
      `${PRELUDE}export function tick(): void { x = ${e}; }`,
      inputs,
    ))
      assert.deepEqual([trap, state.x, state.y], ["ok", x, 0], e);
});

test("Math: arguments are evaluated left to right", () => {
  for (const [e, trace] of [
    ["Math.max(g(1), g(2), g(3))", 123],
    ["Math.min(g(1), g(2), g(3))", 123],
    ["Math.imul(g(1), g(2))", 12],
    ["Math.floor(g(1) * g(2) / g(3))", 123],
    ["Math.round(g(1) / g(3))", 13],
  ]) {
    const src = `let t: i32; let x: i32; function g(v: i32): i32 { t = t * 10 + v; return v; }
      export function tick(): void { x = ${e}; }`;
    for (const { state } of runTick(src)) assert.equal(state.t, trace, e);
  }
});

test("Math: a constant division by zero traps where it stands", () => {
  for (const e of ["Math.ceil(7 / 0)", "Math.round(7 * 3 / 0)", "Math.floor(0 / 0)"])
    for (const { trap } of runTick(`${PRELUDE}export function tick(): void { x = ${e}; }`))
      assert.equal(trap, "div-by-zero", e);
});

test("Math: the compiler's own arithmetic agrees with the VM", () => {
  const vm = onVm(Object.keys(ROUNDING).map((f) => `Math.${f}(a * b / d)`));
  for (const a of EDGES)
    for (const b of [1, -1, 3, 1500, INT_MAX, INT_MIN])
      for (const d of EDGES) {
        const folded = Object.values(ROUNDING).map((mode) => foldMulDiv(a, b, d, mode));
        if (d === 0) assert.ok(folded.every((v) => typeof v !== "number"));
        else assert.deepEqual(folded, vm({ a, b, d }), `a=${a} b=${b} d=${d}`);
      }
});

test("Math: works wherever a constant is needed", () => {
  const src = `
    const HALF: i32 = Math.floor(9 / 2);
    enum Size { Small = Math.min(3, 5), Large = 2 ** 5 }
    enum Own { A = 2, B = Math.pow(2, A), C = Math.max(A, 1) }
    const T: i32[] = [Math.round(7 / 2), HALF, Size.Large];
    let x: i32; let arr: i32[6];
    export function tick(): void {
      switch (x) { case Math.abs(-4): arr[0] = 1; break; default: arr[0] = 2; }
      arr[Math.max(1, 2)] = T[Math.trunc(5 / 2)];
      arr[3] = Size.Small; arr[4] = T[0]; arr[5] = fromfp(x << 9, Math.pow(2, 3));
      arr[1] = Own.B * 10 + Own.C;
    }`;
  for (const { trap, state } of runTick(src, { x: 4 })) {
    assert.equal(trap, "ok");
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5].map((i) => state[`arr[${i}]`]),
      [1, 42, 32, 3, 4, 8],
    );
  }
  assert.match(refusal("x = T[@Math.max(2, 3)];"), /is 3, out of bounds/);
  assert.match(
    reasonOf("const Q: i32 = Math.floor(1 / 0);\nexport function tick(): void {}").reason,
    /division by zero in a constant expression/,
  );
});

test("Math: a fraction that is lost before the rounding is refused where it is lost", () => {
  for (const s of [
    "x = Math.floor(x @/ 2 * 3);",
    "x = Math.floor(x * (y @/ 2));",
    "x = Math.round(x @/ 2 + 1);",
    "x = Math.ceil(x - y @/ 2);",
    "x = Math.floor(x / (y @/ 2));",
    "x = Math.floor((x @/ 2) * y / 3);",
    "x = Math.floor(-(x @/ 2));",
    "x = Math.trunc(+(x @/ 2));",
    "x = Math.floor((x @/ 2) % 3);",
    "x = Math.floor((x @/ 2) ** 2);",
    "x = Math.floor(y ? x @/ 2 : 3);",
    "x = Math.floor(y ? 3 : (x @/ 2) as i32);",
    "x = Math.floor(y && x @/ 2);",
    "x = Math.floor(x @/ 2 || y);",
    "x = Math.floor(Math.max(1, x @/ 2));",
    "x = Math.floor(Math.min(x @/ 2, 9) * 3 / 2);",
    "x = Math.floor(max(1, x @/ 2) * 3 / 1);",
    "x = Math.round(min(x @/ 2, y) * 100 / 3);",
    "x = Math.round(abs(x @/ 2) * 100 / 3);",
    "x = Math.ceil(clamp(x @/ 2, 0, 9) / 3);",
    "x = Math.floor(max3(1, y, x @/ 2) / 3);",
    "x = Math.floor(min3(1, x @/ 2, y) / 3);",
    "x = Math.floor(Math.abs(x @/ 2));",
    "x = Math.floor(Math.pow(x @/ 2, 2));",
    "x = Math.floor(Math.sqrt(x @/ 2));",
  ]) {
    const reason = refusal(s);
    const [, name] = s.match(/Math\.(\w+)/);
    assert.match(reason, new RegExp(`^Math\\.${name}\\(\\) can round a division only as its last`));
  }
  // In a constant too.
  const e = reasonOf("const Q: i32 = Math.floor(7 / 2 * 3);\nexport function tick(): void {}");
  assert.deepEqual([e.line, e.column], [1, 29], e.reason);
});

test("Math: what the error for a lost fraction says to write gives TypeScript's number", () => {
  const small = [-9, -5, -2, -1, 0, 1, 2, 3, 7, 10];
  for (const name of Object.keys(ROUNDING)) {
    const reason = refusal(`x = Math.${name}(x @/ 2 * 3);`);
    // "for <what was meant> write <what to write instead>"
    const advice = [...reason.matchAll(/for ([^:]*?) write (.*?)(?=, for|, and for|$)/g)];
    assert.equal(advice.length, name === "trunc" ? 2 : 3, reason);
    const names = ["a", "b", "c"];
    const vm = onVm(
      advice.map(([, , instead]) => instead),
      { inputs: names },
    );
    const meant = inJs(
      advice.map(([, wanted]) => `Math.${name}(${wanted})`),
      names,
    );
    for (const a of small)
      for (const b of small)
        for (const c of small)
          if (b !== 0) assert.deepEqual(vm({ a, b, c }), meant(a, b, c), `${name} ${a} ${b} ${c}`);
  }
});

test("Math: an operand that is whole in TypeScript too may contain a division", () => {
  const expressions = [
    "Math.floor(((a / 2) | 0) * 3 / 4)",
    "Math.floor(Math.floor(a / 2) * 3 / 4)",
    "Math.round(~(a / 2) / 4)",
    "Math.ceil((a / 2 >> 1) / 3)",
    "Math.floor(Math.imul(a / 2, 3) / 4)",
    "Math.floor((Math.sign(a / 8) + (a / 2 > 3 ? 1 : 0)) / 2)",
    ...["(a / 2) & 6", "(a / 2) ^ 5", "(a / 2) << 1", "(a / 2) >>> 28", "(a / 2 == 7)"].map(
      (e) => `Math.ceil((${e}) / 3)`,
    ),
    ...["a / 8 != 7", "a / 8 < 1", "a / 8 >= 1", "!(a / 8)"].map((e) => `Math.ceil((${e}) / 3)`),
    "Math.floor((a / 8 ? 5 : 4) / 3)",
  ];
  const vm = onVm(expressions, { inputs: ["a"] });
  const js = inJs(expressions, ["a"]);
  for (const a of [0, 8, 9, 13, 1001, -8, -9, -13, -1001, INT_MAX]) {
    // The sign of a fraction that `/` drops: 7 / 8 is 0 here, and that is what `/` means.
    if (Math.abs(a) >= 8) assert.deepEqual(vm({ a }), js(a), `a=${a}`);
  }
  // The argument of a function of the program is an i32, as its declaration says.
  compile(`${PRELUDE}export function tick(): void { x = Math.floor(f(x / 2) * 3 / 4); }`);
});

test("Math: every other member of Math is refused with what to write instead", () => {
  const accepted = [];
  const inherited = ["toString", "valueOf", "constructor", "hasOwnProperty", "__proto__"];
  for (const name of [...Object.getOwnPropertyNames(Math), ...inherited]) {
    const wanted = typeof Math[name] === "function" ? `Math.${name}(3, 2)` : `Math.${name}`;
    let reason = "";
    for (const code of [wanted, `Math.${name}(7 / 2)`]) {
      try {
        compile(`${PRELUDE}export function tick(): void { x = ${code}; }`);
        accepted.push(name);
        reason = "";
        break;
      } catch (e) {
        assert.ok(e instanceof CompileError, e.stack);
        reason = e.reason;
      }
    }
    if (reason)
      assert.match(reason, new RegExp(`\\bMath\\.${name}\\b.*(Write|use|Keep|call it)`, "i"));
  }
  assert.deepEqual(accepted.sort(), [
    "abs",
    "ceil",
    "floor",
    "imul",
    "max",
    "min",
    "pow",
    "round",
    "sign",
    "trunc",
  ]);
});

test("Math: the errors point at the mistake", () => {
  for (const [statement, message] of [
    ["x = @Math.max();", /Math\.max\(\) takes at least 1 argument$/],
    ["x = @Math.abs(1, 2);", /Math\.abs\(\) takes exactly 1 argument$/],
    ["x = @Math.pow(x);", /Math\.pow\(\) takes exactly 2 arguments$/],
    ["x = @Math.imul(x);", /exactly 2 arguments/],
    ["x = Math.floor(@Math.sqrt());", /Math\.sqrt\(\) takes exactly 1 argument/],
    ["x = @Math.sqrt(x);", /Write Math\.floor\(Math\.sqrt\(x\)\), or isqrt\(x\)$/],
    ["x = Math.round(x * @Math.sqrt(y));", /Write Math\.floor\(Math\.sqrt/],
    ["x = @Math.ceil(Math.sqrt(x));", /only be rounded down: write Math\.floor\(Math\.sqrt\(x\)\)/],
    [
      "x = @Math.round(Math.sqrt(x));",
      /only be rounded down: write Math\.floor\(Math\.sqrt\(x\)\)/,
    ],
    ["x = Math.floor(@Math.sqrt(x, 5));", /Math\.sqrt\(\) takes exactly 1 argument/],
    ["x = @Math.hypot(x, y);", /Write isqrt\(x \* x \+ y \* y\)/],
    ["x = Math.floor(@Math.random() * 6);", /"Random numbers" in docs\/language\.en\.md/],
    ["x = @Math.max;", /`Math\.max` is a function: call it/],
    ["x = @Math.sin;", /`Math\.sin\(\)` is not supported/],
    ["x = @Math.sqrt;", /Write Math\.floor\(Math\.sqrt\(x\)\)/],
    ["x = @Math.nope;", /Math has no member 'nope'/],
    ["x = @Math.PI;", /804 is PI with 8 fraction bits, as in mulfp\(x, 804, 8\)/],
    ["x = @Math.E;", /696 is E with 8 fraction bits/],
    ["x = @Math;", /unknown variable 'Math'/],
    ["x = Math@?.max(1, 2);", /optional chaining/],
    ["x = Math.max@?.(1, 2);", /optional chaining/],
    ["x = Math.max<@i32>(1, 2);", /type arguments/],
    ["x = Math.floor(Math.sqrt@?.(x));", /optional chaining/],
    ["x = Math.floor(Math@?.sqrt(x));", /optional chaining/],
    ["x = Math.max(1, @clear(2));", /may only be used as a statement/],
    ["x = @Math.round(y);", /Put the division inside, as in Math\.round\(a \/ b\), or leave/],
    ["x = @Math.floor(Math.max(x, y));", /Math\.floor\(\) has nothing to round here/],
    ["const q = x / 2; y = @Math.ceil(q * 3);", /has already dropped its fraction/],
    ["x = Math.round(x @/ 100 / 12);", /Divide once, as in Math\.round\(a \/ \(b \* c\)\)$/],
    ["x = Math.floor(x * y / @0x80000000);", /Math\.floor\(\) would see -2147483648 instead/],
    ["x = Math.floor(@3000000000 / y);", /3000000000 does not fit in an i32/],
    ["x = Math.max(x, (@0xffffffff));", /Math\.max\(\) would see -1 instead/],
    ["x = Math.min(@0xffffffff, x);", /Math\.min\(\) would see -1 instead/],
    ["x = Math.abs(@0xffffffff);", /Math\.abs\(\) would see -1 instead/],
    // Also where it is only one of the values that the argument can have.
    ["x = Math.floor((x || @0xffffffff) / 2);", /Math\.floor\(\) would see -1 instead/],
    ["x = Math.max(@0xffffffff || x, 1);", /Math\.max\(\) would see -1 instead/],
    ["x = Math.sign(x && @0xff8800ff);", /Math\.sign\(\) would see -7864065 instead/],
    ["x = Math.abs(x > 1 ? @0xffffffff : 2);", /Math\.abs\(\) would see -1 instead/],
    ["x = Math.abs(x > 1 ? 2 : (y || @0xffffffff));", /Math\.abs\(\) would see -1 instead/],
    ["x = Math.sign(@0xffffffff);", /Math\.sign\(\) would see -1 instead/],
    ["x = Math.floor(Math.sqrt(@0xffffffff));", /Math\.sqrt\(\) would see -1/],
    ["x = Math.pow(@0xffffffff, 2);", /Math\.pow\(\) would see -1/],
    ["x = Math.max(@-3000000000, 5);", /^-3000000000 does not .* would see 1294967296 instead/],
    ["x = Math.max(x, @-2147483649);", /would see 2147483647 instead/],
    ["x = Math.sign(@+3000000000);", /would see -1294967296 instead/],
    ["x = Math.floor((@-(3000000000 as i32)) / x);", /would see 1294967296 instead/],
    ["x = Math.max(@- -3000000000, 5);", /would see -1294967296 instead/],
    ["x = Math.max(@...arr);", /go through the array in a loop/],
    [
      "x = Math.abs(@...arr);",
      /`\.\.\.` is not supported; Math\.abs\(\) takes exactly 1 argument$/,
    ],
    ["x = x ** @y;", /the exponent must be a constant/],
    ["x = Math.pow(x, @f(2));", /the exponent must be a constant/],
    ["x = x ** @-1;", /the exponent is -1 here, and .* negative exponent/],
    ["x = x ** @3000000000;", /the exponent is -1294967296 here/],
    ["x **= @y;", /the exponent must be a constant/],
    ["x = @arr.push(1);", /has no methods/],
  ])
    assert.match(refusal(statement), message, statement);
  // One argument too few or too many, for each of them.
  for (const [name, n] of Object.entries({
    ...{ max: 1, min: 1, abs: 1, sign: 1, floor: 1, ceil: 1, round: 1, trunc: 1 },
    ...{ imul: 2, pow: 2 },
  })) {
    const call = (count) => `x = @Math.${name}(${Array(count).fill("x / 2").join(", ")});`;
    const takes = new RegExp(`Math\\.${name}\\(\\) takes (exactly|at least) ${n} argument`);
    assert.match(refusal(call(n - 1)), takes);
    if (name !== "max" && name !== "min") assert.match(refusal(call(n + 1)), takes);
  }

  // The loop that the error for `...` suggests does what the spread would do.
  const [, loop] = refusal("x = Math.max(@...arr);").match(/e\.g\. (for .*)$/);
  const src = `let m: i32; let arr: i32[4]; export function tick(): void { m = arr[0]; ${loop} }`;
  for (const { state } of runTick(src, { "arr[0]": -9, "arr[1]": -3, "arr[2]": -30, "arr[3]": -4 }))
    assert.equal(state.m, -3);
  // The section that the error for Math.random names is there (docs.test.js checks links).
});

test("Math: a program's own `Math` hides the built-in one", () => {
  // The kinds of names, and what a member of each is.
  const run = (src) => runTick(src).map((r) => r.state.x);
  assert.deepEqual(
    run("enum Math { max = 7 }\nlet x: i32; export function tick(): void { x = Math.max; }"),
    [7, 7],
  );
  assert.deepEqual(
    run(`function Math(a: i32): i32 { return a + 1; }
      let x: i32; export function tick(): void { x = Math(4); }`),
    [5, 5],
  );
  for (const [top, body] of [
    ["enum Math { max = 7 }", "x = Math.max(1, 2);"],
    ["let Math: i32;", "x = Math.max(1, 2);"],
    ["const Math: i32 = 1;", "x = Math.max(1, 2);"],
    ["const Math: i32[] = [1];", "x = Math.max(1, 2);"],
    ["function Math(): i32 { return 1; }", "x = Math.max(1, 2);"],
    ["", "const Math: i32 = 1; x = Math.max(1, 2);"],
    ["", "for (let Math = 0; Math < 2; Math++) x = Math.max(1, 2);"],
    ["function g(Math: i32): i32 { return Math.abs(1); }", "x = g(1);"],
    ["enum E { Math, B = Math.max(1, 2) }", "x = E.B;"],
  ])
    reasonOf(`let x: i32;\n${top}\nexport function tick(): void { ${body} }`);
  assert.match(
    reasonOf("let x: i32; export function tick(): void { x = Math.max(1, 2); let Math: i32 = 1; }")
      .reason,
    /temporal dead zone/,
  );
  // A name hides it only where it is visible.
  assert.deepEqual(
    run(`let x: i32; function g(Math: i32): i32 { return Math; }
      export function tick(): void { { const Math: i32 = 1; x = Math; } x += Math.max(g(2), 1); }`),
    [3, 3],
  );
});

test("power: x ** n is repeated multiplication for every n", () => {
  const exponents = [...Array(40).keys(), 63, 64, 100, 255, 1023];
  const vm = onVm(
    exponents.map((n) => `a ** ${n}`),
    { inputs: ["a"] },
  );
  const naive = (a, n) => {
    let r = 1;
    for (let i = 0; i < n; i++) r = Math.imul(r, a);
    return r;
  };
  for (const a of EDGES) {
    const expected = exponents.map((n) => naive(a, n));
    assert.deepEqual(vm({ a }), expected, `a=${a}`);
    assert.deepEqual(
      exponents.map((n) => powI32(a, n)),
      expected,
    );
  }
});

test("power: the base may be anything, and runs once even for ** 0", () => {
  const src = (e) => `${PRELUDE}export function tick(): void { x = ${e}; }`;
  for (const [e, x, y] of [
    ["f(3) ** 2", 9, 1],
    ["f(3) ** 1", 3, 1],
    ["f(3) ** 0", 1, 1],
    ["10 + f(3) ** 0", 11, 1],
    ["10 + f(3) ** 4", 91, 1],
    ["(f(1) + f(2)) ** 3", 27, 2],
    ["2 ** 3 ** 2", 512, 0],
    ["arr[2] ** 0", 1, 0],
    ["Math.pow(f(2), E.A) + KH ** 2", 33, 1],
  ])
    for (const { trap, state } of runTick(src(e))) {
      assert.deepEqual([trap, state.x, state.y], ["ok", x, y], e);
    }
  // A base that traps still traps.
  for (const { trap } of runTick(src("(1 / y) ** 0"))) assert.equal(trap, "div-by-zero");
  for (const { trap } of runTick(src("arr[y - 1] ** 0"))) assert.equal(trap, "bad-global");
});

test("power: **= works on a local, a slot and an element, whose subscript runs once", () => {
  const src = `${PRELUDE}export function tick(): void {
    let v: i32 = 3; v **= 2; arr[0] = v;
    x = 2; x **= KH; arr[1] = x;
    arr[2] = 5; arr[f(2)] **= 3;
    grid[1][2] = -2; grid[f(1)][f(2)] **= 3; x = grid[1][2];
    arr[3] = 7; arr[f(3)] **= 0;
    for (let i = 2; i < 100; i **= 2) arr[4] += i;
  }`;
  for (const { trap, state } of runTick(src)) {
    assert.equal(trap, "ok");
    assert.deepEqual(
      [0, 1, 2, 3, 4].map((i) => state[`arr[${i}]`]),
      [9, 32, 125, 1, 2 + 4 + 16],
    );
    assert.deepEqual([state.x, state.y], [-8, 4]);
  }
});

test("length: the declared size of a state array, of a row, and of a table", () => {
  const src = `
    let a: i32[7]; let g: i32[3][4]; let c: i32[2][5][6]; let r: i32[12]; let n: i32;
    const T: i32[] = [1, 2, 3];
    const LAST: i32 = a.length - 1;
    const CELLS: i32 = g.length * g[0].length;
    enum Size { A = a.length, N = T.length }
    export function tick(): void {
      r[0] = a.length; r[1] = g.length; r[2] = g[2].length; r[3] = g[n].length;
      r[4] = c.length; r[5] = c[1].length; r[6] = c[n][4].length; r[7] = T.length;
      r[8] = LAST; r[9] = CELLS; r[10] = Size.A * 10 + Size.N; r[11] = (a).length;
      r[11] += c[Math.ceil(n / 3)].length - c[1].length;
      for (let i = 0; i < a.length; i++) a[i] = i;
      a[a.length - 1] *= 2;
    }`;
  assert.match(reasonOf(src).reason, /only an array name|`\.` is supported only in/);
  for (const { trap, state } of runTick(src.replace("(a).length", "a.length"), { n: -5 })) {
    assert.equal(trap, "ok");
    assert.deepEqual(
      Array.from({ length: 12 }, (_, i) => state[`r[${i}]`]),
      [7, 3, 4, 4, 2, 5, 6, 3, 6, 12, 73, 7],
    );
    assert.equal(state["a[6]"], 12);
  }
});

test("length: as the element count of hash(), and as a subscript that is checked", () => {
  const src = `let buf: i32[4]; let same: i32;
    export function tick(): void { same = hash(buf, buf.length) == hash("open"); }`;
  const typed = Object.fromEntries([..."open"].map((c, i) => [`buf[${i}]`, c.charCodeAt(0)]));
  for (const { state } of runTick(src, typed)) assert.equal(state.same, 1);
  for (const { state } of runTick(src)) assert.equal(state.same, 0);
  assert.match(refusal("arr[@arr.length] = 1;"), /is 5, out of bounds/);
});

test("length: what has none, and what would be left out, is refused", () => {
  for (const [statement, message] of [
    ["x = @x.length;", /'x' is a state slot here, not an array/],
    ["x = @KH.length;", /'KH' is a const here, not an array/],
    ["x = @f.length;", /'f' is a function here, not an array/],
    ["let q: i32 = 1; x = @q.length;", /'q' is a local i32 here, not an array/],
    ["x = @nope.length;", /unknown array 'nope'/],
    ["x = E.@length;", /enum 'E' has no member 'length'/],
    ["x = @arr[0].length;", /'arr\[0\]' is an i32, not an array/],
    ["x = @grid[0][1].length;", /is an i32, not an array/],
    ["x = @T[0].length;", /is an i32, not an array/],
    ["x = @arr.size;", /'arr' is a state array here, not an enum/],
    ["x = arr@?.length;", /optional chaining/],
    ["x = grid@?.[0].length;", /optional chaining/],
    ["x = grid[@3].length;", /subscript 1 of 'grid' is 3, out of bounds \(valid range is 0\.\.2\)/],
    ["x = grid[@-1].length;", /out of bounds/],
    ["x = grid[@f(1)].length;", /write grid\[0\]\.length/],
    ["x = cube[1][@f(2)].length;", /write cube\[0\]\[0\]\.length/],
    ["x = grid[@1 / y].length;", /write grid\[0\]\.length/],
    ["@arr.length = 2;", /left side of assignment/],
  ])
    assert.match(refusal(statement), message, statement);
  // A local hides an array of the same name.
  assert.match(refusal("{ const arr: i32 = 1; x = @arr.length; }"), /is a local i32 here/);
  // Before its declaration, as for any other name.
  for (const [src, message] of [
    ["const N: i32 = a.length;\nlet a: i32[3];", /'a' is used before its declaration/],
    ["const N: i32 = K.length;\nconst K: i32[] = [1];", /'K' is not a constant yet/],
    ["let a: i32;\nconst N: i32 = a.length;", /'a' is a state slot here, not an array/],
    // The mistake is in the declaration.
    ["let a: i32[];\nconst N: i32 = a.length;", /array 'a' must have a fixed size/],
    ["let a: number[];\nenum E { N = a.length }", /array 'a' must have a fixed size/],
    ["let a: string;\nconst N: i32 = a.length;", /'a' must be typed as i32 or boolean/],
    // A member of the enum hides an array and an enum of its name, wherever it stands.
    [
      "let a: i32[3];\nenum E { a = 1, B = a.length }",
      /'a' is a member of this enum here, not an array/,
    ],
    [
      "let a: i32[3];\nenum E { B = a.length, a }",
      /'a' is a member of this enum here, not an array/,
    ],
    ["const a: i32[] = [1];\nenum E { a = a.length }", /'a' is a member of this enum here/],
    [
      "enum F { X = 7 }\nenum E { F = 1, B = F.X }",
      /'F' is a member of this enum here, not an enum/,
    ],
  ])
    assert.match(reasonOf(`${src}\nexport function tick(): void {}`).reason, message);
});

test("a decimal is refused with the fraction to write for it", () => {
  for (const [statement, hint] of [
    ["x = Math.round(x * @1.1);", "write `* 1.1` as `* 11 / 10`"],
    ["x = @0.08 * x;", "write `* 0.08` as `* 8 / 100`"],
    ["x = x * @.5;", "write `* .5` as `* 5 / 10`"],
    ["x = x / @1.25;", "write `/ 1.25` as `* 100 / 125`"],
  ]) {
    const reason = refusal(statement);
    assert.ok(reason.includes(hint), reason);
    const [, ratio] = reason.match(/ as `(.*?)`/);
    compile(`${PRELUDE}export function tick(): void { x = Math.round(x ${ratio}); }`);
  }
  // It names the function that rounds the product already, if there is one.
  for (const [statement, name] of [
    ["x = Math.floor(x * @1.5);", "floor"],
    ["x = Math.ceil((x * @1.5) as i32);", "ceil"],
    ["x = Math.trunc(-(x * @1.5) + 1);", "trunc"],
    ["x = Math.floor(Math.max(1, x * @1.5));", "floor"],
    ["x = Math.floor(clamp(y ? x * @1.5 : 2, 0, 9) / 2);", "floor"],
    ["x = Math.round(x * @1.5);", "round"],
    ["x = Math.max(1, x * @1.5);", "round"],
    ["x = Math.floor(arr[x * @1.5] / 2);", "round"],
    ["x = Math.floor(f(x * @1.5) / 2);", "round"],
    ["x = x * @1.5 | 0;", "trunc"],
    ["x = Math.floor(~~(x * @1.5) / 2);", "trunc"],
    ["x = Math.floor((x * @1.5 > 3 ? 7 : 5) / 2);", "round"],
  ])
    assert.match(
      refusal(statement),
      new RegExp(`as \`\\* 15 / 10\`, inside Math\\.${name}\\(\\)$`),
    );
  // No fraction fits, or it would not help.
  for (const s of [
    "x = @1.5;",
    "x = x + @1.5;",
    "x = @1.5 / x;",
    "x = x * @0.0;",
    "x = x * @1e-3;",
    "x = x * @21474836.48;",
    "x = x * @0.0000000001;",
  ])
    assert.match(refusal(s), /^only integer literals are allowed \(no floats\)$/);
  assert.match(refusal("x = x * @3.14159265358979;"), /\(no floats\)$/);
});

// The instruction count before the randomized passes.
const ops = (e) => {
  const src = `let a: i32; let b: i32; let x: i32; export function tick(): void { x = ${e}; }`;
  return compile(src, { flatten: false }).report.realOps;
};

test("the new forms cost no more than what they replace", () => {
  assert.equal(ops("Math.max(a, b)"), ops("max(a, b)"));
  assert.equal(ops("Math.max(a, b, 3)"), ops("max3(a, b, 3)"));
  assert.equal(ops("Math.abs(a)"), ops("abs(a)"));
  assert.equal(ops("Math.imul(a, b)"), ops("a * b"));
  assert.equal(ops("Math.trunc(a / b)"), ops("a / b"));
  assert.equal(ops("Math.floor(a / 16)"), ops("a >> 4"));
  assert.equal(ops("Math.floor(a / 1)"), ops("a >> 0"));
  assert.equal(ops("Math.floor(Math.sqrt(a))"), ops("isqrt(a)"));
  assert.ok(ops("a ** 2") <= ops("a * a"));
  assert.equal(ops("Math.pow(a, 9)"), ops("a ** 9"));
  // About 2 log2(n) multiplications.
  assert.ok(ops("a ** 1000") < ops("a") + 40);
  for (const constant of ["Math.round(7 / 2)", "Math.round(9 * 7 / 2)", "2 ** 9", "Math.abs(-3)"])
    assert.equal(ops(constant), ops("3"), constant);
});
