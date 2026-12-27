// Random `.ts2` program generator for differential fuzzing (M17, M18).
//
// Produces programs inside the subset — ones the compiler accepts and the
// reference interpreter models — biased toward the shapes the compiler
// rewrites most:
//   - && / || / ?: whose skipped side divides, indexes or calls (M16);
//   - element stores whose subscript or value can trap or call (M16, M17);
//   - lexical scoping (M18): names reused across sibling blocks and loops,
//     locals shadowing globals / consts / outer locals, params shadowing
//     globals;
//   - user functions (M18): params, locals, early `return` from inside loops
//     and switches, void functions with side effects, calls in a DAG plus
//     bounded recursion, direct and mutual — each function is flattened on its own;
//   - calls anywhere inside the operands of the built-ins that read an operand
//     more than once (abs, sign, clamp, avg, lerp), directly or hidden in
//     another built-in, and long `?:` chains and hashes, whose code must grow
//     with their length and not faster;
//   - `&&`, `||`, `&&=` and `||=` for the value of an operand that is any number (M85);
//   - booleans: state, arrays, tables, locals, parameters and results, which may be read
//     as numbers and are only given booleans (M85);
//   - `Math.*`, above all a division inside a rounding function, whose fraction and wide
//     product must reach the rounding (M84);
//   - switch: any statement in a clause, switches directly inside a clause,
//     `default` in any position with or without a way out, repeated labels,
//     clauses that leave through every branch of an `if` or a nested switch;
//   - nested and labeled loops, for-of over 1-D/2-D/3-D arrays and const arrays.
//
// The generator tracks scope like TS does so every program is valid TS: a name
// is only read where it is visible and not in its temporal dead zone, and only
// assigned where its visible binding is writable. Seeded, so a failing seed
// replays exactly.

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
    if (r < 0.2) return "0";
    if (r < 0.4) return "1";
    if (r < 0.5) return "-1";
    if (r < 0.56) return pick(["0xFF", "0x10", "0b101", "0b1_0000", "1_000"]);
    if (r < 0.6) return pick(["'A'", "'0'", "' '"]);
    // i32 edges (M20): wraparound in + - * and folding, INT_MIN / -1, shift
    // counts at and past 31, u32 literals that wrap to negative bit patterns.
    if (r < 0.67) {
      return pick([
        "2147483647",
        "-2147483648",
        "0x7FFFFFFF",
        "0x80000000",
        "0xFFFFFFFF",
        "65536",
        "-65536",
        "31",
        "32",
        "33",
      ]);
    }
    return String(((rand() * 2000) | 0) - 1000);
  };
  // `x >>> 0` is refused, and so is every other literal amount that leaves the bits
  // where they are.
  const shiftsByZero = (amount) => {
    const char = amount.match(/^'(.)'$/);
    return (char ? char[1].charCodeAt(0) : Number(amount.replaceAll("_", ""))) % 32 === 0;
  };

  // --- fixed module shape ---------------------------------------------------
  const scalars = ["a", "b", "c", "d", "e"];
  const constNames = ["KW", "KH"];
  const arrays = [
    { name: "arr", dims: [6] },
    { name: "grid", dims: [3, 4] },
    { name: "cube", dims: [2, 2, 3] },
  ];
  const boolScalars = ["on", "off"];
  const boolArrays = [
    { name: "flags", dims: [5] },
    { name: "walls", dims: [2, 4] },
  ];

  // Literals for hash(): ASCII, Latin-1, Japanese, a surrogate pair, a NUL.
  const HASH_LITERALS = ["", "W", "OPEN", "caf\u00e9", "合言葉", "鍵🔑", "a\0b"];

  // Names a block may (re)declare at its top: reused across siblings, and
  // shadowing globals (`a`, `b`, `on`) and a const (`KW`) as well as outer locals. A
  // name may be a number in one block and a boolean in the next.
  const BLOCK_POOL = ["p", "q", "r", "a", "b", "on", "KW"];
  // Loop variable names, reused by sequential loops and shadowed by nested
  // ones. Never assigned by generated code, so every loop terminates.
  const LOOP_POOL = ["i", "j"];
  // Parameter names (may shadow the globals `a` and `c`).
  const PARAM_POOL = ["x", "y", "a", "c"];

  // --- scope model ------------------------------------------------------------
  // env = { vars: [{ name, ro, bool }] innermost last, tdz: Set, fn, loopDepth,
  //         labels, inSwitch, risky }
  //   ro  — not assignable here (a `const` local, a loop variable)
  //   bool — a boolean: to be given nothing but booleans
  //   tdz — names declared later in the current block: must not be referenced
  //   fn  — the enclosing user function's info, or null in tick()
  //   inSwitch — a plain `break` here ends a switch, not a loop
  const binding = (env, name) => {
    for (let i = env.vars.length - 1; i >= 0; i--)
      if (env.vars[i].name === name) return env.vars[i];
    return null;
  };
  const readable = (env) => {
    const names = new Set([...scalars, ...boolScalars, ...env.vars.map((v) => v.name)]);
    for (const k of constNames) names.add(k);
    for (const n of env.tdz) names.delete(n);
    return [...names];
  };
  // The names that can be given a number, or a boolean when `bool` is set.
  const writable = (env, bool = false) => {
    const globals = bool ? boolScalars : scalars;
    return [...new Set([...globals, ...env.vars.map((v) => v.name)])].filter((n) => {
      if (env.tdz.has(n)) return false;
      const b = binding(env, n);
      return b ? !b.ro && !!b.bool === bool : globals.includes(n);
    });
  };
  const readableBools = (env) =>
    [...new Set([...boolScalars, ...env.vars.map((v) => v.name)])].filter((n) => {
      if (env.tdz.has(n)) return false;
      const b = binding(env, n);
      return b ? !!b.bool : boolScalars.includes(n);
    });
  // A visible name that holds a runtime value (never a compile-time constant):
  // safe as a dynamic subscript. A const name shadowed by a local qualifies.
  const runtimeNames = (env) =>
    readable(env).filter((n) => !constNames.includes(n) || binding(env, n));

  let freshSeq = 0;
  const fresh = () => `v${freshSeq++}`;
  let labelSeq = 0;
  const freshLabel = () => `L${labelSeq++}`;

  // --- functions ----------------------------------------------------------------
  // Fixed helpers plus 1..3 generated ones. Generated function k may call only
  // functions declared before it (a DAG), so calls always terminate; `rec` and
  // the pair `ping`/`pong` recurse, depth-bounded by their own guards.
  const fixedFns = [
    `function f(x: i32): i32 { return (x & 1023) - 512; }`,
    `function g(x: i32, y: i32): i32 { return x - y; }`,
    `function noop(x: i32): void { out = out ^ x; }`,
    `function rec(n: i32, acc: i32): i32 { if (n <= 0 || n > 8) { return acc; } return rec(n - 1, (acc * 3 + n) & 0xFFFF); }`,
    // Two that call each other, the first of them a function declared below it.
    `function ping(n: i32, acc: i32): i32 { return n <= 0 || n > 8 ? acc : pong(n - 1, acc ^ n) - 1; }`,
    `function odd(x: i32): boolean { return (x & 1) != 0; }`,
    `function either(p: boolean, x: i32): i32 { return p ? x : -x; }`,
    `function pong(n: i32, acc: i32): i32 { if (n > 0) { return ping(n - 1, acc * 5); } return acc + 1; }`,
  ];
  const RECURSIVE = ["rec", "ping"];
  const userFns = []; // { name, params: { name, bool }[], isVoid, bool }

  const callableI32 = (env) =>
    userFns.filter((u) => !u.isVoid && (!env.fn || u.index < env.fn.index));
  // A call of the generated function `u`, its arguments made by `number` and `bool`.
  const callOf = (u, number, bool) =>
    `${u.name}(${u.params.map((p) => (p.bool ? bool() : number())).join(", ")})`;
  const callableVoid = (env) =>
    userFns.filter((u) => u.isVoid && (!env.fn || u.index < env.fn.index));

  // About 30% of programs are `risky`: bare divisors and out-of-range
  // subscripts, to exercise trap and recovery. The rest are `safe` — every
  // divisor forced non-zero, every subscript in range — so they survive all
  // their ticks and their evolving state and draw output are compared, not
  // just "both trapped at tick entry" (before M20, ~80% of programs trapped on
  // tick 0 without the harness's nudges, and only ~32% of compared ticks
  // completed with them). Safe programs still compile the lazy
  // `?:` / real short-circuit lowering: a `(x | 1)` divisor and a masked
  // subscript are still mayTrapOrEffect, so those paths run every tick.
  const programRisky = chance(0.3);

  // A value that may be a boolean or a number, as `(on && n)` is, is refused where a number
  // belongs; `+` makes a number of it. Here for any choice between values that has
  // something boolean in it.
  const asNumber = (text, env) => {
    if (!/&&|\|\||\?/.test(text)) return text;
    const names = [...readableBools(env), ...boolArrays.map((b) => b.name), "BITS", "YES", "odd"];
    names.push("true", "false", ...userFns.filter((u) => u.bool).map((u) => u.name));
    return new RegExp(`[<>!]|==|\\b(${names.join("|")})\\b`).test(text)
      ? `+(${text.includes("'") ? `(${text}) | 0` : text})`
      : text;
  };
  const number = (depth, env) => asNumber(expr(depth, env), env);

  // --- expressions --------------------------------------------------------------
  const leaf = (env) => {
    const r = rand();
    const names = readable(env);
    if (r < 0.35) return intLit();
    return pick(names);
  };

  // A subscript for a dimension of size `dim`. `nested` (a subscript inside a
  // subscript) keeps it from nesting further.
  const subscript = (dim, env, nested = false) => {
    const mask = dim >= 16 ? 15 : dim >= 4 ? 3 : 1;
    const r = rand();
    if (r < 0.45) return String((rand() * dim) | 0); // in-range constant
    // A masked runtime value: always in range, still bounds-checked at run time.
    if (r < 0.84 || nested) return `(${pick(runtimeNames(env))} & ${mask})`;
    // A masked subscript that calls, divides or reads another element: its
    // side effects and traps must happen in TS order, exactly once (M16, M17).
    if (r < 0.94) return `(${riskySubscript(env)} & ${mask})`;
    // A raw runtime value: may be out of range, and both engines must trap
    // alike. Safe programs never emit it: they must survive every tick (M20).
    if (!env.risky) return `(${pick(runtimeNames(env))} & ${mask})`;
    return pick(runtimeNames(env));
  };

  const riskySubscript = (env) => {
    const r = rand();
    // In a safe program the divisor is forced odd, hence non-zero (M20).
    const divisor = () => (env.risky ? leaf(env) : `(${leaf(env)} | 1)`);
    if (r < 0.3) return `(100 / ${divisor()})`;
    if (r < 0.5) return arrayRead(env, true);
    if (r < 0.7) return `f(${leaf(env)})`;
    if (r < 0.8) return `g(${leaf(env)}, ${leaf(env)})`;
    const fns = callableI32(env);
    if (fns.length) {
      return callOf(
        pick(fns),
        () => leaf(env),
        () => boolLeaf(env),
      );
    }
    return `${pick(RECURSIVE)}(${leaf(env)}, ${leaf(env)})`;
  };

  const arrayRead = (env, nested = false) => {
    // M42: sometimes read a const-array table. It reuses the same subscript
    // generator (constant / masked-runtime / risky), so both the const-fold and
    // dynamic-selection paths are exercised and compared. LUT (length 6) is
    // selected from in one go; LONG (length 19) in runs, the last of which only
    // the offset reaches.
    if (chance(0.2)) {
      if (chance(0.5)) return `LUT[${subscript(6, env, nested)}]`;
      return `LONG[${subscript(16, env, nested)} + ${(rand() * 4) | 0}]`;
    }
    // M43: sometimes hash a prefix of a 1-D array over a CONSTANT length. The
    // FNV+triple32 unrolls to MUL/XOR/SHR, so the reference interpreter and real
    // VM must agree bit-for-bit on the result, whatever the elements hold (they
    // are any i32, not only character codes). Not nested inside a subscript
    // (hash() yields a value, not a subscript).
    if (!nested && chance(0.08)) {
      const r = rand();
      if (r < 0.2) return `hash(${JSON.stringify(pick(HASH_LITERALS))})`;
      if (r < 0.4) return `hash(buf, ${(rand() * 17) | 0})`;
      return `hash(arr, ${(rand() * 7) | 0})`;
    }
    const a = pick(chance(0.15) ? boolArrays : arrays);
    return a.name + a.dims.map((d) => `[${subscript(d, env, nested)}]`).join("");
  };

  // --- booleans (M85) -----------------------------------------------------------
  const boolLeaf = (env) => {
    const names = readableBools(env);
    const r = rand();
    if (r < 0.2 || !names.length) return pick(["true", "false", "YES"]);
    return pick(names);
  };

  const boolRead = (env) => {
    if (chance(0.2)) return `BITS[${subscript(5, env)}]`;
    const a = pick(boolArrays);
    return a.name + a.dims.map((d) => `[${subscript(d, env)}]`).join("");
  };

  // An expression that TypeScript, too, takes for a boolean.
  const boolExpr = (depth, env) => {
    if (depth <= 0) return boolLeaf(env);
    const sub = () => boolExpr(depth - 1, env);
    const r = rand();
    if (r < 0.25) return cmp(depth - 1, env);
    if (r < 0.35) return `!${chance(0.5) ? `(${expr(depth - 1, env)})` : boolLeaf(env)}`;
    if (r < 0.6) return `(${sub()} ${pick(["&&", "||"])} ${sub()})`;
    if (r < 0.7) return `(${cmp(depth - 1, env)} ? ${sub()} : ${sub()})`;
    if (r < 0.75) return `(${sub()} ${pick(["==", "!=", "===", "!=="])} ${sub()})`;
    if (r < 0.88) return boolRead(env);
    if (r < 0.91) return `(${sub()} as boolean)`;
    const fns = callableI32(env).filter((u) => u.bool);
    if (fns.length && chance(0.6)) {
      return callOf(pick(fns), () => number(depth - 1, env), sub);
    }
    return `odd(${number(depth - 1, env)})`;
  };

  const callExpr = (depth, env) => {
    const r = rand();
    const fns = callableI32(env);
    if (r < 0.3) return `f(${number(depth - 1, env)})`;
    if (r < 0.45) return `g(${number(depth - 1, env)}, ${number(depth - 1, env)})`;
    if (r < 0.55) return `${pick(RECURSIVE)}(${number(depth - 1, env)}, ${number(depth - 1, env)})`;
    if (r < 0.62) return `either(${boolExpr(depth - 1, env)}, ${number(depth - 1, env)})`;
    if (fns.length) {
      return callOf(
        pick(fns),
        () => number(depth - 1, env),
        () => boolExpr(depth - 1, env),
      );
    }
    return `f(${number(depth - 1, env)})`;
  };

  // A `?:` chain, the shape a value table takes: `c0 ? v0 : c1 ? v1 : ... : v`.
  // Plain arms are lowered branch-free, arms that can trap or call are jumped
  // over; either way each arm must cost its own code once.
  const chain = (env) => {
    const lazy = chance(0.3);
    const arm = () => (lazy && chance(0.4) ? expr(1, env) : pureLeaf(env));
    const n = 3 + ((rand() * 6) | 0);
    let s = arm();
    for (let k = 0; k < n; k++) {
      const c = cmp(0, env);
      // Mostly nested in the else arm, as people write it; sometimes in the other.
      s = chance(0.85) ? `(${c} ? ${arm()} : ${s})` : `(${c} ? ${s} : ${arm()})`;
    }
    return s;
  };

  // `Math.*`, `**` and `.length` (M84). A rounding function refuses a division further in
  // than its last step, and any operand here may hide one, so those get a `| 0`, which
  // makes them whole in TypeScript too. So does an operand that is only a literal outside
  // the i32 range, with or without signs in front, which `Math` refuses, or that can have
  // the value of one, as in `a || 0xFFFFFFFF`.
  const aboveI32 =
    /(^|&&|\|\||[?:])[-+( ]*(0x80000000|0xFFFFFFFF|2147483648)([)! ]|as i32)*($|&&|\|\||[?:])/;
  const mathExpr = (depth, env) => {
    const whole = () => `(${expr(depth - 1, env)} | 0)`;
    const sub = () => {
      const e = expr(depth - 1, env);
      return aboveI32.test(e) ? `(${e} | 0)` : e;
    };
    const r = rand();
    if (r < 0.5) {
      const divisor = chance(0.3)
        ? pick(["1", "2", "8", "1024", "0x40000000", "-2", "3", "7", "-10", "10_000", "KH"])
        : env.risky && chance(0.25)
          ? whole()
          : `(${sub()} | 1)`;
      const dividend = chance(0.5) ? `${whole()} * ${whole()}` : whole();
      const quotient = `${dividend} / ${divisor}`;
      const rounded = `Math.${pick(["floor", "ceil", "round", "trunc"])}(${chance(0.2) ? `(${quotient})` : quotient})`;
      // On its own in an arm, where the division must not run unless the arm is taken.
      return chance(0.3) ? `(${cmp(0, env)} ? ${rounded} : ${leaf(env)})` : rounded;
    }
    if (r < 0.55) return `Math.${pick(["floor", "trunc"])}(Math.sqrt(${whole()}))`;
    if (r < 0.7) {
      const args = Array.from({ length: 1 + ((rand() * 4) | 0) }, sub);
      return `Math.${pick(["max", "min"])}(${args.join(", ")})`;
    }
    if (r < 0.77) return `Math.${pick(["abs", "sign"])}(${sub()})`;
    if (r < 0.8) return `Math.imul(${sub()}, ${sub()})`;
    if (r < 0.9) {
      const n = pick(["0", "1", "2", "2", "3", "6", "13", "KH"]);
      return chance(0.5) ? `((${sub()}) ** ${n})` : `Math.pow(${sub()}, ${n})`;
    }
    return pick(["arr", "grid", "grid[1]", "cube[0][1]", "buf", "LUT", "LONG"]) + ".length";
  };

  // Free of calls and traps, so the compiler may evaluate it eagerly.
  const pureLeaf = (env) =>
    chance(0.5) ? leaf(env) : `(${leaf(env)} ${pick(["+", "-", "^"])} ${leaf(env)})`;

  const expr = (depth, env) => {
    if (depth <= 0) return leaf(env);
    if (chance(0.08)) return mathExpr(depth, env);
    if (chance(0.06)) return boolExpr(depth, env);
    const sub = () => expr(depth - 1, env);
    if (chance(0.08)) {
      // The value of `a || b` and `a && b` where both are any number: the right side is
      // plain, so that both are evaluated, or can trap, so that it is jumped over.
      const right = chance(0.4) ? pureLeaf(env) : sub();
      return `(${sub()} ${pick(["&&", "||"])} ${right})`;
    }
    const r = rand();
    if (r < 0.18) return `(${sub()} ${pick(["+", "-", "*"])} ${sub()})`;
    // Division: most divisors are made non-zero, so a tick gets further; in a
    // safe program all of them are (M20).
    if (r < 0.28) {
      const divisor = env.risky && chance(0.25) ? sub() : `(${sub()} | 1)`;
      return `(${sub()} ${pick(["/", "%"])} ${divisor})`;
    }
    if (r < 0.34) return `(${sub()} ${pick(["&", "|", "^"])} ${sub()})`;
    // Shifts keep a LEAF right operand: `x << (((... > ...` trips a TS parser
    // ambiguity (read as type arguments). A small shift amount is realistic.
    if (r < 0.39) {
      const value = sub();
      const op = pick(["<<", ">>", ">>>"]);
      const amount = leaf(env);
      return `(${value} ${op === ">>>" && shiftsByZero(amount) ? ">>" : op} ${amount})`;
    }
    if (r < 0.43 && chance(0.5)) {
      // Pure, trap-free right operand / arms: the compiler lowers these
      // branch-free, evaluating parts eagerly — which must still look like TS
      // when the condition calls a function that writes what they read (M19).
      const r = rand();
      if (r < 0.4) return `(${cmp(depth - 1, env)} ${pick(["&&", "||"])} ${pureLeaf(env)})`;
      if (r < 0.8) return `(${cmp(depth - 1, env)} ? ${pureLeaf(env)} : ${pureLeaf(env)})`;
      return chain(env);
    }
    if (r < 0.5) {
      // Short-circuit: bias the right side toward something that can trap. In
      // a safe program it cannot, but is still lowered as a real short-circuit
      // (a `(x | 1)` divisor and a masked subscript are still mayTrapOrEffect).
      const risky = chance(0.35)
        ? `(100 / ${env.risky ? sub() : `(${sub()} | 1)`})`
        : arrayRead(env);
      return `(${cmp(depth - 1, env)} ${pick(["&&", "||"])} ${risky} ${pick(["<", ">", "=="])} 0)`;
    }
    if (r < 0.6) {
      // Lazy ?: whose arms can trap or call.
      const t = chance(0.3)
        ? `(50 / ${env.risky ? sub() : `(${sub()} | 1)`})`
        : callExpr(depth, env);
      const f = chance(0.5) ? arrayRead(env) : sub();
      return `(${cmp(depth - 1, env)} ? ${t} : ${f})`;
    }
    if (r < 0.68) return callExpr(depth, env);
    if (r < 0.73) return pick(["min", "max"]) + `(${sub()}, ${sub()})`;
    if (r < 0.76) return pick(["min3", "max3"]) + `(${sub()}, ${sub()}, ${sub()})`;
    if (r < 0.79) {
      // Fixed-point mulfp/divfp (M40). Each evaluates its args once, so a call
      // argument is fine. divfp's divisor can be zero (its trap path is
      // exercised), masked to non-zero only in a safe program, mirroring `/`.
      // The shift is a small literal (a realistic fractional-bit count) rather
      // than an arbitrary expression — the VM masks it to 0..31 regardless, but
      // a literal keeps the generated program readable and the shift meaningful.
      const fn = pick(["mulfp", "divfp"]);
      const sh = pick(["0", "4", "8", "12", "16"]);
      const b = fn === "divfp" && !(env.risky && chance(0.25)) ? `(${sub()} | 1)` : sub();
      return `${fn}(${sub()}, ${b}, ${sh})`;
    }
    if (r < 0.82) {
      // abs / sign read their operand twice, so the call that makes it up must
      // run once all the same.
      const k = pick(["abs", "sign", "clamp"]);
      return k === "clamp" ? `clamp(${sub()}, ${sub()}, ${sub()})` : `${k}(${sub()})`;
    }
    if (r < 0.84) {
      // M46 i32 / fixed-point helpers. avg reads both operands twice and lerp its
      // first; tofp/fromfp need a CONSTANT shift literal. lerp reuses mulfp's
      // 64-bit intermediate.
      const sh = pick(["0", "4", "8", "12", "16"]);
      const k = pick(["tofp", "fromfp", "avg", "lerp"]);
      if (k === "avg") return `avg(${sub()}, ${sub()})`;
      if (k === "lerp") return `lerp(${sub()}, ${sub()}, ${sub()}, ${sh})`;
      return `${k}(${sub()}, ${sh})`; // tofp / fromfp
    }
    if (r < 0.85) {
      // isqrt (M47): a dedicated opcode, total (x<0 -> 0). Its operand is used
      // exactly once (the opcode pops it), so a call-bearing argument is fine.
      return `isqrt(${sub()})`;
    }
    if (r < 0.86) return arrayRead(env);
    if (r < 0.9) {
      const [sign, e] = [pick(["-", "~", "!", "+"]), sub()];
      // A sign in front of a character is refused, as TypeScript has another value for it.
      return sign !== "!" && e.includes("'") ? `${sign}(${e} | 0)` : `${sign}(${e})`;
    }
    if (r < 0.93) return `(${asNumber(sub(), env)} as i32)`;
    if (r < 0.95) return `(${sub()})!`;
    if (r < 0.97) return `(${pick(["2", "3", "(-2)", "7"])} ** ${pick(["0", "1", "3", "5"])})`;
    return pick(["Dir.Up", "Dir.Down", "Dir.Left", "Dir.Right"]);
  };

  const cmp = (depth, env) =>
    `(${expr(depth, env)} ${pick(["<", "<=", ">", ">=", "==", "!="])} ${expr(depth, env)})`;

  // --- statements ---------------------------------------------------------------
  const assignTarget = (env) => {
    const r = rand();
    const w = writable(env);
    if (r < 0.72 || w.length === 0) return pick(w.length ? w : scalars);
    const a = pick(arrays);
    return a.name + a.dims.map((d) => `[${subscript(d, env)}]`).join("");
  };

  // Gives a boolean a new value.
  const boolLine = (env) => {
    const w = writable(env, true);
    let target = pick(w);
    if (!w.length || chance(0.35)) {
      const a = pick(boolArrays);
      target = a.name + a.dims.map((d) => `[${subscript(d, env)}]`).join("");
    }
    return `${target} ${pick(["=", "=", "&&=", "||="])} ${boolExpr(3, env)};`;
  };

  // `const x: i32 = ...;` and the like, for a number or a boolean. Without a type the
  // variable has that of its initializer.
  const declare = (env, name) => {
    const bool = chance(0.25);
    const typed = chance(0.7);
    const ro = chance(0.3);
    const init = bool ? boolExpr(2, env) : typed ? number(2, env) : `(${expr(2, env)} | 0)`;
    const type = typed ? `: ${bool ? "boolean" : "i32"}` : "";
    return { ro, bool, text: `${ro ? "const" : "let"} ${name}${type} = ${init};` };
  };

  const line = (env) => {
    if (chance(0.12)) return boolLine(env);
    const r = rand();
    const t0 = assignTarget(env);
    const target = chance(0.05) ? `(${t0})` : t0; // `(a) = 1` is plain TS (M19)
    if (r < 0.18) return `${target}${pick(["++", "--"])};`;
    if (r < 0.24) return `${target} ${pick(["&&=", "||="])} ${number(2, env)};`;
    if (r < 0.45) {
      const op = pick(["+=", "-=", "*=", "&=", "|=", "^=", "<<=", ">>=", ">>>=", "/=", "%="]);
      if (chance(0.08)) return `${target} **= ${pick(["0", "1", "2", "3", "KH"])};`;
      const rhs =
        (op === "/=" || op === "%=") && (!env.risky || chance(0.75))
          ? `(${expr(2, env)} | 1)`
          : op === ">>>="
            ? `(${expr(2, env)} ^ ${pick(runtimeNames(env))})` // never a constant 0
            : expr(2, env);
      return `${target} ${op} ${rhs};`;
    }
    return `${target} = ${number(3, env)};`;
  };

  // Declarations at the top of a block: pool names (reused/shadowing), each
  // unique in the block, each initializer free of this block's later names.
  const blockDecls = (env, avoid = []) => {
    const n = chance(0.5) ? 0 : 1 + ((rand() * 2) | 0);
    const names = [];
    for (let k = 0; k < n; k++) {
      const nm = pick(BLOCK_POOL);
      if (!names.includes(nm) && !avoid.includes(nm)) names.push(nm);
    }
    const outerTdz = env.tdz;
    const out = [];
    for (let k = 0; k < names.length; k++) {
      // Names declared at or after k in this block are in their TDZ.
      env.tdz = new Set([...outerTdz, ...names.slice(k)]);
      const { ro, bool, text } = declare(env, names[k]);
      out.push(text);
      env.tdz = outerTdz;
      env.vars.push({ name: names[k], ro, bool });
    }
    return out;
  };

  // A `{ ... }` block: own scope, optional top decls, then statements.
  const block = (depth, env, opts = {}) => {
    const mark = env.vars.length;
    const decls = blockDecls(env, opts.avoid || []);
    const n = 1 + ((rand() * 3) | 0);
    const body = [];
    for (let k = 0; k < n; k++) body.push(stmt(depth, env));
    env.vars.length = mark; // leave the block: its names go out of scope
    return `{ ${[...decls, ...body].join(" ")} }`;
  };

  const loop = (depth, env) => {
    const label = chance(0.3) ? freshLabel() : null;
    const pre = label ? `${label}: ` : "";
    const inner = {
      ...env,
      loopDepth: env.loopDepth + 1,
      labels: label ? [...env.labels, label] : env.labels,
      inSwitch: false,
    };
    const n = 2 + ((rand() * 3) | 0);
    const kind = pick(["for", "for", "while", "do", "forof"]);
    if (kind === "for") {
      const iv = pick(LOOP_POOL);
      const mark = env.vars.length;
      env.vars.push({ name: iv, ro: true });
      if (chance(0.3)) {
        // Two loop variables, a comma-separated update (M19).
        const kv = fresh();
        env.vars.push({ name: kv, ro: true });
        const body = block(depth - 1, inner);
        env.vars.length = mark;
        return `${pre}for (let ${iv}: i32 = 0, ${kv}: i32 = ${intLit()}; ${iv} < ${n}; ${iv}++, ${kv} ${pick(["+=", "-=", "^="])} ${pick(["1", "3", "KW"])}) ${body}`;
      }
      const body = block(depth - 1, inner);
      env.vars.length = mark;
      return `${pre}for (let ${iv}: i32 = 0; ${iv} < ${n}; ${iv}++) ${body}`;
    }
    if (kind === "forof") {
      const bool = chance(0.2);
      const a = bool
        ? pick([...boolArrays, { name: "BITS" }])
        : pick([...arrays, { name: "LUT" }, { name: "LONG" }]);
      const x = chance(0.5) ? pick(LOOP_POOL) : fresh();
      const mark = env.vars.length;
      env.vars.push({ name: x, ro: false, bool }); // a `let` copy: assignable, harmless
      const body = block(depth - 1, inner);
      env.vars.length = mark;
      return `${pre}for (let ${x} of ${a.name}) ${body}`;
    }
    // while / do: the counter is a sibling declaration in the enclosing block.
    const iv = fresh();
    const body = block(depth - 1, inner);
    env.vars.push({ name: iv, ro: true });
    if (kind === "while")
      return `let ${iv}: i32 = 0; ${pre}while (${iv} < ${n}) { ${iv}++; ${body} }`;
    return `let ${iv}: i32 = 0; ${pre}do { ${iv}++; ${body} } while (${iv} < ${n});`;
  };

  // How a clause that must not run on ends: every path through it leaves. In a
  // switch nested in the clause a plain `break` only ends that switch, so there
  // (`far`) the way out has to be one that crosses it.
  const leave = (env, far = false) => {
    const r = rand();
    if (r < 0.12 && env.loopDepth > 0) return "continue;";
    if (r < 0.2 && env.labels.length) return `${pick(["break", "continue"])} ${pick(env.labels)};`;
    if (far || r < 0.24 || (r < 0.36 && env.fn)) {
      if (far && env.loopDepth > 0 && chance(0.5)) return "continue;";
      return returnStmt(env);
    }
    if (r < 0.44) {
      return `if (${cmp(1, env)}) { ${line(env)} ${leave(env)} } else { ${leave(env)} }`;
    }
    if (r < 0.48) {
      const sv = pick(runtimeNames(env));
      return `switch (${sv}) { case 0: ${line(env)} ${leave(env, true)} default: ${leave(env, true)} }`;
    }
    if (r < 0.52) return `break; ${line(env)}`; // code that is never reached
    return "break;";
  };

  // The label of clause `k`: usually its number, in one of the ways a constant
  // can be written; sometimes one another clause already has.
  const caseLabel = (k) => {
    const r = rand();
    if (r < 0.07) return String((rand() * (k + 1)) | 0);
    if (r < 0.14) return `(${k} - 1 + 1)`;
    if (r < 0.2) return pick(["KH", "Dir.Up", "Dir.Down", "-1", "'A'", "true", "false"]);
    return String(k);
  };

  const switchStmt = (depth, env) => {
    const inner = { ...env, inSwitch: true };
    // Statements of a clause. A name declared without braces belongs to the whole
    // switch, where reading it from another clause is an error, so none of them
    // stays visible after the clause.
    const clause = (end) => {
      const mark = env.vars.length;
      const braced = chance(0.3);
      const parts = braced ? blockDecls(inner) : [];
      // A switch right here, with no block around it: its break is its own.
      if (depth > 1 && chance(0.2)) parts.push(switchStmt(depth - 1, inner));
      const n = 1 + ((rand() * 2) | 0);
      for (let k = 0; k < n; k++) parts.push(stmt(depth - 1, inner));
      parts.push(end());
      env.vars.length = mark;
      const body = parts.filter((p) => p !== "").join(" ");
      return braced ? `{ ${body} }` : body;
    };

    const n = 1 + ((rand() * 4) | 0);
    // No default, one at the end (the usual place), or one anywhere.
    const defaultAt = chance(0.15) ? -1 : chance(0.4) ? n : (rand() * (n + 1)) | 0;
    const parts = [];
    for (let k = 0; k <= n; k++) {
      if (k === defaultAt) {
        // Unlike a case, a default may run on into the clause below.
        const runsOn = chance(0.5);
        parts.push(
          chance(0.1) ? "default:" : `default: ${clause(() => (runsOn ? "" : leave(inner)))}`,
        );
      }
      if (k === n) break;
      const label = caseLabel(k);
      parts.push(chance(0.2) ? `case ${label}:` : `case ${label}: ${clause(() => leave(inner))}`);
    }
    // Mostly a value small enough to reach the cases.
    const sv = chance(0.5)
      ? pick(runtimeNames(env))
      : chance(0.2)
        ? boolExpr(1, env)
        : `(${expr(1, env)} & 3)`;
    return `switch (${sv}) { ${parts.join(" ")} }`;
  };

  // tick() and void functions return nothing; an early `return;` in tick()
  // ends the tick normally.
  const returnStmt = (env) => {
    if (!env.fn || env.fn.isVoid) return "return;";
    return `return ${env.fn.bool ? boolExpr(2, env) : number(2, env)};`;
  };

  const stmt = (depth, env) => {
    const r = rand();
    if (depth > 0 && r < 0.12) {
      const a = block(depth - 1, env);
      return chance(0.5)
        ? `if (${cmp(2, env)}) ${a} else ${block(depth - 1, env)}`
        : `if (${cmp(2, env)}) ${a}`;
    }
    if (depth > 0 && r < 0.27) return loop(depth, env);
    if (depth > 0 && r < 0.34) return switchStmt(depth, env);
    if (depth > 0 && r < 0.39) return block(depth - 1, env);
    if (r < 0.46) {
      const x = fresh();
      const { ro, bool, text } = declare(env, x);
      env.vars.push({ name: x, ro, bool });
      return text;
    }
    if (env.inSwitch && r < 0.49) return `if (${cmp(1, env)}) { break; }`;
    if (env.loopDepth > 0 && r < 0.51) {
      const lbl = env.labels.length && chance(0.4) ? " " + pick(env.labels) : "";
      return `if (${cmp(1, env)}) { ${pick(["break", "continue"])}${lbl}; }`;
    }
    if (r < 0.55 && (env.fn || chance(0.15))) return `if (${cmp(1, env)}) { ${returnStmt(env)} }`;
    if (r < 0.6) {
      // Draw calls: arguments are evaluated left to right like any call, so
      // their side effects (user functions write state) happen in TS order.
      const k = pick(["clear", "rect", "number"]);
      const n = { clear: 1, rect: 5, number: 4 }[k];
      return `${k}(${Array.from({ length: n }, () => (chance(0.6) ? leaf(env) : expr(1, env))).join(", ")});`;
    }
    if (r < 0.67) {
      const voids = callableVoid(env);
      if (voids.length && chance(0.5)) {
        return `${callOf(
          pick(voids),
          () => number(2, env),
          () => boolExpr(2, env),
        )};`;
      }
      return `${pick(["f", "noop"])}(${number(2, env)});`;
    }
    return chance(0.02) ? ";" : line(env); // a stray empty statement is plain TS (M19)
  };

  // --- assemble -------------------------------------------------------------------
  const header = [];
  header.push(`const KW: i32 = 7;`, `const KH: i32 = 5;`);
  // M42: a const-array lookup table. Reads of LUT[idx] fold (constant index) or
  // lower to a bounds-checked value selection (dynamic index); both must agree
  // with the reference interpreter. A constant expression element (KW) exercises
  // the const-fold path for elements too.
  header.push(`const LUT: i32[] = [3, -5, 11, KW, 0, 42];`);
  // Longer than the runs a long table is split into.
  header.push(
    `const LONG: i32[] = [${Array.from({ length: 19 }, (_, i) => i * i - 90).join(", ")}];`,
  );
  header.push(`const YES: boolean = KW > 1;`);
  header.push(`const BITS: boolean[] = [true, false, YES, !KH, KH < KW, false];`);
  header.push(`enum Dir { Up, Down = 10, Left, Right }`);
  for (const s of scalars) header.push(`let ${s}: i32;`);
  header.push(`let buf: i32[16];`);
  for (const a of arrays) header.push(`let ${a.name}: i32${a.dims.map((d) => `[${d}]`).join("")};`);
  for (const s of boolScalars) header.push(`let ${s}: boolean;`);
  for (const a of boolArrays) {
    header.push(`let ${a.name}: boolean${a.dims.map((d) => `[${d}]`).join("")};`);
  }
  header.push(`let out: i32;`);

  const genFns = [];
  const nUser = 1 + ((rand() * 3) | 0);
  for (let k = 0; k < nUser; k++) {
    const isVoid = chance(0.35);
    const np = (rand() * 3) | 0;
    const params = [];
    while (params.length < np) {
      const name = pick(PARAM_POOL);
      if (!params.some((p) => p.name === name)) params.push({ name, bool: chance(0.25) });
    }
    const info = { name: `h${k}`, params, isVoid, bool: !isVoid && chance(0.3), index: k };
    const env = {
      vars: params.map((p) => ({ ...p, ro: false })),
      tdz: new Set(),
      fn: info,
      loopDepth: 0,
      labels: [],
      inSwitch: false,
      risky: programRisky,
    };
    // Body top level shares the params' block: its decls must not redeclare a param.
    const decls = blockDecls(
      env,
      params.map((p) => p.name),
    );
    const body = [];
    const n = 2 + ((rand() * 3) | 0);
    for (let s = 0; s < n; s++) body.push(stmt(2, env));
    if (!isVoid) body.push(returnStmt(env));
    const typeName = (bool) => (bool ? "boolean" : "i32");
    const sig = params.map((p) => `${p.name}: ${typeName(p.bool)}`).join(", ");
    genFns.push(
      `function ${info.name}(${sig}): ${isVoid ? "void" : typeName(info.bool)} { ${[...decls, ...body].join(" ")} }`,
    );
    userFns.push(info); // callable by later functions and by tick()
  }

  const tickEnv = {
    vars: [],
    tdz: new Set(),
    fn: null,
    loopDepth: 0,
    labels: [],
    inSwitch: false,
    risky: programRisky,
  };
  const tickDecls = blockDecls(tickEnv);
  const tickBody = [];
  const bn = 4 + ((rand() * 5) | 0);
  for (let k = 0; k < bn; k++) tickBody.push(stmt(3, tickEnv));
  const tick = `export function tick(): void {\n  ${[...tickDecls, ...tickBody].join("\n  ")}\n}`;

  return [...header, "", ...fixedFns, ...genFns, "", tick].join("\n");
}
