// Reference interpreter for the `.ts2` subset — the oracle for differential
// fuzzing (M17).
//
// It runs a `.ts2` program straight off the TypeScript AST with TypeScript's
// evaluation rules (left-to-right operands, short-circuit && / ||, a lazy ?:,
// subscript-before-value in an element store, real `switch` fall-through) and
// the subset's value rules from docs/language.md (every value an i32 that wraps;
// false is 0 and true is 1; an out-of-range subscript or a zero divisor traps).
//
// It deliberately shares NOTHING with the compiler: no IR, no lowering, no
// constant folder. The compiler turns a program into bytecode through several
// rewrites (desugaring, branch-free forms, control-flow flattening); this file
// is the plain reading of the same source. Where the two disagree on a program,
// one of them is wrong.
//
// Not a validator: it assumes the program is inside the subset (the compiler is
// the gate) and throws a plain Error on anything it does not model.

import ts from "typescript";

/** A VM-visible trap, named as the runtime names it. */
export class Trap extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind;
  }
}

/** The step budget ran out — the program is too long to compare, not wrong. */
export class BudgetExceeded extends Error {}

// Draw intrinsics: name -> [tag, argc] (the tags of opcodes.js DRAW).
const DRAW = { clear: [1, 1], rect: [2, 5], number: [3, 4] };

// The VM's frame cap (vm.rs CALL_CAP).
const CALL_CAP = 256;

// The VM's per-tick draw buffer, in words (vm.rs DRAW_CAP). Unlike the step
// budget this is exactly countable from the source — each draw call adds its
// tag plus its arguments — so the reference models it and the VM must trap at
// the same call (M20: programs that survive long enough reach it).
const DRAW_CAP = 65536;

const K = ts.SyntaxKind;

// Compound assignment token -> the binary operator it applies.
const COMPOUND = new Map([
  [K.PlusEqualsToken, K.PlusToken],
  [K.MinusEqualsToken, K.MinusToken],
  [K.AsteriskEqualsToken, K.AsteriskToken],
  [K.SlashEqualsToken, K.SlashToken],
  [K.PercentEqualsToken, K.PercentToken],
  [K.AmpersandEqualsToken, K.AmpersandToken],
  [K.BarEqualsToken, K.BarToken],
  [K.CaretEqualsToken, K.CaretToken],
  [K.LessThanLessThanEqualsToken, K.LessThanLessThanToken],
  [K.GreaterThanGreaterThanEqualsToken, K.GreaterThanGreaterThanToken],
  [K.GreaterThanGreaterThanGreaterThanEqualsToken, K.GreaterThanGreaterThanGreaterThanToken],
  [K.AsteriskAsteriskEqualsToken, K.AsteriskAsteriskToken],
]);

// One i32 binary operation. Throws Trap for a zero divisor.
function binop(op, a, b) {
  switch (op) {
    case K.PlusToken:
      return (a + b) | 0;
    case K.MinusToken:
      return (a - b) | 0;
    case K.AsteriskToken:
      return Math.imul(a, b);
    case K.SlashToken:
      if (b === 0) throw new Trap("div-by-zero");
      return (a / b) | 0; // truncates; INT_MIN / -1 wraps to INT_MIN
    case K.PercentToken:
      if (b === 0) throw new Trap("div-by-zero");
      return a % b | 0;
    case K.AsteriskAsteriskToken: {
      if (b < 0) throw new Error("reference: negative exponent");
      let r = 1;
      for (let i = 0; i < b; i++) r = Math.imul(r, a);
      return r | 0;
    }
    case K.AmpersandToken:
      return a & b;
    case K.BarToken:
      return a | b;
    case K.CaretToken:
      return a ^ b;
    case K.LessThanLessThanToken:
      return a << (b & 31);
    case K.GreaterThanGreaterThanToken:
      return a >> (b & 31);
    case K.GreaterThanGreaterThanGreaterThanToken:
      return (a >>> (b & 31)) | 0;
    case K.EqualsEqualsToken:
    case K.EqualsEqualsEqualsToken:
      return a === b ? 1 : 0;
    case K.ExclamationEqualsToken:
    case K.ExclamationEqualsEqualsToken:
      return a !== b ? 1 : 0;
    case K.LessThanToken:
      return a < b ? 1 : 0;
    case K.LessThanEqualsToken:
      return a <= b ? 1 : 0;
    case K.GreaterThanToken:
      return a > b ? 1 : 0;
    case K.GreaterThanEqualsToken:
      return a >= b ? 1 : 0;
    default:
      throw new Error(`reference: unsupported binary operator ${K[op]}`);
  }
}

