// `x >>> 0` reads a number as unsigned in TypeScript and would do nothing in .ts2, so it is
// refused (unsupported.test.js has the forms). Here: what the message and the language guide
// tell people to write instead does what they say, on the real VM.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compile, CompileError } from "../src/index.js";
import { load, runTick, CODEGENS } from "../fuzz/vm.js";
import { parsePage } from "../../../scripts/quickstart/page.mjs";

const page = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const GUIDES = ["docs/language.md", "docs/language.en.md"];

const EDGES = [0, 1, 2, 7, 9, 10, 65535, 65536, 0x3fffffff, 0x40000000, 2147483647].flatMap((v) => [
  v,
  ~v,
]);
// Fixed numbers from all over the i32 range.
const NUMBERS = [...EDGES, ...Array.from({ length: 100 }, (_, i) => Math.imul(i + 1, 0x9e3779b1))];

const messageOf = (source) => {
  try {
    compile(source);
  } catch (e) {
    assert.ok(e instanceof CompileError, `${e.name}: ${e.message}`);
    return e.reason;
  }
  return "it compiles";
};
const shifting = (statement) =>
  `const N: i32 = 0; let x: i32; export function tick(): void { ${statement} }`;

test("unsigned shift: the message names the shift, and a chapter that exists", () => {
  assert.match(messageOf(shifting("x = x >>> 0;")), /^`>>> 0` makes a number unsigned in Type/);
  assert.match(messageOf(shifting("x = x >>> N;")), /^`>>> 0` makes a number unsigned in Type/);
  assert.match(messageOf(shifting("x >>>= 0;")), /^`>>>= 0` makes a number unsigned in Type/);
  const by32 = messageOf(shifting("x = x >>> 32;"));
  assert.match(by32, /^`>>> 32` is the same as `>>> 0`: it makes a number unsigned in TypeS/);
  const [, chapter, path] = by32.match(/see "(.+)" in (docs\/[\w.]+)$/);
  assert.ok(page(path).includes(`\n### ${chapter}\n`), `${path} has no chapter "${chapter}"`);
});

test("unsigned shift: the shifts that mean the same as in TypeScript stay", () => {
  const src = `enum Flag { A = 1 << 0, B = 1 << 1 }
    const N: i32 = 0; let x: i32; let n: i32; let out: i32[10];
    export function tick(): void {
      out[0] = x << 0; out[1] = x >> 0; out[2] = x << 32; out[3] = x >> 32; out[4] = x >>> 33;
      out[5] = x >>> 31; out[6] = x; out[6] >>= 0; out[7] = x >>> n; out[8] = Flag.A | Flag.B;
      { const N: i32 = n; out[9] = x >>> N; } // not the constant of that name
    }`;
  for (const x of EDGES)
    for (const n of [1, 13, 45]) {
      const want = [x, x, x, x, (x >>> 1) | 0, x >>> 31, x, (x >>> n) | 0, 3, (x >>> n) | 0];
      for (const { trap, state } of runTick(src, { x, n })) {
        const got = want.map((_, i) => state[`out[${i}]`]);
        assert.deepEqual([trap, ...got], ["ok", ...want], `x = ${x}, n = ${n}`);
      }
    }
});

test("unsigned shift: `& 0x7fffffff` keeps a remainder in range, as the message says", () => {
  const [advice] = messageOf(shifting("x = x >>> 0;")).match(/\(x & 0x7fffffff\) % n/);
  const src = `let x: i32; let n: i32; let y: i32; export function tick(): void { y = ${advice}; }`;
  for (const gen of CODEGENS) {
    const m = load(compile(src, gen));
    for (const n of [1, 2, 3, 7, 52, 1000, 2147483647])
      for (const x of NUMBERS) {
        m.set("x", x);
        m.set("n", n);
        assert.equal(m.tick(), "ok");
        const y = m.get("y");
        assert.ok(y >= 0 && y < n, `x = ${x}, n = ${n}: ${y}`);
        if (x >= 0) assert.equal(y, x % n);
      }
  }
});

