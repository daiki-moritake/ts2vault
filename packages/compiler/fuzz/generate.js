// Random `.ts2` program generator for differential fuzzing (M17).
//
// Produces programs inside the subset — ones the compiler accepts and the
// reference interpreter models — with a deliberate bias toward the shapes M16
// was about: && / || / ?: whose skipped side divides or indexes, element stores
// whose subscript or value calls a function, nested loops with labeled jumps,
// and switch fall-through. The point is coverage of the lowerings, not pretty
// code.
//
// Every expression is kept pure OR trap-capable on purpose; the harness runs
// each program and simply checks the two engines agree, trap or not. Seeded, so
// a failing seed replays exactly.

import ts from "typescript";

// True when TypeScript's own parser rejects `src`. The generator can emit
// valid-intent code that hits a TS grammar ambiguity (e.g. `<`/`<<` before
// `(((... >`, read as a type-argument list); such a program is not something
// the compiler could accept either, and is not a miscompile. Callers skip it.
export function tsParseRejects(src) {
  const sf = ts.createSourceFile("m.ts2", src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  return !!(sf.parseDiagnostics && sf.parseDiagnostics.length > 0);
}

// Small deterministic PRNG (mulberry32).
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generate(seed) {
  const rand = rng(seed);
  const pick = (a) => a[(rand() * a.length) | 0];
  const chance = (p) => rand() < p;
  const intLit = () => {
    const r = rand();
    if (r < 0.2) return 0;
    if (r < 0.4) return 1;
    if (r < 0.55) return -1;
    return ((rand() * 2000) | 0) - 1000;
  };

  // --- fixed shape so names always resolve -------------------------------
  const scalars = ["a", "b", "c", "d", "e"];
  const arr1 = { name: "arr", len: 6 };
  const grid = { name: "grid", rows: 3, cols: 4 };
  const consts = { KW: 7, KH: 5 };

  const header = [];
  for (const [k, v] of Object.entries(consts)) header.push(`const ${k}: i32 = ${v};`);
  header.push(`enum Dir { Up, Down = 10, Left, Right }`);
  for (const s of scalars) header.push(`let ${s}: i32;`);
  header.push(`let ${arr1.name}: i32[${arr1.len}];`);
  header.push(`let ${grid.name}: i32[${grid.rows}][${grid.cols}];`);
  header.push(`let out: i32;`);

  // A scalar/const/enum leaf (safe to read anywhere, no trap).
  const leaf = (depth, locals) => {
    const opts = [...scalars, ...locals, String(intLit())];
    if (chance(0.15)) opts.push(pick(Object.keys(consts)));
    if (chance(0.1)) opts.push(pick(["Dir.Up", "Dir.Down", "Dir.Left", "Dir.Right"]));
    return pick(opts);
  };

  // A subscript: either an in-range constant literal, or a dynamic expression
  // (a scalar/local) that MAY be out of range — both engines must bounds-check
  // it the same way. A constant subscript is never out of range: the compiler
  // rejects a constant OOB index at compile time (M16), so generating one would
  // test the compiler's error path, not a miscompile. A dynamic value may trap.
  const subscript = (dim, depth, locals) => {
    if (chance(0.5)) return (rand() * dim) | 0; // in-range constant
    // A genuine runtime value (never a const/literal, which would fold to a
    // constant and be compile-time checked). Scalars and i32 locals qualify.
    const dyn = [...scalars, ...locals.filter((n) => /^v\d+$/.test(n))];
    return pick(dyn);
  };

  // An array read. `arr[i]` or `grid[r][c]`.
  const arrayRead = (depth, locals) => {
    if (chance(0.5)) return `${arr1.name}[${subscript(arr1.len, depth, locals)}]`;
    return `${grid.name}[${subscript(grid.rows, depth, locals)}][${subscript(grid.cols, depth, locals)}]`;
  };

  // A pure-ish expression. May divide (so it can trap on /0) and may index (so
  // it can trap out of range) — exactly the risky shapes.
  const expr = (depth, locals) => {
    if (depth <= 0) return leaf(depth, locals);
    const r = rand();
    if (r < 0.22) return `(${expr(depth - 1, locals)} ${pick(["+", "-", "*"])} ${expr(depth - 1, locals)})`;
    if (r < 0.34) return `(${expr(depth - 1, locals)} ${pick(["/", "%"])} ${expr(depth - 1, locals)})`;
    if (r < 0.4) return `(${expr(depth - 1, locals)} ${pick(["&", "|", "^"])} ${expr(depth - 1, locals)})`;
    // Shift operators: keep the right operand a LEAF. A parenthesized shift
    // operand that leads with `(...` and contains `>` makes TypeScript's parser
    // treat `<<(` as a type-argument list and reject valid code — a TS parsing
    // quirk, not a ts2vault limit. A small literal/scalar shift amount is also
    // the realistic shape.
    if (r < 0.46) return `(${expr(depth - 1, locals)} ${pick(["<<", ">>", ">>>"])} ${leaf(depth - 1, locals)})`;
    if (r < 0.6) {
      // Short-circuit: bias the right side toward something that can trap.
      const risky = chance(0.5) ? `(100 / ${expr(depth - 1, locals)})` : arrayRead(depth - 1, locals);
      return `(${cmp(depth - 1, locals)} ${pick(["&&", "||"])} ${risky} ${pick(["<", ">", "=="])} 0)`;
    }
    if (r < 0.72) {
      // Lazy ?: whose arms can trap or call a function.
      const t = chance(0.5) ? `(50 / ${expr(depth - 1, locals)})` : `f(${expr(depth - 1, locals)})`;
      const f = chance(0.5) ? arrayRead(depth - 1, locals) : expr(depth - 1, locals);
      return `(${cmp(depth - 1, locals)} ? ${t} : ${f})`;
    }
    if (r < 0.8) return `f(${expr(depth - 1, locals)})`;
    if (r < 0.86) return `g(${expr(depth - 1, locals)}, ${expr(depth - 1, locals)})`;
    if (r < 0.92) return pick(["min", "max"]) + `(${expr(depth - 1, locals)}, ${expr(depth - 1, locals)})`;
    if (r < 0.96) return pick(["min3", "max3"]) + `(${expr(depth - 1, locals)}, ${expr(depth - 1, locals)}, ${expr(depth - 1, locals)})`;
    if (r < 0.98) return arrayRead(depth - 1, locals);
    return pick(["-", "~", "!"]) + `(${expr(depth - 1, locals)})`;
  };

  const cmp = (depth, locals) =>
    `(${expr(depth, locals)} ${pick(["<", "<=", ">", ">=", "==", "!="])} ${expr(depth, locals)})`;

  // --- statements ---------------------------------------------------------
  let idSeq = 0;
  const freshLocal = () => `v${idSeq++}`;
  const freshLabel = () => `L${idSeq++}`;
  // Names (unique across the program) declared `const`, so never an assignment
  // target. Scalars and `let` locals are always assignable.
  const constLocals = new Set();

  const assignTarget = (locals) => {
    const writable = locals.filter((n) => !constLocals.has(n));
    const r = rand();
    if (r < 0.5 || writable.length === 0) return pick(scalars);
    if (r < 0.75) return pick(writable);
    if (r < 0.88) return `${arr1.name}[${chance(0.5) ? (rand() * arr1.len) | 0 : pick(scalars)}]`;
    return `${grid.name}[${(rand() * grid.rows) | 0}][${chance(0.5) ? (rand() * grid.cols) | 0 : pick(scalars)}]`;
  };

  const stmt = (depth, locals, loops) => {
    const r = rand();
    if (depth > 0 && r < 0.12) {
      // if / else
      const a = block(depth - 1, locals, loops);
      if (chance(0.5)) return `if (${cmp(2, locals)}) ${a} else ${block(depth - 1, locals, loops)}`;
      return `if (${cmp(2, locals)}) ${a}`;
    }
    if (depth > 0 && r < 0.26) {
      // a bounded loop (while / for / do), sometimes labeled. A label must sit
      // directly on the loop (the subset rejects a label on a block), so the
      // while/do counter is declared in the surrounding block, not wrapped
      // around the labeled loop.
      const label = chance(0.35) ? freshLabel() : null;
      const lp = label ? [...loops, label] : loops;
      const body = block(depth - 1, locals, lp.concat(["@"]));
      const pre = label ? `${label}: ` : "";
      const kind = pick(["while", "for", "do"]);
      const iv = freshLocal();
      const n = 2 + ((rand() * 4) | 0);
      // while/do: the counter is a sibling declaration in THIS block, so it is
      // in scope for later siblings too — record it. for: the counter is
      // loop-scoped, so it must not leak to siblings.
      if (kind === "while") { locals.push(iv); return `let ${iv}: i32 = 0; ${pre}while (${iv} < ${n}) { ${iv}++; ${body} }`; }
      if (kind === "do") { locals.push(iv); return `let ${iv}: i32 = 0; ${pre}do { ${iv}++; ${body} } while (${iv} < ${n});`; }
      return `${pre}for (let ${iv}: i32 = 0; ${iv} < ${n}; ${iv}++) ${body}`;
    }
    if (depth > 0 && r < 0.32) {
      // for-of over an array
      const label = chance(0.3) ? freshLabel() : null;
      const lp = label ? [...loops, label] : loops;
      const x = freshLocal();
      const body = block(depth - 1, [...locals, x], lp.concat(["@"]));
      const pre = label ? `${label}: ` : "";
      // `let`, not `const`: the body may assign to the element (a local copy),
      // which both engines handle the same way; a `const` element could not be
      // assigned (compile error). The `const` for-of path is not interesting
      // here — a local-`const` statement already covers const assignability.
      return `${pre}for (let ${x} of ${chance(0.5) ? arr1.name : grid.name}) ${body}`;
    }
    if (depth > 0 && r < 0.4) {
      // switch with fall-through
      const sv = pick(scalars);
      const parts = [];
      for (let k = 0; k < 2 + ((rand() * 3) | 0); k++) {
        const empty = chance(0.4);
        parts.push(`case ${k}:${empty ? "" : ` ${line(locals, loops)} break;`}`);
      }
      parts.push(`default: ${line(locals, loops)}`);
      return `switch (${sv}) { ${parts.join(" ")} }`;
    }
    if (r < 0.5) {
      const x = freshLocal();
      const kw = chance(0.3) ? "const" : "let";
      const init = expr(2, locals);
      locals.push(x);
      if (kw === "const") constLocals.add(x);
      return `${kw} ${x}: i32 = ${init};`;
    }
    if (loops.includes("@") && r < 0.56) {
      // break / continue, sometimes to an enclosing label
      const labels = loops.filter((l) => l !== "@");
      const lbl = labels.length && chance(0.4) ? " " + pick(labels) : "";
      return `${pick(["break", "continue"])}${lbl};`;
    }
    if (r < 0.62) {
      const d = pick(["clear(0)", `rect(a, b, KW, KH, c)`, `number(a, b, out, d)`]);
      return d + ";";
    }
    if (r < 0.7) return `${pick(["f", "noop"])}(${expr(2, locals)});`;
    return line(locals, loops);
  };

  // A single assignment / inc-dec statement.
  const line = (locals, loops) => {
    const r = rand();
    const target = assignTarget(locals);
    if (r < 0.2) return `${target}${pick(["++", "--"])};`;
    if (r < 0.5) {
      const op = pick(["+=", "-=", "*=", "&=", "|=", "^=", "<<=", ">>="]);
      return `${target} ${op} ${expr(2, locals)};`;
    }
    return `${target} = ${expr(3, locals)};`;
  };

  const block = (depth, locals, loops) => {
    const inner = [...locals];
    const n = 1 + ((rand() * 3) | 0);
    const body = [];
    for (let i = 0; i < n; i++) body.push(stmt(depth, inner, loops));
    return `{ ${body.join(" ")} }`;
  };

  // --- assemble -----------------------------------------------------------
  const fns = [
    `function f(x: i32): i32 { return (x & 1023) - 512; }`,
    `function g(x: i32, y: i32): i32 { return x - y; }`,
    `function noop(x: i32): void { out = out ^ x; }`,
  ];

  const bodyLines = [];
  const bn = 4 + ((rand() * 6) | 0);
  for (let i = 0; i < bn; i++) bodyLines.push(stmt(3, [], []));
  const tick = `export function tick(): void {\n  ${bodyLines.join("\n  ")}\n}`;

  return [...header, "", ...fns, "", tick].join("\n");
}