// hash() written out from docs/design/hash-reduction.md (§3 and §7), in exact
// integer arithmetic modulo 2^32. The compiler has its own (src/hash.js), so an
// error in either one shows up as a disagreement instead of on both sides.
const U32 = 0xffffffffn;
const mul32 = (x, y) => (x * y) & U32;
const xorShr = (x, s) => x ^ (x >> s);

// The three subkeys of a build seed.
function hashSubkeys(seed) {
  let s = BigInt(seed >>> 0);
  const next = () => {
    s = (s + 0x9e3779b9n) & U32;
    let z = mul32(xorShr(s, 16n), 0x21f0aaadn);
    z = mul32(xorShr(z, 15n), 0x735a2d97n);
    return xorShr(z, 15n);
  };
  const k0 = next();
  const m = next() | 1n;
  return { k0, m, k1: next() };
}

function hashUnits(units, seed) {
  let h = 0x811c9dc5n;
  for (const u of units) h = mul32(h ^ BigInt.asUintN(32, BigInt(u)), 0x01000193n);
  const key = seed ? hashSubkeys(seed) : { k0: 0n, m: 1n, k1: 0n };
  h ^= key.k0;
  h = mul32(xorShr(h, 17n), 0xed5ad4bbn);
  h = mul32(xorShr(h, 11n), 0xac4c1b51n);
  h = mul32(xorShr(h, 15n), 0x31848babn);
  h = mul32(xorShr(h, 14n), key.m) ^ key.k1;
  return Number(BigInt.asIntN(32, h));
}

function unparen(e) {
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

// `e` without the parentheses and assertions around it.
function bare(e) {
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isSatisfiesExpression(e) ||
    ts.isTypeAssertionExpression(e) ||
    ts.isNonNullExpression(e)
  ) {
    e = e.expression;
  }
  return e;
}

const isBinary = (e, op) => ts.isBinaryExpression(e) && e.operatorToken.kind === op;
const isMath = (e) => ts.isPropertyAccessExpression(e) && e.expression.getText() === "Math";

// The rounding functions of `Math` over the exact fraction n / d with d > 0.
const floorDiv = (n, d) => (n - (((n % d) + d) % d)) / d;
const ROUND = {
  floor: floorDiv,
  ceil: (n, d) => -floorDiv(-n, d),
  trunc: (n, d) => n / d,
  round: (n, d) => floorDiv(2n * n + d, 2n * d), // floor(x + 1/2)
};

// `i32` -> [], `i32[9]` -> [9], `boolean[2][3]` -> [2, 3]. TypeScript parses
// `i32[R][C]` as nested IndexedAccessTypes with the LAST dimension outermost.
function arrayDims(type) {
  const dims = [];
  let t = type;
  while (t && ts.isIndexedAccessTypeNode(t)) {
    dims.unshift(Number(t.indexType.literal.text));
    t = t.objectType;
  }
  return dims;
}

/**
 * A loaded program. Mirrors the slice of VaultModule the harness uses:
 * `setSlot` / `snapshot` over the flat state window, `tick()` returning "ok" or
 * a trap name, and `drawCommands()` for the last tick.
 */