test("unsigned shift: the guide's replacements give what TypeScript gives", () => {
  for (const path of GUIDES) {
    // | `TypeScript` | `.ts2` | note |, the note with the range of n where there is one.
    const rows = [...page(path).matchAll(/^\| `(.*>>> 0.*)` \| `(.*)` \| (.*) \|$/gm)];
    assert.equal(rows.length, 4, path);
    for (const [, typescript, ts2, note] of rows) {
      const wanted = new Function("x", "h", "a", "b", "n", `return Number(${typescript}) | 0;`);
      const range = note.match(/`n` .*?([\d,]+)\D+([\d,]+)/);
      const [least, most] = range ? range.slice(1).map((v) => +v.replaceAll(",", "")) : [1, 1];
      const ns = [least, least + 1, 7, 100, most - 1, most].filter((n) => n >= least && n <= most);
      const src = `let x: i32; let h: i32; let a: i32; let b: i32; let n: i32; let y: i32;
        export function tick(): void { y = ${ts2}; }`;
      for (const gen of CODEGENS) {
        const m = load(compile(src, gen));
        for (const n of ns)
          NUMBERS.forEach((v, i) => {
            const w = NUMBERS[(i * 7 + 3) % NUMBERS.length];
            const input = { x: v, h: w, a: v, b: w, n };
            for (const [name, value] of Object.entries(input)) m.set(name, value);
            assert.equal(m.tick(), "ok");
            const want = wanted(...Object.values(input));
            assert.equal(m.get("y"), want, `${path}: ${ts2} with ${JSON.stringify(input)}`);
          });
      }
    }
  }
});

// The usual mulberry32 in TypeScript, down to the 32 bits it turns into a fraction.
const mulberry32 = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return (t ^ (t >>> 14)) >>> 0;
};

test("random numbers: the guide's generator draws TypeScript's numbers, evenly", () => {
  for (const path of GUIDES) {
    const code = parsePage(page(path), path).find((b) => /function random\(/.test(b.code)).code;
    const draw = `${code} let n: i32; let y: i32; export function tick(): void { y = random(n); }`;
    for (const gen of CODEGENS) {
      const m = load(compile(draw, gen));
      for (const seed of [0, 1, -5, 2147483647, -2147483648])
        for (const n of [1, 6, 1000, 2147483647]) {
          const next = mulberry32(seed);
          m.set("seed", seed);
          m.set("n", n);
          for (let k = 0; k < 20; k++) {
            assert.equal(m.tick(), "ok");
            assert.equal(m.get("y"), (next() & 0x7fffffff) % n, `seed ${seed}, n ${n}`);
          }
        }
      const faces = new Array(6).fill(0);
      m.set("seed", 1);
      m.set("n", 6);
      for (let k = 0; k < 6000; k++) {
        m.tick();
        faces[m.get("y")]++;
      }
      assert.ok(Math.min(...faces) > 900 && Math.max(...faces) < 1100, `${faces}`);
    }
  }
});

test("random numbers: a shuffle written with the generator never leaves the deck", () => {
  // With `return x >>> 0` in it, the generator compiled, and the first negative number
  // trapped as an index.
  const code = parsePage(page(GUIDES[1]), GUIDES[1]).find((b) => /function random\(/.test(b.code));
  const shuffle = (random) => `${random} let deck: i32[52];
    export function tick(): void {
      for (let i = 0; i < 52; i++) { deck[i] = i; }
      for (let i = 51; i > 0; i--) {
        const j = random(i + 1); const t = deck[i]; deck[i] = deck[j]; deck[j] = t;
      }
    }`;
  const sorted = Array.from({ length: 52 }, (_, i) => i);
  const m = load(compile(shuffle(code.code)));
  for (let seed = -100; seed < 100; seed++) {
    m.set("seed", seed);
    assert.equal(m.tick(), "ok", `seed ${seed}`);
    const deck = sorted.map((i) => m.get(`deck[${i}]`));
    assert.notDeepEqual(deck, sorted);
    assert.deepEqual(
      deck.sort((a, b) => a - b),
      sorted,
    );
  }
  assert.match(messageOf(shuffle(code.code.replace("& 0x7fffffff", ">>> 0"))), /^`>>> 0` makes/);
});