export class Reference {
  /**
   * @param {string} source  `.ts2` source
   * @param {{ budget?: number, hashSeed?: number }} [opts]  `budget` is the max
   *   statements executed per tick; `hashSeed` (M43-B) keys the hash()
   *   finalizer to match the module under test (undefined/0 => unkeyed).
   */
  constructor(source, { budget = 200000, hashSeed } = {}) {
    this.budget = budget;
    this.hashSeed = hashSeed;
    this.consts = new Map(); // name -> i32
    this.constArrays = new Map(); // name -> i32[]  (M42 const lookup tables)
    this.enums = new Map(); // name -> Map(member -> i32)
    this.slots = new Map(); // name -> { base, dims, len }
    this.fns = new Map(); // name -> FunctionDeclaration
    this.tickFn = null;
    this.draw = [];
    this.steps = 0;
    this.depth = 0;

    const sf = ts.createSourceFile("m.ts2", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    let n = 0;
    for (const st of sf.statements) {
      if (ts.isVariableStatement(st)) {
        const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const d of st.declarationList.declarations) {
          if (isConst && d.initializer && ts.isArrayLiteralExpression(d.initializer)) {
            // M42: a const-array lookup table — evaluate each element to i32.
            this.constArrays.set(
              d.name.text,
              d.initializer.elements.map((e) => this.ev(e, null) | 0),
            );
          } else if (isConst) {
            this.consts.set(d.name.text, this.ev(d.initializer, null));
          } else {
            const dims = arrayDims(d.type);
            const len = dims.reduce((a, b) => a * b, 1);
            this.slots.set(d.name.text, { base: n, dims, len });
            n += len;
          }
        }
      } else if (ts.isEnumDeclaration(st)) {
        const members = new Map();
        let next = 0;
        for (const m of st.members) {
          const v = m.initializer ? this.ev(m.initializer, null) : next;
          members.set(m.name.text, v);
          next = (v + 1) | 0;
        }
        this.enums.set(st.name.text, members);
      } else if (ts.isFunctionDeclaration(st)) {
        if (st.name.text === "tick") this.tickFn = st;
        else this.fns.set(st.name.text, st);
      } else {
        throw new Error(`reference: unsupported top-level ${K[st.kind]}`);
      }
    }
    if (!this.tickFn) throw new Error("reference: no tick()");
    this.globals = new Int32Array(n);
  }

  get numGlobals() {
    return this.globals.length;
  }

  setSlot(i, v) {
    this.globals[i] = v | 0;
  }

  snapshot() {
    return Array.from(this.globals);
  }

  drawCommands() {
    return this.draw;
  }

  /**
   * Run one tick. Returns "ok" or the trap name.
   *
   * A trapped tick commits NOTHING to the externally visible state: the VM
   * copies its globals back out only on an "ok" tick (lib.rs f(): sync_state_out
   * runs only in the Ok arm), so after a trap the host still sees the slots as
   * they were at tick entry. The reference mutates `globals` in place as it
   * runs, so to match that contract it snapshots the window first and restores
   * it on a trap. (Locals live in frames that vanish with the stack, so only
   * the global window needs rolling back.)
   */
  tick() {
    this.draw = [];
    this.steps = 0;
    this.depth = 0;
    const saved = this.globals.slice();
    try {
      this.block(this.tickFn.body.statements, { scopes: [] });
      return "ok";
    } catch (e) {
      if (e instanceof Trap) {
        this.globals.set(saved); // roll back: a trapped tick commits nothing
        return e.kind;
      }
      throw e;
    }
  }

  // ---- names --------------------------------------------------------------

  findLocal(name, env) {
    if (!env) return undefined;
    for (let i = env.scopes.length - 1; i >= 0; i--) {
      const cell = env.scopes[i].get(name);
      if (cell) return cell;
    }
    return undefined;
  }

  readName(name, env) {
    const cell = this.findLocal(name, env);
    if (cell) return cell.v;
    if (this.consts.has(name)) return this.consts.get(name);
    const slot = env ? this.slots.get(name) : undefined;
    if (slot && slot.dims.length === 0) return this.globals[slot.base];
    throw new Error(`reference: unknown name '${name}'`);
  }

  writeName(name, v, env) {
    const cell = this.findLocal(name, env);
    if (cell) {
      if (cell.isConst) throw new Error(`reference: assignment to const local '${name}'`);
      cell.v = v;
      return;
    }
    const slot = this.slots.get(name);
    if (slot && slot.dims.length === 0) {
      this.globals[slot.base] = v;
      return;
    }
    throw new Error(`reference: cannot assign to '${name}'`);
  }

  // Resolve `arr[i]` / `grid[r][c]` to a flat slot index. Subscripts are
  // evaluated in source order and each is checked against its own dimension as
  // soon as it is known.
  elemIndex(node, env) {
    const subs = [];
    let cur = node;
    while (ts.isElementAccessExpression(cur)) {
      subs.unshift(cur.argumentExpression);
      cur = cur.expression;
    }
    const slot = this.slots.get(cur.text);
    if (!slot || slot.dims.length !== subs.length) {
      throw new Error(`reference: bad array access '${cur.text}'`);
    }
    let flat = 0;
    for (let d = 0; d < subs.length; d++) {
      const v = this.ev(subs[d], env);
      if (v < 0 || v >= slot.dims[d]) throw new Trap("bad-global");
      flat = flat * slot.dims[d] + v;
    }
    return slot.base + flat;
  }

  // ---- expressions --------------------------------------------------------

  ev(node, env) {
    if (ts.isParenthesizedExpression(node)) return this.ev(node.expression, env);
    if (
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isNonNullExpression(node)
    ) {
      return this.ev(node.expression, env);
    }
    // `.text` is the literal's normalized decimal value (0xFF -> "255", `_`
    // separators removed); a u32 literal keeps its bit pattern as an i32.
    if (ts.isNumericLiteral(node)) return Number(node.text) | 0;
    if (node.kind === K.TrueKeyword) return 1;
    if (node.kind === K.FalseKeyword) return 0;
    if (ts.isStringLiteral(node)) return node.text.charCodeAt(0);
    if (ts.isIdentifier(node)) return this.readName(node.text, env);
    if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === "length") return this.length(node.expression);
      const members = this.enums.get(node.expression.text);
      if (!members || !members.has(node.name.text)) {
        throw new Error(`reference: unknown enum member ${node.getText()}`);
      }
      return members.get(node.name.text);
    }
    if (ts.isElementAccessExpression(node)) {
      // M42: a const-array read `LUT[idx]`. Bounds-trap like a real array
      // (bad-global), else return the stored literal.
      if (ts.isIdentifier(node.expression) && this.constArrays.has(node.expression.text)) {
        const vals = this.constArrays.get(node.expression.text);
        const i = this.ev(node.argumentExpression, env);
        if (i < 0 || i >= vals.length) throw new Trap("bad-global");
        return vals[i] | 0;
      }
      return this.globals[this.elemIndex(node, env)];
    }
    if (ts.isPrefixUnaryExpression(node)) {
      const v = this.ev(node.operand, env);
      switch (node.operator) {
        case K.MinusToken:
          return -v | 0;
        case K.PlusToken:
          return v;
        case K.ExclamationToken:
          return v === 0 ? 1 : 0;
        case K.TildeToken:
          return ~v;
        default:
          throw new Error("reference: unsupported unary operator");
      }
    }
    if (ts.isConditionalExpression(node)) {
      return this.ev(node.condition, env) !== 0
        ? this.ev(node.whenTrue, env)
        : this.ev(node.whenFalse, env);
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === K.AmpersandAmpersandToken) {
        return this.ev(node.left, env) && this.ev(node.right, env);
      }
      if (op === K.BarBarToken) return this.ev(node.left, env) || this.ev(node.right, env);
      const a = this.ev(node.left, env);
      const b = this.ev(node.right, env);
      return binop(op, a, b);
    }
    if (ts.isCallExpression(node)) return this.call(node, env);
    throw new Error(`reference: unsupported expression ${K[node.kind]}`);
  }

  // `arr.length`, `grid[r].length`: the declared size. The subscript has no effect.
  length(array) {
    let depth = 0;
    for (; ts.isElementAccessExpression(array); array = array.expression) depth++;
    const table = this.constArrays.get(array.text);
    return table ? table.length : this.slots.get(array.text).dims[depth];
  }

  // `Math.*` (M84), as TypeScript has it but for the i32 result.
  math(node, env) {
    const name = node.expression.name.text;
    if (Object.hasOwn(ROUND, name)) {
      const value = bare(node.arguments[0]);
      if (ts.isCallExpression(value) && value.expression.getText() === "Math.sqrt") {
        return Math.floor(Math.sqrt(Math.max(this.ev(value.arguments[0], env), 0)));
      }
      const [n, d] = this.fraction(value, env);
      return Number(BigInt.asIntN(32, ROUND[name](n, d)));
    }
    const values = node.arguments.map((a) => this.ev(a, env));
    switch (name) {
      case "max":
      case "min":
      case "abs":
      case "sign":
      case "imul":
        return Math[name](...values) | 0;
      case "pow":
        return binop(K.AsteriskAsteriskToken, ...values);
    }
    throw new Error(`reference: unsupported Math.${name}`);
  }

  // What a rounding function sees: the exact fraction [n, d], d > 0, of a division
  // directly inside it, of whose dividend a product is exact too.
  fraction(node, env) {
    if (!isBinary(node, K.SlashToken)) throw new Error("reference: rounding without a division");
    const dividend = bare(node.left);
    const n = isBinary(dividend, K.AsteriskToken)
      ? BigInt(this.ev(dividend.left, env)) * BigInt(this.ev(dividend.right, env))
      : BigInt(this.ev(dividend, env));
    const d = BigInt(this.ev(node.right, env));
    if (d === 0n) throw new Trap("div-by-zero");
    return d < 0n ? [-n, -d] : [n, d];
  }

  call(node, env) {
    if (isMath(node.expression)) return this.math(node, env);
    const name = node.expression.text;

    // hash() (M43). Handled before the generic arg eval because its arguments
    // are a string literal or an array name + constant length, not plain i32
    // values. Either way a sequence of whole i32 elements is hashed; a literal
    // stands for its UTF-16 code units.
    if (name === "hash") {
      const a = node.arguments;
      if (a.length === 1 && ts.isStringLiteral(a[0])) {
        const { text } = a[0];
        const units = Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
        return hashUnits(units, this.hashSeed);
      }
      const slot = this.slots.get(a[0].text);
      const n = this.ev(a[1], env);
      return hashUnits(this.globals.subarray(slot.base, slot.base + n), this.hashSeed);
    }

    const args = node.arguments.map((a) => this.ev(a, env));
    switch (name) {
      case "min":
        return Math.min(args[0], args[1]);
      case "max":
        return Math.max(args[0], args[1]);
      case "min3":
        return Math.min(args[0], args[1], args[2]);
      case "max3":
        return Math.max(args[0], args[1], args[2]);
      case "abs":
        return Math.max(args[0], -args[0] | 0); // abs(INT_MIN) wraps
      case "sign":
        return (args[0] > 0 ? 1 : 0) - (args[0] < 0 ? 1 : 0);
      case "clamp":
        return Math.min(Math.max(args[0], args[1]), args[2]);
      case "avg":
        // Overflow-safe floor average (M46), mirroring the IR expansion exactly:
        // (a & b) + ((a ^ b) >> 1). Not (a + b) >> 1, which can overflow i32.
        return (((args[0] & args[1]) | 0) + (((args[0] ^ args[1]) | 0) >> 1)) | 0;
      case "tofp":
        // x << shift (M46). shift is a constant 0..31 (the compiler enforces it).
        return (args[0] << (args[1] & 31)) | 0;
      case "fromfp": {
        // round(Q(shift) -> integer) = (x + half) >> shift, half = 1<<(shift-1)
        // (0 for shift 0). Mirrors the folded rounding bias in the IR expansion.
        const shift = args[1] & 31;
        const half = shift === 0 ? 0 : 1 << (shift - 1);
        return ((args[0] + half) | 0) >> shift;
      }
      case "mulfp": {
        // Mirror the VM's MULFP handler bit-for-bit: 64-bit intermediate (via
        // BigInt), arithmetic right shift by (s & 31), narrowed to i32.
        const s = BigInt(args[2] & 31);
        return Number(BigInt.asIntN(32, (BigInt(args[0] | 0) * BigInt(args[1] | 0)) >> s));
      }
      case "divfp": {
        // Mirror the VM's DIVFP handler: pre-scale the numerator in 64 bits,
        // then integer-divide. Traps on a zero divisor exactly like `/`.
        if ((args[1] | 0) === 0) throw new Trap("div-by-zero");
        const s = BigInt(args[2] & 31);
        return Number(BigInt.asIntN(32, (BigInt(args[0] | 0) << s) / BigInt(args[1] | 0)));
      }
      case "lerp": {
        // a + mulfp(b - a, t, shift) (M46): fixed-point lerp reusing MULFP's
        // 64-bit intermediate. Mirrors the IR (ADD over a and an MULFP fpop).
        const s = BigInt(args[3] & 31);
        const prod = Number(
          BigInt.asIntN(32, (BigInt((args[1] - args[0]) | 0) * BigInt(args[2] | 0)) >> s),
        );
        return (args[0] + prod) | 0;
      }
      case "isqrt": {
        // Integer square root (M47). Mirrors the VM's h_isqrt / i32.js isqrtI32
        // bit-for-bit: floor(sqrt(x)) on the u32 magnitude (0 when x < 0, via a
        // sign mask), branch-free restoring method over 16 rounds. Never traps.
        const x = args[0] | 0;
        const mask = (x >> 31) >>> 0;
        const n = ((x >>> 0) & ~mask) >>> 0;
        let res = 0 >>> 0;
        let rem = n >>> 0;
        let bit = (1 << 30) >>> 0;
        while (bit !== 0) {
          const t = (res + bit) >>> 0;
          const negGe = rem >= t ? 0xffffffff : 0;
          rem = (rem - ((t & negGe) >>> 0)) >>> 0;
          res = ((res >>> 1) + ((bit & negGe) >>> 0)) >>> 0;
          bit = bit >>> 2;
        }
        return res | 0;
      }
    }
    const fn = this.fns.get(name);
    if (!fn) throw new Error(`reference: unknown function '${name}'`);
    if (this.depth >= CALL_CAP) throw new Trap("call-overflow");
    const frame = new Map();
    fn.parameters.forEach((p, i) => frame.set(p.name.text, { v: args[i], isConst: false }));
    this.depth++;
    const c = this.block(fn.body.statements, { scopes: [frame] });
    this.depth--;
    // Falling off the end (or a bare `return;`) yields 0, as the VM does.
    return c && c.t === "return" ? c.v : 0;
  }

  // ---- statements ---------------------------------------------------------
  // A statement returns undefined on normal completion, else an abrupt
  // completion: { t: "break" | "continue", label } or { t: "return", v }.

  block(statements, env) {
    env.scopes.push(new Map());
    try {
      for (const s of statements) {
        const c = this.exec(s, env);
        if (c) return c;
      }
      return undefined;
    } finally {
      env.scopes.pop();
    }
  }

  exec(node, env, label) {
    if (++this.steps > this.budget) throw new BudgetExceeded();
    if (ts.isBlock(node)) return this.block(node.statements, env);
    if (ts.isVariableStatement(node)) return this.declare(node.declarationList, env);
    if (ts.isExpressionStatement(node)) return this.exprStmt(node.expression, env);
    if (ts.isIfStatement(node)) {
      if (this.ev(node.expression, env) !== 0) return this.exec(node.thenStatement, env);
      return node.elseStatement ? this.exec(node.elseStatement, env) : undefined;
    }
    if (ts.isLabeledStatement(node)) return this.exec(node.statement, env, node.label.text);
    if (ts.isWhileStatement(node)) {
      while (this.ev(node.expression, env) !== 0) {
        const c = this.exec(node.statement, env);
        const out = this.afterBody(c, label);
        if (out.exit) return out.c;
      }
      return undefined;
    }
    if (ts.isDoStatement(node)) {
      do {
        const c = this.exec(node.statement, env);
        const out = this.afterBody(c, label);
        if (out.exit) return out.c;
      } while (this.ev(node.expression, env) !== 0);
      return undefined;
    }
    if (ts.isForStatement(node)) return this.forLoop(node, env, label);
    if (ts.isForOfStatement(node)) return this.forOf(node, env, label);
    if (ts.isSwitchStatement(node)) return this.switchStmt(node, env);
    if (ts.isBreakStatement(node)) return { t: "break", label: node.label && node.label.text };
    if (ts.isContinueStatement(node))
      return { t: "continue", label: node.label && node.label.text };
    if (ts.isReturnStatement(node)) {
      return { t: "return", v: node.expression ? this.ev(node.expression, env) : 0 };
    }
    if (ts.isEmptyStatement(node)) return undefined;
    throw new Error(`reference: unsupported statement ${K[node.kind]}`);
  }

  // What a loop does with its body's completion: an unlabeled break/continue,
  // or one naming this loop's label, is consumed here; anything else (a jump to
  // an outer label, a return) leaves the loop and propagates.
  afterBody(c, label) {
    if (!c) return { exit: false };
    const mine = c.label === undefined || c.label === label;
    if (c.t === "continue" && mine) return { exit: false };
    if (c.t === "break" && mine) return { exit: true, c: undefined };
    return { exit: true, c };
  }

  declare(list, env) {
    const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
    const scope = env.scopes[env.scopes.length - 1];
    for (const d of list.declarations) {
      scope.set(d.name.text, { v: this.ev(d.initializer, env), isConst });
    }
    return undefined;
  }

  forLoop(node, env, label) {
    env.scopes.push(new Map());
    try {
      if (node.initializer) {
        if (ts.isVariableDeclarationList(node.initializer)) this.declare(node.initializer, env);
        else this.exprStmt(node.initializer, env);
      }
      while (!node.condition || this.ev(node.condition, env) !== 0) {
        const c = this.exec(node.statement, env);
        const out = this.afterBody(c, label);
        if (out.exit) return out.c;
        if (node.incrementor) this.exprStmt(node.incrementor, env);
      }
      return undefined;
    } finally {
      env.scopes.pop();
    }
  }

  // `for (const x of arr)` visits the elements in flat (row-major) order; `x`
  // is a copy of the element as it is when its iteration starts.
  forOf(node, env, label) {
    const table = this.constArrays.get(node.expression.text);
    const slot = this.slots.get(node.expression.text);
    if (!table && !(slot && slot.dims.length > 0)) {
      throw new Error("reference: for-of needs an array");
    }
    const list = node.initializer;
    const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
    const name = list.declarations[0].name.text;
    const len = table ? table.length : slot.len;
    for (let k = 0; k < len; k++) {
      const v = table ? table[k] : this.globals[slot.base + k];
      env.scopes.push(new Map([[name, { v, isConst }]]));
      let c;
      try {
        c = this.exec(node.statement, env);
      } finally {
        env.scopes.pop();
      }
      const out = this.afterBody(c, label);
      if (out.exit) return out.c;
    }
    return undefined;
  }

  // Real `switch`: jump to the first matching clause (else `default`), then run
  // on through the following clauses until a break.
  switchStmt(node, env) {
    const v = this.ev(node.expression, env);
    const clauses = node.caseBlock.clauses;
    let start = clauses.findIndex((c) => ts.isCaseClause(c) && this.ev(c.expression, env) === v);
    if (start < 0) start = clauses.findIndex((c) => ts.isDefaultClause(c));
    if (start < 0) return undefined;
    env.scopes.push(new Map());
    try {
      for (let i = start; i < clauses.length; i++) {
        for (const s of clauses[i].statements) {
          const c = this.exec(s, env);
          if (!c) continue;
          if (c.t === "break" && c.label === undefined) return undefined;
          return c;
        }
      }
      return undefined;
    } finally {
      env.scopes.pop();
    }
  }

  // An expression statement: an assignment, `x++` / `x--`, or a call.
  exprStmt(e, env) {
    if (ts.isParenthesizedExpression(e)) return this.exprStmt(e.expression, env);
    // `i++, j--` (a for update): each part in turn, left to right.
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === K.CommaToken) {
      this.exprStmt(e.left, env);
      return this.exprStmt(e.right, env);
    }
    if (ts.isPrefixUnaryExpression(e) || ts.isPostfixUnaryExpression(e)) {
      const op = e.operator === K.PlusPlusToken ? K.PlusToken : K.MinusToken;
      this.update(e.operand, env, (cur) => binop(op, cur, 1));
      return undefined;
    }
    if (ts.isCallExpression(e)) {
      const name = e.expression.text;
      if (DRAW[name]) {
        const [tag] = DRAW[name];
        // Arguments first (left to right; one may trap or call), then the cap
        // check — the VM's EMIT tests it with the arguments already pushed.
        const args = e.arguments.map((a) => this.ev(a, env));
        if (this.draw.length + 1 + args.length > DRAW_CAP) throw new Trap("draw-overflow");
        this.draw.push(tag, ...args);
      } else {
        this.call(e, env);
      }
      return undefined;
    }
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === K.EqualsToken) {
        // Subscript first, then the value, then the store.
        const left = unparen(e.left);
        if (ts.isElementAccessExpression(left)) {
          const i = this.elemIndex(left, env);
          this.globals[i] = this.ev(e.right, env);
        } else {
          this.writeName(left.text, this.ev(e.right, env), env);
        }
        return undefined;
      }
      if (op === K.AmpersandAmpersandEqualsToken) {
        this.update(e.left, env, (cur) => cur && this.ev(e.right, env));
        return undefined;
      }
      if (op === K.BarBarEqualsToken) {
        this.update(e.left, env, (cur) => cur || this.ev(e.right, env));
        return undefined;
      }
      if (COMPOUND.has(op)) {
        this.update(e.left, env, (cur) => binop(COMPOUND.get(op), cur, this.ev(e.right, env)));
        return undefined;
      }
    }
    throw new Error(`reference: unsupported expression statement ${K[e.kind]}`);
  }

  // `target = f(target)`: the target is resolved once (its subscript evaluated
  // once), read, then `f` runs (which may evaluate a right-hand side), then the
  // result is stored to the place resolved at the start.
  update(target, env, f) {
    target = unparen(target); // `(a)++`, `(arr[i]) += 1`
    if (ts.isElementAccessExpression(target)) {
      const i = this.elemIndex(target, env);
      const cur = this.globals[i];
      this.globals[i] = f(cur);
    } else {
      const cur = this.readName(target.text, env);
      this.writeName(target.text, f(cur), env);
    }
  }
}
