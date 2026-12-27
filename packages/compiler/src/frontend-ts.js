// TypeScript-subset front-end (M2).
//
// Replaces the hand-written parser: developers write a strict, Wasm-friendly
// subset of real TypeScript in a `.ts2` file, and this walks the TypeScript
// Compiler API's AST to produce the same IR the code generator consumes
// (`{ globals, globalIndex, stmts }`). Anything outside the subset is a
// CompileError — the point is that only statically-typed, i32-shaped logic
// compiles, so the output can run on the integer stack VM.
//
// Subset:
//   let hp: i32;                       // module-level state slots (declaration
//   let atk: i32;                      //   order = global index order)
//   let alive: boolean;                // an i32 too: 0 or 1 (M85, boolean.js)
//   function dmg(a: i32, d: i32): i32 {// user-defined function (M6): typed
//     let x: i32 = a - d;              //   params + locals; returns a value or void
//     return max(x, 1);
//   }
//   export function tick(): void {     // exactly one entry function named tick
//     let got: i32 = dmg(atk, 3);      // local variable + user call
//     hp = max(hp - got, 0);           // assignment to a state slot
//     for (let i: i32 = 0; i < 3; i = i + 1) { ... }   // for loop (-> while)
//     if (hp <= 0) { ... } else { ... }
//   }
// Expressions: + - * / % and ** by a constant, unary - and !, comparisons (== ===
//   != !== < <= > >=), logical && || (see note), min(a,b), max(a,b) and the other
//   built-ins, Math.* (math.js), array.length, user function calls, integer
//   literals, true and false, state/local identifiers, parentheses.
// Statements: assignment (incl. compound += -= *= /= %= &&= ||=), local `let` decls,
//   draw calls, if/else, while, for, return, blocks.
// Not supported (clear error): other types, any/unions, floats, strings, objects,
//   methods. docs/language.md has the whole subset.
//
// Functions (M6): compile to a real VM call frame (CALL/RET). Params and locals
// live frame-relative on the operand stack (LOADL/STOREL); a call pushes a
// return frame. `tick()` is the entry (no params, returns void); other
// functions take i32 or boolean params and return one of them or void. Each is flattened
// independently, so the per-build control-flow obfuscation applies to all of
// them. Locals shadow same-named globals inside a function.
//
// Note on && / || and ?: (M16): they keep TypeScript's semantics — the right
// operand of &&/|| runs only when the left one does not decide the result, the
// result is the value of the operand that decided it (M85), and only the
// selected arm of ?: runs. codegen picks the lowering per node: when
// the skipped part is pure and cannot trap, a branch-free integer form (no
// jumps); when it could trap (division, a bounds-checked subscript) or has a
// side effect (a user call), a real short-circuit whose jumps stay inside the
// expression. Either way an expression is one stack-balanced value, which the
// control-flow-flattening generator relies on.
//
// Array subscripts are bounds-checked per dimension (M16): a constant subscript
// at compile time, a dynamic one at run time (out of range -> bad-global trap),
// so `board[N]` can never reach the next state slot.

import ts from "typescript";
import { DRAW, ROUNDING } from "./opcodes.js";
import { mayTrapOrEffect, irHasCall, isLeafOperand } from "./codegen.js";
import {
  foldI32Bin,
  foldI32Unary,
  foldFixedPointBin,
  foldMulDiv,
  isqrtI32,
  powI32,
  DIV_BY_ZERO,
} from "./i32.js";
import { hashString, hashBytes, finalizerKey } from "./hash.js";
import { readMathCall, mathValueError, roundingAround } from "./math.js";
import {
  NUMBER,
  TEXT,
  TYPES,
  asBoolean,
  asNumber,
  canBeConfused,
  hasCall,
  holding,
  isBoolean,
  isMixed,
  valuesOf,
  widened,
} from "./boolean.js";

// Draw intrinsics usable as statements: name -> { tag, argc }. No prototype:
// it is indexed by names from the source, and `toString` is not a draw call.
const DRAW_FNS = {
  __proto__: null,
  clear: { tag: DRAW.CLEAR, argc: 1 }, // clear(color)
  rect: { tag: DRAW.RECT, argc: 5 }, //   rect(x, y, w, h, color)
  number: { tag: DRAW.NUMBER, argc: 4 }, // number(x, y, value, color)
};

// Built-in pure helper functions. These cannot be redefined by a user function
// and may be used in constant expressions. abs/sign take 1 arg, clamp takes 3;
// min/max take 2 (handled alongside these in call()/evalConst()). Most lower to
// existing IR (min/max/compare) as compile-time macros, not real call frames.
// The fixed-point pair mulfp/divfp (M40) are the exception: they take 3 args
// and lower to a single dedicated VM opcode (MULFP/DIVFP) with a 64-bit
// intermediate, so a Q(shift) multiply/divide keeps the high bits a plain i32
// MUL/DIV would drop. They are still pure (divfp traps on /0, like DIV) and so
// constant-foldable. See docs/bytecode.md and examples/recipes/fixed-point/.
const BUILTIN_PURE = new Set([
  "min",
  "max",
  "min3",
  "max3",
  "abs",
  "sign",
  "clamp",
  "avg",
  "mulfp",
  "divfp",
  // Fixed-point conversions (M46). tofp(x, shift) = x << shift (integer -> Q(shift));
  // fromfp(x, shift) = round(Q(shift) -> integer) = (x + half) >> shift, half being
  // the compile-time 1<<(shift-1) (0 when shift==0). Both require a CONSTANT shift so
  // `half` folds and the shift stays in 0..31. lerp(a, b, t, shift) = a + mulfp(b-a,
  // t, shift): fixed-point linear interpolation with a Q(shift) parameter t, reusing
  // the MULFP opcode's 64-bit intermediate so (b-a)*t does not overflow. All lower to
  // existing IR; see docs/bytecode.md and examples/recipes/fixed-point/.
  "tofp",
  "fromfp",
  "lerp",
  // Integer square root (M47): isqrt(x) = floor(sqrt(x)) for x >= 0, 0 for x < 0.
  // Unlike the macros above it does NOT lower to existing ops — the bit-by-bit
  // method can't be an expression tree without exponential blow-up — so it lowers
  // to a dedicated ISQRT opcode (vm.rs h_isqrt). Still pure, total (never traps)
  // and constant-foldable (i32.js isqrtI32). See docs/bytecode.md.
  "isqrt",
  // hash() reduces a string/char-code sequence to an i32 (FNV-1a + triple32,
  // M43). It is pure and foldable but handled specially in call() because a
  // `hash("literal")` form accepts a multi-char string literal (which the
  // subset otherwise rejects) and folds entirely at compile time — no plaintext
  // string reaches the bytecode. See src/hash.js and docs/design/hash-reduction.md.
  "hash",
]);

// A user function's frame size beyond its params: CALL's `nlocals` operand is
// one byte (docs/bytecode.md).
const MAX_FN_LOCALS = 255;
// Its argument count is one byte too.
const MAX_FN_PARAMS = 255;
// Slot indices are u16 in the bytecode, and so is the module's slot count.
const MAX_STATE_SLOTS = 65535;
const INT_MAX = 0x7fffffff;
// The longest source line an error frame shows whole.
const MAX_FRAME_WIDTH = 160;

/**
 * A compile failure that points at the offending source. Beyond the message it
 * carries `line`/`column` (1-based) and a `frame`: the source line with a caret
 * under the column, so a developer sees *where* the subset was violated, not
 * just that it was. `message` includes the frame when a position is known.
 */
export class CompileError extends Error {
  constructor(msg, pos) {
    const loc = pos ? ` (line ${pos.line}${pos.column != null ? `:${pos.column}` : ""})` : "";
    const frame = pos && pos.frame ? `\n\n${pos.frame}` : "";
    super(`ts2vault: ${msg}${loc}${frame}`);
    this.name = "CompileError";
    this.reason = msg; // the message without location/frame decoration
    this.line = pos ? pos.line : undefined;
    this.column = pos ? pos.column : undefined;
    this.frame = pos ? pos.frame : undefined;
  }
}

/**
 * Did this error come from running out of JavaScript stack? The compiler walks
 * the program recursively, so an expression nested thousands of levels deep ends
 * here. (Firefox names it InternalError, "too much recursion".)
 */
export function isStackOverflow(e) {
  return e instanceof Error && /call stack|too much recursion/i.test(e.message);
}

export const TOO_DEEP =
  "nested too deeply for the compiler (a very long expression, `else if` chain or `switch`); split it into several statements or functions";

const parse = (src) =>
  ts.createSourceFile(
    "game.ts2",
    src,
    ts.ScriptTarget.Latest,
    /*setParentNodes*/ true,
    ts.ScriptKind.TS,
  );

/**
 * Parse ts2vault TypeScript-subset source into the IR.
 * @param {string} src
 * @returns {{ globals: string[], globalIndex: Map<string,number>,
 *   stmts: any[], tickLocals: number,
 *   functions: Array<{ name: string, nparams: number, nlocals: number,
 *     stmts: any[] }>,
 *   positionOf: (fn: string) => { line: number, column: number, frame: string } }}
 *   `stmts` is the tick() body; `tickLocals` the number of local slots it uses
 *   (0 for code that declares none). `functions` are the other user functions.
 *   `positionOf` says where a function, tick() included, is declared, for errors
 *   found after this pass.
 */
export function compileSource(src, opts = {}) {
  let sf;
  try {
    sf = parse(src);
  } catch (e) {
    if (isStackOverflow(e)) throw new CompileError(TOO_DEEP, tooDeepAt(src));
    throw e;
  }

  // Surface hard syntax errors (unbalanced braces, etc.) rather than silently
  // walking a broken tree. parseDiagnostics is not in the public .d.ts but is
  // stable in practice; guard defensively.
  const diags = sf.parseDiagnostics;
  if (diags && diags.length) {
    const d = diags[0];
    const pos = d.start != null ? positionInfo(sf, d.start) : undefined;
    throw new CompileError(ts.flattenDiagnosticMessageText(d.messageText, "\n"), pos);
  }

  const b = new Builder(sf, {
    srcMap: opts.srcMap !== false,
    hashSeed: opts.hashSeed,
  });
  try {
    b.run();
  } catch (e) {
    if (isStackOverflow(e)) throw new CompileError(TOO_DEEP, b.position(b.at));
    throw e;
  }
  return {
    globals: b.globals,
    globalIndex: b.globalIndex,
    stmts: b.stmts,
    tickLocals: b.tickLocals,
    functions: b.functions,
    positionOf: (fn) => b.position(b.fnNames.get(fn)),
  };
}

// Build a { line, column, frame } for a source offset. `frame` is the offending
// source line plus a caret line pointing at the column, e.g.:
//
//     3 | hp = max(hp - atk, 0.5);
//       |                     ^
//
function positionInfo(sf, pos) {
  const { line, character } = sf.getLineAndCharacterOfPosition(pos);
  return framePosition(sf.getFullText(), line + 1, character + 1);
}

/** The same for a 1-based line and column of `text`. */
export function framePosition(text, line, column) {
  let srcLine = (text.split(/\r?\n/)[line - 1] ?? "").replace(/\t/g, " ");
  let caret = column - 1;
  // A generated table or a switch on one line: show the part around the caret.
  if (srcLine.length > MAX_FRAME_WIDTH) {
    const from = Math.max(0, caret - (MAX_FRAME_WIDTH >> 1));
    const to = from + MAX_FRAME_WIDTH;
    const head = from > 0 ? "..." : "";
    const tail = to < srcLine.length ? "..." : "";
    srcLine = head + srcLine.slice(from, to) + tail;
    caret += head.length - from;
  }
  const gutter = `${line} | `;
  const pad = " ".repeat(gutter.length + caret);
  return { line, column, frame: `${gutter}${srcLine}\n${pad}^` };
}

// Where the source becomes too deep even to parse: the end of the shortest
// prefix that already is. Depth only grows along the text, so a binary search
// finds it in a few parses.
function tooDeepAt(text) {
  let ok = 0;
  let bad = text.length;
  while (bad - ok > 1) {
    const mid = (ok + bad) >> 1;
    try {
      parse(text.slice(0, mid));
      ok = mid;
    } catch (e) {
      if (!isStackOverflow(e)) throw e;
      bad = mid;
    }
  }
  const lines = text.slice(0, ok).split("\n");
  return framePosition(text, lines.length, lines[lines.length - 1].length + 1);
}

class Builder {
  constructor(sf, { srcMap = true, hashSeed } = {}) {
    this.sf = sf;
    // M36: when on (default), tag each IR node with its `.ts2` source position
    // so the assembler can build a pc->{line,col} table for runtime trap
    // reporting. Off => no `.src` is attached, so no source markers flow
    // downstream and the emitted module bytes are provably unchanged (the guard
    // the byte-identical tests compile both ways against).
    this.srcMapEnabled = srcMap;
    // M43-B: per-build finalizer key for hash() (see hash.js). A 0/undefined
    // seed => no key => the original unkeyed triple32 (dev/default + goldens
    // unchanged). The SAME key keys both paths of hash() in this build — the
    // compile-time literal fold (hashString) and the runtime unroll in
    // hashCall — so `hash(input) === hash("literal")` still matches, while the
    // per-build constants differ so analysis doesn't carry across builds.
    this.hashKey = hashSeed ? finalizerKey(hashSeed >>> 0) : undefined;
    this.globals = [];
    this.globalIndex = new Map();
    // Fixed-size arrays: name -> { base, len }. An array occupies `len`
    // consecutive slots in the globals window starting at `base`; element
    // access compiles to base+index indexed load/store (LOADI/STOREI).
    this.arrays = new Map();
    // Module-level compile-time constants: name -> i32 value. A reference to a
    // const inlines its value (no runtime slot), so consts are free. Declared
    // with `const`, initialized by a constant expression over literals and
    // earlier consts.
    this.consts = new Map();
    // Module-level constant arrays: name -> { values: i32[], len }. Declared as
    // `const K: i32[] = [a, b, ...]` (or `const K: i32[N] = [...]`). Immutable,
    // compile-time data — like a TS `const` lookup table. A read `K[i]` with a
    // constant index folds to the literal; a dynamic index lowers to a
    // bounds-checked selection over the values (no runtime slot, no new VM op),
    // so a const array is free. M42: lets a TS `const [...]` table port as-is.
    this.constArrays = new Map();
    // What the top-level variables, the elements of the arrays, and the consts can be: a
    // boolean, a number or either (valuesOf() in boolean.js).
    this.values = new Map();
    // Top-level enums: name -> Map(member -> i32). Members fold like consts; an
    // `E.Member` access resolves to its value (no runtime slot, no object).
    this.enums = new Map();
    // Every enum declaration: name -> node. A const may name an enum declared
    // further down, which is then evaluated on the spot.
    this.enumNodes = new Map();
    // The enum whose initializers are being evaluated: { name, node, members,
    // usedAt }. Its members are in scope, bare (`A`) or qualified (`E.A`), and the
    // ones evaluated so far have a value. `usedAt` is the const's reference that
    // asked for it, if that came before the declaration.
    this.enumScope = null;
    // Names of the top-level consts that have no value yet.
    this.pendingConsts = new Set();
    // Every top-level declaration: name -> { kind, node }.
    this.topLevel = new Map();
    this.stmts = []; // tick() body
    this.tickLocals = 0; // local slot count used by tick()
    this.tickSeen = false;
    // User functions (besides tick): name -> signature. Collected first so
    // bodies may call functions declared later (forward references).
    this.sigs = new Map(); // name -> { nparams, node }
    this.functions = []; // [{ name, nparams, nlocals, stmts }]
    this.fnNames = new Map(); // function name -> its identifier node
    this.at = sf; // the declaration or statement being compiled
    // Active local scope while parsing a function/tick body. null at top level.
    // `names` maps a local/param name to its frame slot; `count` is the next
    // free slot (params occupy 0..nparams-1, locals grow after).
    this.scope = null;
  }

  position(node) {
    return positionInfo(this.sf, node.getStart(this.sf));
  }

  err(node, msg) {
    return new CompileError(msg, this.position(node));
  }

  // M36: stamp a built IR node with the 1-based source position of the TS node
  // it came from, unless it already carries one (a more precise inner build, or
  // a child object reused by an outer erasure, keeps its own). No-op when the
  // feature is off, when `r` isn't a fresh object, or when `node` has no usable
  // position. The `.src` rides on the IR only; it emits zero bytes (the
  // assembler skips the source markers codegen derives from it).
  attachSrc(r, node) {
    if (!this.srcMapEnabled) return;
    if (!r || typeof r !== "object" || r.src !== undefined) return;
    const start = node.getStart(this.sf);
    const { line, character } = this.sf.getLineAndCharacterOfPosition(start);
    r.src = { line: line + 1, col: character + 1 };
  }

  run() {
    this.checkTopLevel();
    // Pass 0: evaluate the top-level `enum` and `const` declarations, in source
    // order, so that either may use an earlier one of either kind. Both are
    // compile-time values (inlined at use), not runtime slots.
    for (const st of this.sf.statements) {
      if (ts.isEnumDeclaration(st)) this.enumNodes.set(st.name.text, st);
    }
    for (const st of this.sf.statements) {
      if (ts.isEnumDeclaration(st)) this.collectEnum(st);
      else if (ts.isVariableStatement(st) && this.isConst(st)) this.collectConst(st);
    }
    // Pass 1: collect all top-level `let` state declarations (any order).
    for (const st of this.sf.statements) {
      if (ts.isVariableStatement(st) && !this.isConst(st)) this.collectState(st);
    }
    // Pass 2: collect function signatures (names + arities), so a body can call
    // a function declared further down. `tick` is the entry, not a callable.
    for (const st of this.sf.statements) {
      if (!ts.isFunctionDeclaration(st)) continue;
      if (!st.name) throw this.err(st, "functions must be named");
      const name = st.name.text;
      if (name === "tick") continue;
      this.collectSig(st);
    }
    // Pass 3: find and walk every function body, then the single tick().
    for (const st of this.sf.statements) {
      if (ts.isVariableStatement(st)) continue; // handled
      if (ts.isEnumDeclaration(st)) continue; // handled in Pass 0
      if (ts.isFunctionDeclaration(st)) {
        if (st.name && st.name.text === "tick") this.collectTick(st);
        else this.collectFunction(st);
        continue;
      }
      if (st.kind === ts.SyntaxKind.EndOfFileToken) continue;
      throw this.err(
        st,
        "only `let <name>: i32;` state declarations, `const`/`enum` definitions, `function name(...)` definitions, and one `tick()` are allowed at the top level",
      );
    }
    if (!this.tickSeen) {
      throw new CompileError("no `tick()` function found");
    }
  }

  // Checks on the top level as a whole, before anything is evaluated: which
  // declarations are exported or `declare`d, and that no name is declared twice.
  // State, consts, const arrays, enums and functions share one namespace, as in
  // TS. Their passes run at different times, so without this a clash between two
  // kinds would silently resolve to whichever is looked up first.
  checkTopLevel() {
    const names = this.topLevel;
    const declare = (node, id, kind) => {
      if (!id || !ts.isIdentifier(id)) return; // the declaration's own pass reports it
      const name = id.text;
      const first = names.get(name);
      if (!first) {
        names.set(name, { kind, node });
        return;
      }
      if (first.kind !== kind) {
        const { line } = this.position(first.node);
        throw this.err(
          node,
          `'${name}' is already declared as ${first.kind === "enum" ? "an" : "a"} ${first.kind} (line ${line}); state, constants, enums and functions share one namespace`,
        );
      }
      if (kind === "state slot") throw this.err(node, `duplicate state slot: ${name}`);
      if (name === "tick") throw this.err(node, "more than one `tick()` function");
      throw this.err(node, `duplicate ${kind} '${name}'`);
    };
    for (const st of this.sf.statements) {
      this.checkModifiers(st);
      if (ts.isEnumDeclaration(st)) {
        declare(st, st.name, "enum");
      } else if (ts.isFunctionDeclaration(st)) {
        declare(st, st.name, "function");
      } else if (ts.isVariableStatement(st)) {
        const kind = this.isConst(st) ? "const" : "state slot";
        for (const d of st.declarationList.declarations) {
          declare(d, d.name, kind);
          if (kind === "const" && ts.isIdentifier(d.name)) this.pendingConsts.add(d.name.text);
        }
      }
    }
  }

  // The words in front of a declaration (`export`, `async`, `declare`,
  // decorators, ...). The subset has two: `export` on tick(), and `const enum`,
  // which means the same as `enum` here. Anything else changes what the
  // declaration means in TS, so ignoring it would misrepresent the program.
  checkModifiers(node) {
    const isTick = ts.isFunctionDeclaration(node) && node.name && node.name.text === "tick";
    for (const m of node.modifiers || []) {
      if (m.kind === ts.SyntaxKind.ConstKeyword && ts.isEnumDeclaration(node)) continue;
      const isExport =
        m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword;
      if (isExport && isTick) continue;
      if (isExport) {
        throw this.err(
          m,
          "only `tick()` may be exported; the host reads and writes state slots by name, and nothing else is visible outside the module",
        );
      }
      throw this.err(m, `\`${m.getText(this.sf)}\` is not supported here`);
    }
  }

  // Function syntax that TS allows and the subset does not: the declaration
  // would compile as if it were not there.
  checkFunctionSyntax(fn) {
    if (fn.asteriskToken) {
      throw this.err(fn.asteriskToken, "generator functions (`function*`) are not supported");
    }
    if (fn.typeParameters) {
      throw this.err(
        fn.typeParameters[0],
        "type parameters (generics) are not supported; every value is an i32 or a boolean",
      );
    }
  }

  // --- function signatures + bodies ---

  collectSig(fn) {
    const name = fn.name.text;
    if (DRAW_FNS[name] || BUILTIN_PURE.has(name)) {
      throw this.err(fn, `'${name}' is a built-in and cannot be redefined`);
    }
    this.checkFunctionSyntax(fn);
    // CALL carries the argument count in one byte.
    if (fn.parameters.length > MAX_FN_PARAMS) {
      throw this.err(
        fn.parameters[MAX_FN_PARAMS],
        `function '${name}' takes ${fn.parameters.length} parameters; the VM allows at most ${MAX_FN_PARAMS} — pass them through a state array`,
      );
    }
    for (const p of fn.parameters) {
      if (!ts.isIdentifier(p.name)) {
        throw this.err(p, "parameters must be plain identifiers");
      }
      if (p.name.text === "this") {
        throw this.err(p, "a `this` parameter is not supported (there are no objects)");
      }
      if (p.modifiers && p.modifiers.length) {
        throw this.err(p, `\`${p.modifiers[0].getText(this.sf)}\` is not supported on a parameter`);
      }
      if (p.questionToken) {
        throw this.err(p, "optional parameters are not supported; every argument is required");
      }
      if (!p.type || !this.scalarType(p.type)) {
        throw this.err(p, `parameter '${p.name.getText(this.sf)}' must be typed i32 or boolean`);
      }
      if (p.initializer) {
        throw this.err(p, "default parameter values are not supported");
      }
      if (p.dotDotDotToken) {
        throw this.err(p, "rest parameters are not supported");
      }
    }
    // Return type must be either `i32` or `boolean` (a value function) or `void` (a
    // side-effect function, callable only as a statement). An absent type is
    // ambiguous and rejected so the intent is always explicit in the source.
    if (!fn.type) {
      throw this.err(
        fn,
        `function '${name}' must declare a return type: ): i32, ): boolean or ): void`,
      );
    }
    const isVoid = fn.type.kind === ts.SyntaxKind.VoidKeyword;
    const returns = isVoid ? "void" : this.scalarType(fn.type);
    if (!returns) throw this.err(fn.type, `function '${name}' must return i32, boolean or void`);
    const params = fn.parameters.map((p) => ({
      name: p.name.text,
      type: this.scalarType(p.type),
    }));
    this.sigs.set(name, { nparams: params.length, params, node: fn, isVoid, returns });
  }

  collectFunction(fn) {
    const name = fn.name.text;
    const sig = this.sigs.get(name);
    if (!fn.body) throw this.err(fn, `function '${name}' needs a body`);
    this.fnNames.set(name, fn.name);

    // Fresh scope: params are slots 0..nparams-1. Params and the body's
    // top-level declarations share one block (as in TS, `function f(x) { let x }`
    // redeclares x).
    const prev = this.scope;
    this.scope = newFunctionScope(sig.returns, name);
    fn.parameters.forEach((p, i) => {
      this.declareLocal(p, p.name.text, { values: TYPES[sig.params[i].type] });
    });
    this.prescan(fn.body.statements);
    // TS (even with strictNullChecks off, as the shipped tsconfig has it):
    // "A function whose declared type is neither 'void' nor 'any' must return
    // a value." Falling off the end of a function that returns on SOME path
    // yields 0 here (TS allows it without strictNullChecks).
    if (!sig.isVoid && !containsReturn(fn.body)) {
      throw this.err(
        fn.name,
        `function '${name}' is declared to return ${sig.returns} but never returns a value — add \`return expr;\` (or declare it \`: void\`)`,
      );
    }
    const stmts = fn.body.statements.map((s) => this.stmt(s));
    const nlocals = this.scope.count - sig.nparams; // slots beyond the params
    this.scope = prev;
    // CALL carries the frame size in one byte. Every declaration has its own
    // slot (M18), so count them all, nested blocks included.
    if (nlocals > MAX_FN_LOCALS) {
      throw this.err(
        fn.name,
        `function '${name}' declares ${nlocals} locals (counting every block, plus internal temps); the VM allows at most ${MAX_FN_LOCALS} — split it into smaller functions`,
      );
    }

    this.functions.push({ name, nparams: sig.nparams, nlocals, stmts });
  }

  // --- block scopes (M18) ---------------------------------------------------
  //
  // Locals follow TypeScript's lexical (block) scoping. A function's scope is a
  // stack of blocks; each block maps a name to { slot, isConst }. A name is
  // visible from its declaration to the end of its block, may be redeclared in
  // a sibling block, and may shadow an outer local or a global. Every
  // declaration gets its own frame slot (slots are never reused, so a value can
  // never leak between two bindings that happen to share a name).
  //
  // Each block is pre-scanned for the `let`/`const` names it declares. Until
  // its declaration runs, such a name is `pending`: referring to it is TS's
  // temporal-dead-zone error (`x = 1; let x = 2;` or `let x = x;`), not a
  // reference to an outer x. A name declared in one `case` of a switch is
  // `dead` in the following cases: TS scopes it to the whole switch, but it was
  // never initialized there (a ReferenceError at run time), so it is rejected.

  // Push a block, pre-scanning `statements` for the names it will declare.
  pushBlock(statements) {
    this.scope.blocks.push(newBlock());
    if (statements) this.prescan(statements);
  }

  popBlock() {
    this.scope.blocks.pop();
  }

  // Run `fn` inside a fresh block; always pops, even if `fn` throws.
  withBlock(statements, fn) {
    this.pushBlock(statements);
    try {
      return fn();
    } finally {
      this.popBlock();
    }
  }

  // Record the `let`/`const` names declared directly in `statements` as
  // pending in the innermost block.
  prescan(statements) {
    const b = this.innermostBlock();
    for (const s of statements) {
      if (ts.isVariableStatement(s)) {
        for (const d of s.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) b.pending.add(d.name.text);
        }
      }
    }
  }

  innermostBlock() {
    return this.scope.blocks[this.scope.blocks.length - 1];
  }

  // Declare a local/param in the innermost block; returns its frame slot. `values` is what
  // it can be, as in valuesOf(), and `inferredFrom` its declaration if that names no type.
  declareLocal(node, name, { isConst = false, values = NUMBER, inferredFrom } = {}) {
    if (!this.scope) throw this.err(node, "local declared outside a function");
    const b = this.innermostBlock();
    if (b.names.has(name) || b.dead.has(name)) {
      throw this.err(
        node,
        `duplicate local '${name}' in the same block (TS: cannot redeclare a block-scoped variable)`,
      );
    }
    b.pending.delete(name);
    const slot = this.scope.count++;
    b.names.set(name, { slot, isConst, values, inferredFrom });
    return slot;
  }

  // A frame slot with no name (the switch discriminant, a for-of index, the
  // element-store index temp). It is never visible to user code.
  allocSlot() {
    return this.scope.count++;
  }

  // Resolve a name to its innermost visible local binding, or undefined (it is
  // then a const/global). Throws on a reference into the TDZ.
  lookupLocal(name, node) {
    if (!this.scope) return undefined;
    const bs = this.scope.blocks;
    for (let i = bs.length - 1; i >= 0; i--) {
      const b = bs[i];
      const hit = b.names.get(name);
      if (hit) return hit;
      if (b.pending.has(name)) {
        throw this.err(
          node,
          `'${name}' is used before its declaration (it is declared later in this block; TS rejects this — the temporal dead zone)`,
        );
      }
      if (b.dead.has(name)) {
        throw this.err(
          node,
          `'${name}' is declared in another \`case\` of this switch; it is never initialized here (a ReferenceError in TS) — wrap each case body in { } and declare it where it is used`,
        );
      }
    }
    return undefined;
  }

  // `await using` sets the Const bit too, next to its own: compare the whole
  // field.
  isConst(vs) {
    return isConstList(vs.declarationList);
  }

  // The error for a name that is something else than its use needs, or null when
  // the name is unknown. `used` completes "'x' is a local i32 here, not ...". A
  // local hides every top-level name, so it is asked first: `b[1]` with a
  // parameter `b` must not reach a state array of that name.
  misused(node, name, used) {
    const local = this.lookupLocal(name, node);
    const what = local
      ? `a local ${local.values & NUMBER ? "i32" : "boolean"}`
      : this.isEnumMember(name)
        ? "a member of this enum"
        : this.arrays.has(name)
          ? "a state array"
          : this.globalIndex.has(name)
            ? "a state slot"
            : this.constArrays.has(name)
              ? "a const array"
              : this.consts.has(name)
                ? "a const"
                : this.enums.has(name)
                  ? "an enum"
                  : this.sigs.has(name)
                    ? "a function"
                    : this.topLevel.get(name)?.kind === "state slot"
                      ? "a state slot" // not laid out yet, while a constant is evaluated
                      : null;
    return what && this.err(node, `'${name}' is ${what} here, not ${used}`);
  }

  // Is `name` a member of the enum whose initializers are being evaluated? All of its
  // members are in scope there, also the later ones, and hide an outer name.
  isEnumMember(name) {
    const members = this.enumScope ? this.enumScope.node.members : [];
    return members.some((m) => ts.isIdentifier(m.name) && m.name.text === name);
  }

  // Is this an assertion the subset erases: `e!`, `e as i32`, `e satisfies boolean`,
  // `<i32>e`? An assertion to any other type is an error, since the value stays what
  // it is whatever the source claims.
  isErasedAssertion(node) {
    if (ts.isNonNullExpression(node)) return true;
    if (
      !ts.isAsExpression(node) &&
      !ts.isSatisfiesExpression(node) &&
      !ts.isTypeAssertionExpression(node)
    ) {
      return false;
    }
    if (!this.scalarType(node.type)) {
      throw this.err(
        node.type,
        `a type assertion may only name i32 or boolean (every value is one of them)${typeHint(node.type)}`,
      );
    }
    return true;
  }

  // The value of `e as i32` and the like, which is that of `e`. `lower` evaluates it.
  asserted(node, lower) {
    const value = lower(node.expression);
    const to = node.type && this.scalarType(node.type);
    if (to === "boolean" && !isBoolean(node.expression, this)) {
      throw this.err(
        node,
        `an assertion does not turn a number into a boolean; instead of it, write ${this.booleanFor(node.expression)}`,
      );
    }
    // TypeScript lets this pass, and has false where `=== 0` then sees 0 here. It does
    // report a plain boolean `as i32`.
    if (to === "i32" && isMixed(valuesOf(node.expression, this))) {
      throw this.err(
        node,
        `an assertion does not turn a boolean into a number, and this value can be one; instead of it, write ${this.numberFor(node.expression)}`,
      );
    }
    return value;
  }

  // --- booleans (M85, boolean.js) ---

  // Refuse a number where a boolean is wanted. `what` names the place, which is
  // reached only once `node` is lowered: its own errors come first.
  requireBoolean(node, what, hint = "") {
    const values = valuesOf(node, this);
    if (!(values & NUMBER)) return;
    throw this.err(
      node,
      `${what} is a boolean, and this value ${isMixed(values) ? "can be" : "is"} a number; write ${this.booleanFor(node)}${hint}`,
    );
  }

  // Refuse a value that may be a boolean or a number where a number is wanted. TypeScript
  // often does not report it: without strictNullChecks `a > b && n` is a number to it,
  // and after `k == 0` so is k. A plain boolean it does report, so that is let through.
  requireNumber(node, what) {
    if (!isMixed(valuesOf(node, this))) return;
    throw this.err(
      node,
      `${what} is a number, and this value can be a boolean; write ${this.numberFor(node)}`,
    );
  }

  requireType(type, node, what, hint) {
    if (type === "boolean") this.requireBoolean(node, what, hint);
    if (type === "i32") this.requireNumber(node, what);
  }

  booleanFor(node) {
    const text = asBoolean(node, this);
    if (text) return `\`${text}\``;
    return isMixed(valuesOf(node, this)) ? "`!!(...)` around it" : "a comparison, such as `x != 0`";
  }

  numberFor(node) {
    if (valuesOf(node, this) & TEXT)
      return "the code of the character as a number, such as 65 for 'A', and `+(...)` around it all";
    const text = asNumber(node, this);
    return text ? `\`${text}\`` : "`+(...)` around it";
  }

  // The value of a constant expression, unless TypeScript takes it for any number: of a
  // const with a type, or a length. It rejects a comparison of the others with 0.
  knownValue(node) {
    if (ts.isIdentifier(node) && this.topLevel.get(node.text)?.node.type) return undefined;
    if (ts.isPropertyAccessExpression(node) && node.name.text === "length") return undefined;
    return this.tryEvalConst(node);
  }

  // What the variable that `id` names can be, or an element of that array.
  valuesOfName(id) {
    if (this.isEnumMember(id.text)) return NUMBER;
    return this.lookupLocal(id.text, id)?.values ?? this.values.get(id.text) ?? NUMBER;
  }

  // How the declaration of a variable or a table could go on after its name.
  exampleOf({ type }) {
    const array = type && (ts.isArrayTypeNode(type) || this.arrayType(type));
    if (array) {
      const element = array.element ?? this.scalarType(type.elementType);
      return element === "boolean" ? ": boolean[] = [true, false]" : ": i32[] = [1, 2, 3]";
    }
    return type && this.scalarType(type) === "boolean" ? ": boolean = false" : ": i32 = 0";
  }

  returnsBoolean(fn) {
    return this.sigs.get(fn)?.returns === "boolean";
  }

  // Check a new value for `target`, a variable or an array element. `node` is the whole
  // assignment (or `target++`), `op` its operator unless that is `=`, and `value` its right
  // side once lowered.
  checkStored(target, op, node, value) {
    let root = target;
    while (ts.isElementAccessExpression(root)) root = root.expression;
    const values = this.valuesOfName(root);
    if (isMixed(values)) return;
    const name = target.getText(this.sf);
    const stores = op === undefined || op === "AND" || op === "OR";
    if (values & NUMBER) {
      if (stores) this.requireNumber(node.right, `'${name}'`);
      return;
    }
    const hint = this.numbersInstead(root);
    if (stores) {
      this.requireBoolean(node.right, `'${name}'`, hint);
      return;
    }
    throw this.err(
      node,
      `'${name}' is a boolean, and \`${operatorText(node, this.sf)}\` makes a number of it; ${this.booleanUpdate(op, target, node.right, value) ?? `assign true, false or a comparison${hint}`}`,
    );
  }

  // What to write for `target op= right` on a boolean, where `op` has a logical twin.
  booleanUpdate(op, target, right, value) {
    const name = target.getText(this.sf);
    if (op === "BXOR") {
      if (hasCall(target)) {
        return "compare with `!=` instead, with the index in a const first so that it is computed once";
      }
      if (this.tryEvalConst(right) === 1) return `write \`${name} = !${name}\``;
      const other = isBoolean(right, this) ? "..." : (asBoolean(right, this) ?? "... != 0");
      return `write \`${name} = ${name} != (${other})\``;
    }
    const logical = { BAND: "&&=", BOR: "||=" }[op];
    if (!logical) return undefined;
    const skips = mayTrapOrEffect(value)
      ? `. It skips the right side if '${name}' is already ${op === "BOR"}; where that side must always run, put it in a const first`
      : "";
    return `write \`${name} ${logical} ...\`${skips}`;
  }

  // For a local that is a boolean only because it starts as one: how to have numbers in it.
  numbersInstead(id) {
    const decl = this.lookupLocal(id.text, id)?.inferredFrom;
    if (!decl) return "";
    const has = `. '${id.text}' has the type of `;
    if (!decl.initializer) return `${has}the elements; put numbers in a variable of their own`;
    const start = asNumber(decl.initializer, this) ?? "+(...)";
    return `${has}its first value; to put numbers in it, declare it as \`let ${id.text}: i32 = ${start}\``;
  }

  // What the variable that `decl` declares can be: by the type it names or, without one, by
  // its initializer, as in TS. The initializer has been lowered.
  declaredValues({ name, type, initializer }) {
    if (!type) return valuesOf(initializer, this);
    const declared = this.scalarType(type);
    this.requireType(declared, initializer, `'${name.text}'`);
    return TYPES[declared];
  }

  // Declare a local by `decl`, whose initializer has been lowered; returns its slot.
  declareVariable(decl, isConst) {
    const values = this.declaredValues(decl);
    return this.declareLocal(decl, decl.name.text, {
      isConst,
      values: isConst ? values : widened(values),
      inferredFrom: decl.type ? undefined : decl,
    });
  }

  // Refuse `===` where it finds false and 0, or true and 1, equal, as it does in the VM and
  // not in TypeScript. TypeScript itself reports a plain boolean next to a plain number.
  checkStrictEquality({ left, right, operatorToken }) {
    const loose = LOOSE_EQUALITY[operatorToken.kind];
    if (!loose) return;
    const [a, b] = [valuesOf(left, this), valuesOf(right, this)];
    if (!isMixed(a) && !isMixed(b)) return;
    if (!canBeConfused(this.held(left, a), this.held(right, b))) return;
    throw this.err(
      isMixed(a) ? left : right,
      `${CONFUSED}; write \`${loose}\`, which takes false for 0 and true for 1`,
    );
  }

  // The same for a `switch`, which compares with `===`, and the constant `k` of a label.
  // `values` is what the value of the switch can be.
  checkLabel(on, values, label, k) {
    const labels = valuesOf(label, this);
    if (!canBeConfused(values, holding(labels, k))) return;
    if (isMixed(values)) {
      throw this.err(
        on,
        `${CONFUSED}; make it a number, as in \`switch (+(...))\`, where false is 0 and true is 1`,
      );
    }
    if (isMixed(labels)) {
      const instead =
        values & NUMBER
          ? `a number: write ${this.numberFor(label)}`
          : `a boolean: write ${this.booleanFor(label)}`;
      throw this.err(label, `${CONFUSED}; make it ${instead}`);
    }
  }

  // In TypeScript `+`, `-` and `~` do not use the code of a character: `+'A'` is NaN and
  // `+'1'` is 1. It does not report them.
  checkSign({ operator, operand }) {
    if (operator === ts.SyntaxKind.ExclamationToken || !(valuesOf(operand, this) & TEXT)) return;
    throw this.err(
      operand,
      `\`${ts.tokenToString(operator)}\` does not give the code of a character in TypeScript; write the code as a number, such as 65 for 'A'`,
    );
  }

  // The operand of `+`, `-` or `~`.
  signed(node) {
    const operand = this.expr(node.operand);
    this.checkSign(node);
    return operand;
  }

  // What `node` can be, given its value if that is a constant.
  held(node, values) {
    const v = this.tryEvalConst(node);
    return v === undefined ? values : holding(values, v);
  }

  // `?.` tests for null/undefined, which no value here can be.
  checkNoOptionalChain(node) {
    if (node.questionDotToken) {
      throw this.err(node.questionDotToken, "optional chaining `?.` is not supported");
    }
  }

  // `name(...)`: a variable of that name hides the function, built-in or not.
  checkCallee(node) {
    this.checkCallSyntax(node);
    const name = node.expression.text;
    if (this.sigs.has(name) && !this.lookupLocal(name, node.expression)) return;
    const wrong = this.misused(node.expression, name, "a function");
    if (wrong) throw wrong;
  }

  checkCallSyntax(node) {
    this.checkNoOptionalChain(node);
    this.checkNoTypeArguments(node);
  }

  checkNoTypeArguments(node) {
    if (node.typeArguments) {
      throw this.err(
        node.typeArguments[0],
        "type arguments (generics) are not supported; every value is an i32 or a boolean",
      );
    }
  }

  // The type of a single value that `typeNode` names, or undefined for any other type.
  scalarType(typeNode) {
    if (typeNode.kind === ts.SyntaxKind.BooleanKeyword) return "boolean";
    return this.isI32Type(typeNode) ? "i32" : undefined;
  }

  isI32Type(typeNode) {
    if (
      !ts.isTypeReferenceNode(typeNode) ||
      !ts.isIdentifier(typeNode.typeName) ||
      typeNode.typeName.text !== "i32"
    ) {
      return false;
    }
    this.checkNoTypeArguments(typeNode);
    return true;
  }

  // Detect a fixed-size array type `i32[N]` or `boolean[N]`, or a multi-dimensional one
  // `i32[R][C]` (and deeper). TypeScript parses `i32[9]` as an IndexedAccessType
  // (objectType `i32`, indexType the literal 9), and `i32[R][C]` as nested
  // IndexedAccessTypes (the OUTER node carries the LAST dimension `C`, its
  // objectType carries `i32[R]`). The unsized `i32[]` is an ArrayType, rejected
  // elsewhere. Returns { dims, element } on a match, the dimensions in declaration
  // order [R, C, ...] and the type of an element, else null. A bad literal size
  // yields NaN in `dims` so the caller can report a precise error.
  arrayType(typeNode) {
    if (typeNode.kind !== ts.SyntaxKind.IndexedAccessType) return null;
    // Read the size literal on this level.
    const idx = typeNode.indexType;
    let size = NaN;
    if (idx.kind === ts.SyntaxKind.LiteralType && idx.literal && ts.isNumericLiteral(idx.literal)) {
      const n = Number(idx.literal.text);
      size = Number.isInteger(n) ? n : NaN;
    }
    const obj = typeNode.objectType;
    const element = this.scalarType(obj);
    // Innermost: `i32[size]`.
    if (element) return { dims: [size], element };
    // Deeper: the object type must itself be such an array; prepend our (outer,
    // i.e. later-declared) dimension after the inner dims.
    const inner = this.arrayType(obj);
    if (!inner) return null;
    return { ...inner, dims: [...inner.dims, size] };
  }

  // `const NAME: i32 = <constexpr>;` — a module-level compile-time constant.
  // The initializer is a constant expression (literals, earlier consts, and
  // the arithmetic/bitwise/comparison/logical operators), folded to one i32 now.
  collectConst(vs) {
    for (const decl of vs.declarationList.declarations) {
      this.at = decl;
      if (!ts.isIdentifier(decl.name)) {
        throw this.err(decl, "const name must be a plain identifier");
      }
      const name = decl.name.text;
      if (!decl.initializer) {
        throw this.err(
          decl,
          `const '${name}' needs a constant initializer, e.g. const ${name}${this.exampleOf(decl)};`,
        );
      }

      // M42: a constant array table — `const K: i32[] = [1, 2, 3]` or
      // `const K: i32[3] = [...]`. Immutable compile-time data; see collectArray.
      if (ts.isArrayLiteralExpression(decl.initializer)) {
        this.collectConstArray(decl, name);
        continue;
      }
      // A non-array const must be typed i32 or boolean (or untyped). (An i32[] type with
      // a non-array initializer is caught here as a normal type/eval mismatch.)
      if (decl.type && !this.scalarType(decl.type)) {
        // A declared array type with a non-array-literal initializer: guide the
        // user to the literal form rather than the generic "must be typed i32".
        if (ts.isArrayTypeNode(decl.type) || this.arrayType(decl.type)) {
          throw this.err(
            decl,
            `const array '${name}' must be initialized with an array literal, e.g. const ${name}${this.exampleOf(decl)};`,
          );
        }
        throw this.err(
          decl,
          `const '${name}' must be typed i32 or boolean (or untyped)${typeHint(decl.type)}`,
        );
      }
      const v = this.evalConst(decl.initializer);
      this.values.set(name, this.declaredValues(decl));
      this.consts.set(name, v | 0);
      this.pendingConsts.delete(name);
    }
  }

  // M42: a module-level constant array `const K: i32[] = [1, 2, 3]`. Each
  // element is a constant expression (literals, enum members, earlier consts,
  // arithmetic — exactly what evalConst accepts), evaluated to i32 at compile
  // time. An optional `i32[N]` type is validated against the literal's length.
  // Nested array literals (2-D) are not supported here — use a flat table.
  collectConstArray(decl, name) {
    const elems = decl.initializer.elements;
    const values = elems.map((e) => {
      if (ts.isArrayLiteralExpression(e)) {
        throw this.err(e, `const array '${name}' must be flat (no nested arrays); use a 1-D table`);
      }
      return this.evalConst(e) | 0;
    });
    // Without a type an element is any boolean, any number or either, as in TS.
    let found = widened(elems.reduce((all, e) => all | valuesOf(e, this), 0));
    // If the type is written as `i32[N]`, N must match the literal's length.
    if (decl.type) {
      const arr = this.arrayType(decl.type);
      const element = arr ? arr.element : this.scalarType(decl.type.elementType ?? decl.type);
      if (arr) {
        if (arr.dims.length !== 1) {
          throw this.err(
            decl,
            `const array '${name}' must be 1-D (e.g. ${element}[${values.length}])`,
          );
        }
        const n = arr.dims[0];
        if (Number.isInteger(n) && n >= 0 && n !== values.length) {
          throw this.err(
            decl,
            `const array '${name}' is typed ${element}[${n}] but has ${values.length} element(s)`,
          );
        }
      } else if (!ts.isArrayTypeNode(decl.type) || !element) {
        // e.g. `const K: i32 = [1,2,3]` — scalar type, array initializer — or an
        // array of something else (`number[]`).
        const elem = ts.isArrayTypeNode(decl.type) ? decl.type.elementType : undefined;
        throw this.err(
          decl,
          `const array '${name}' must be typed i32[], boolean[] or with a size, as in i32[N] (or untyped)${typeHint(elem)}`,
        );
      }
      for (const e of elems) this.requireType(element, e, `an element of '${name}'`);
      found = TYPES[element];
    }
    if (values.length === 0) {
      throw this.err(decl, `const array '${name}' must have at least one element`);
    }
    this.values.set(name, found);
    this.constArrays.set(name, { values, len: values.length });
    this.pendingConsts.delete(name);
  }

  // `enum Name { A, B = 5, C }` — an enum-like group of named i32 constants.
  // Auto-increment like TS: an unvalued member is the previous value + 1 (first
  // defaults to 0); an explicit `= <constexpr>` sets it (and subsequent
  // auto-increments continue from there). String-valued or computed-at-runtime
  // members are not supported. Members are referenced as `Name.Member` and fold
  // to their i32 value (no runtime slot). The enum name occupies no slot either.
  //
  // `usedAt`: the reference in a const further up that needs the enum already.
  collectEnum(node, usedAt = undefined) {
    const name = node.name.text;
    if (this.enums.has(name)) return; // evaluated early, for a const above it
    this.at = node;
    const members = new Map();
    const outer = this.enumScope;
    this.enumScope = { name, node, members, usedAt: (outer && outer.usedAt) || usedAt };
    let nextAuto = 0;
    for (const m of node.members) {
      if (!ts.isIdentifier(m.name)) {
        throw this.err(m, "enum member name must be a plain identifier");
      }
      const mName = m.name.text;
      if (members.has(mName)) {
        throw this.err(m, `duplicate enum member '${name}.${mName}'`);
      }
      const value = m.initializer ? this.evalConst(m.initializer) | 0 : nextAuto;
      if (m.initializer) this.requireNumber(m.initializer, `'${name}.${mName}'`);
      members.set(mName, value);
      nextAuto = (value + 1) | 0;
    }
    this.enumScope = outer;
    this.enums.set(name, members);
  }

  // Fold a constant expression to a 32-bit integer at compile time. Supports
  // the same operators as the runtime, over integer literals, earlier consts,
  // parentheses, unary -/!, and the built-in min/max. Anything referencing a
  // runtime value (state, local, array, user call) is rejected.
  evalConst(node) {
    if (ts.isParenthesizedExpression(node)) return this.evalConst(node.expression);
    // Type assertions are erased in a constant expression too.
    if (this.isErasedAssertion(node)) return this.asserted(node, (e) => this.evalConst(e));
    if (ts.isNumericLiteral(node) || node.kind === ts.SyntaxKind.NumericLiteral) {
      return this.intLiteral(node);
    }
    const bool = booleanLiteral(node);
    if (bool !== undefined) return bool;
    // A char literal `'A'` folds to its code point.
    if (ts.isStringLiteral(node)) return this.charLiteral(node);
    // An operand of something that is lowered the same way as at run time.
    const operand = (n) => ({ kind: "num", v: this.evalConst(n) });
    // `E.M` and `arr.length`.
    if (ts.isPropertyAccessExpression(node)) return this.member(node, operand);
    if (ts.isCallExpression(node) && this.isMath(node.expression)) {
      // Over numbers, every `Math` call folds, but for a division by zero.
      const v = foldIr(this.mathCall(node, operand));
      if (v === undefined) throw this.err(node, "division by zero in a constant expression");
      return v;
    }
    if (ts.isPrefixUnaryExpression(node)) {
      const v = this.evalConst(node.operand);
      this.checkSign(node);
      if (node.operator === ts.SyntaxKind.MinusToken) return -v | 0;
      if (node.operator === ts.SyntaxKind.TildeToken) return ~v | 0;
      if (node.operator === ts.SyntaxKind.ExclamationToken) return v === 0 ? 1 : 0;
      if (node.operator === ts.SyntaxKind.PlusToken) return v;
      throw this.err(node, "unsupported unary operator in a constant expression");
    }
    if (ts.isConditionalExpression(node)) {
      const [c, a, b] = [node.condition, node.whenTrue, node.whenFalse].map((n) =>
        this.evalConst(n),
      );
      return c ? a : b;
    }
    if (ts.isIdentifier(node)) {
      // Inside an enum every member of it is in scope and hides an outer name.
      if (this.enumScope) {
        if (this.enumScope.members.has(node.text)) return this.enumScope.members.get(node.text);
        this.checkNotLaterMember(node);
      }
      // A local/param shadows a same-named const (as in expr()), and it is a
      // runtime value — so it is not a constant here, whatever the const holds.
      if (this.consts.has(node.text) && this.localSlot(node.text, node) === undefined) {
        return this.consts.get(node.text);
      }
      this.checkEvaluated(node);
      throw this.err(
        node,
        `'${node.text}' is not a constant (only literals, char literals, enum members, and earlier consts are allowed here)`,
      );
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      this.checkCallSyntax(node);
      const fn = node.expression.text;
      if ((fn === "min" || fn === "max") && node.arguments.length === 2) {
        const a = this.evalConst(node.arguments[0]);
        const b = this.evalConst(node.arguments[1]);
        return fn === "min" ? Math.min(a, b) | 0 : Math.max(a, b) | 0;
      }
      if (fn === "abs" && node.arguments.length === 1) {
        const x = this.evalConst(node.arguments[0]);
        return Math.abs(x) | 0;
      }
      if (fn === "sign" && node.arguments.length === 1) {
        const x = this.evalConst(node.arguments[0]) | 0;
        return x > 0 ? 1 : x < 0 ? -1 : 0;
      }
      if (fn === "clamp" && node.arguments.length === 3) {
        const x = this.evalConst(node.arguments[0]);
        const lo = this.evalConst(node.arguments[1]);
        const hi = this.evalConst(node.arguments[2]);
        return Math.min(Math.max(x, lo), hi) | 0;
      }
      if ((fn === "min3" || fn === "max3") && node.arguments.length === 3) {
        const xs = node.arguments.map((a) => this.evalConst(a));
        return (fn === "min3" ? Math.min(...xs) : Math.max(...xs)) | 0;
      }
      if ((fn === "mulfp" || fn === "divfp") && node.arguments.length === 3) {
        const a = this.evalConst(node.arguments[0]);
        const b = this.evalConst(node.arguments[1]);
        const s = this.evalConst(node.arguments[2]);
        // Mirror the VM's MULFP/DIVFP handlers bit-for-bit (64-bit intermediate).
        const op = fn === "mulfp" ? "MULFP" : "DIVFP";
        const r = foldFixedPointBin(op, a, b, s);
        // A constant divfp by zero: evalConst only sees true constants, so this
        // is a genuine compile-time error (unlike a runtime /0, left to trap).
        if (r === DIV_BY_ZERO) {
          throw this.err(node.arguments[1], "fixed-point divide by constant zero");
        }
        return r;
      }
      // M46 helpers folded in a constant context, mirroring their IR expansion
      // bit-for-bit (so a const init and a runtime use agree).
      if (fn === "avg" && node.arguments.length === 2) {
        const a = this.evalConst(node.arguments[0]) | 0;
        const b = this.evalConst(node.arguments[1]) | 0;
        return ((a & b) + ((a ^ b) >> 1)) | 0;
      }
      if ((fn === "tofp" || fn === "fromfp") && node.arguments.length === 2) {
        const x = this.evalConst(node.arguments[0]) | 0;
        const shift = this.evalConst(node.arguments[1]) | 0;
        if (shift < 0 || shift > 31) {
          throw this.err(
            node.arguments[1],
            `${fn}(): shift ${shift} is out of range (must be 0..31)`,
          );
        }
        if (fn === "tofp") return (x << shift) | 0;
        const half = shift === 0 ? 0 : 1 << (shift - 1);
        return ((x + half) >> shift) | 0;
      }
      if (fn === "lerp" && node.arguments.length === 4) {
        const a = this.evalConst(node.arguments[0]) | 0;
        const b = this.evalConst(node.arguments[1]) | 0;
        const t = this.evalConst(node.arguments[2]) | 0;
        const s = this.evalConst(node.arguments[3]) | 0;
        // a + mulfp(b - a, t, s): reuse the MULFP fold for the 64-bit intermediate.
        const prod = foldFixedPointBin("MULFP", (b - a) | 0, t, s);
        return (a + prod) | 0;
      }
      if (fn === "isqrt" && node.arguments.length === 1) {
        // Mirrors the VM's ISQRT (i32.js isqrtI32) bit-for-bit, so a const init
        // and a runtime isqrt agree. Total: x < 0 folds to 0.
        return isqrtI32(this.evalConst(node.arguments[0]) | 0);
      }
      throw this.err(
        node,
        "only min()/max()/min3()/max3()/abs()/sign()/clamp()/avg()/mulfp()/divfp()/tofp()/fromfp()/lerp()/isqrt() and Math.* may be called in a constant expression",
      );
    }
    if (ts.isBinaryExpression(node)) {
      const a = this.evalConst(node.left);
      const b = this.evalConst(node.right);
      this.checkUnsignedShift(node, b);
      this.checkStrictEquality(node);
      return foldBinary(node.operatorToken.kind, a, b, (m) => this.err(node, m));
    }
    throw this.err(
      node,
      "constant initializer must be a constant expression (literals, char literals, enum members, consts, array.length, ~ + - * / % ** & | ^ << >> >>>, comparisons, ! && || ?:, min/max and Math.*)",
    );
  }

  // Refuse a const that is declared further down and has no value yet.
  checkEvaluated(id) {
    if (!this.pendingConsts.has(id.text)) return;
    const { name, usedAt } = this.enumScope || {};
    const early = usedAt
      ? `; enum '${name}' is needed on line ${this.position(usedAt).line}, so it may use only constants declared above that line`
      : "";
    throw this.err(
      id,
      `'${id.text}' is not a constant yet (constants and enums are evaluated in source order${early})`,
    );
  }

  // Try to fold a node as a constant expression; return the i32 value, or
  // undefined if it references a runtime value (state/local/array/user call) or
  // is otherwise not constant. Used where a constant is allowed but not required
  // (e.g. `**`, which is constant-only). It swallows only CompileErrors from the
  // folder — a bug elsewhere still throws.
  tryEvalConst(node) {
    try {
      return this.evalConst(node);
    } catch (e) {
      if (e instanceof CompileError) return undefined;
      throw e;
    }
  }

  // Refuse `x >>> 0`, which reads a number as unsigned in TypeScript. An i32 stays
  // signed, so ported code would compile and then go wrong wherever the sign matters:
  // a remainder or an index below zero, a comparison the other way round. Only the
  // low 5 bits of an amount count, so every multiple of 32 does the same. `<< 0` and
  // `>> 0` give the value they give in TypeScript, and stay.
  // `node` is a binary expression or an assignment, `amount` its right side when that
  // is constant.
  checkUnsignedShift(node, amount) {
    const op = node.operatorToken;
    if (!UNSIGNED_SHIFTS.has(op.kind) || amount === undefined || (amount & 31) !== 0) return;
    const sign = op.getText(this.sf);
    const same = amount === 0 ? "" : ` is the same as \`${sign} 0\`: it`;
    throw this.err(
      op,
      `\`${sign} ${amount}\`${same} makes a number unsigned in TypeScript but changes nothing here, because an i32 is always signed. Where only the bits matter (^ & | << >>> + - and Math.imul), leave it out. For a number that must not be negative, such as a random number or an index, clear the sign bit: (x & 0x7fffffff) % n. To compare as unsigned, or to get the same numbers as TypeScript, whose plain * rounds a large product, see "Unsigned numbers" in docs/language.en.md`,
    );
  }

  collectState(vs) {
    if (!isLetList(vs.declarationList)) {
      throw this.err(vs, "state must be declared with `let` (not const/var)");
    }
    for (const decl of vs.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) {
        throw this.err(decl, "state name must be a plain identifier");
      }
      const name = decl.name.text;
      if (decl.initializer) {
        throw this.err(
          decl,
          `state '${name}' may not have an initializer; initial values are provided by the host at runtime`,
        );
      }
      // Fixed-size array: `let board: i32[N];` or multi-dim `let g: i32[R][C];`
      const arr = this.stateArrayType(decl);
      const type = arr ? arr.element : this.scalarType(decl.type);
      this.values.set(name, TYPES[type]);
      if (arr) {
        const dims = this.arrayDims(decl, arr);
        const len = dims.reduce((a, b) => a * b, 1);
        this.checkStateRoom(decl, name, len);
        const base = this.globals.length;
        // Row-major strides: for dims [R, C], stride of r is C, of c is 1.
        const strides = rowMajorStrides(dims);
        this.arrays.set(name, { base, len, dims, strides });
        // Reserve `len` consecutive slots. Synthetic element names keep the
        // globals window dense and give the host a stable name per element
        // (flat index, row-major).
        for (let i = 0; i < len; i++) {
          const el = `${name}[${i}]`;
          this.globalIndex.set(el, this.globals.length);
          this.globals.push(el);
        }
        continue;
      }

      // Scalar: `let hp: i32;`
      this.checkStateRoom(decl, name, 1);
      this.globalIndex.set(name, this.globals.length);
      this.globals.push(name);
    }
  }

  // The type of a state slot that is an array, or undefined for a plain i32.
  stateArrayType(decl) {
    const { type } = decl;
    const name = decl.name.text;
    const arr = type && this.arrayType(type);
    if (arr) return arr;
    // Unsized array `i32[]` is not allowed — the layout is static.
    if (type && ts.isArrayTypeNode(type)) {
      const of = this.scalarType(type.elementType) ?? "i32";
      throw this.err(decl, `array '${name}' must have a fixed size, e.g. ${of}[9] (not ${of}[])`);
    }
    if (!type || !this.scalarType(type)) {
      throw this.err(
        decl,
        `state '${name}' must be typed as i32 or boolean, or as an array such as i32[9]${typeHint(type)}`,
      );
    }
    return undefined;
  }

  // Slot indices are u16: a module with more slots would wrap around and write
  // to the wrong ones.
  checkStateRoom(decl, name, len) {
    const total = this.globals.length + len;
    if (total > MAX_STATE_SLOTS) {
      throw this.err(
        decl,
        `too much state: '${name}' brings the total to ${total} slots, and the VM addresses at most ${MAX_STATE_SLOTS}`,
      );
    }
  }

  // Validate the dimension sizes of `i32[N]` / `i32[R][C]`. Each must be a
  // positive integer literal (no expressions — the layout is static), and the
  // total element count is capped. Returns the dims in declaration order.
  arrayDims(decl, arrType) {
    const dims = arrType.dims;
    for (const n of dims) {
      if (!Number.isInteger(n) || n <= 0) {
        throw this.err(
          decl,
          "array size must be a positive integer literal, e.g. i32[9] or i32[8][8]",
        );
      }
    }
    const total = dims.reduce((a, b) => a * b, 1);
    if (total > 4096) {
      throw this.err(decl, `array too large (${total} elements); max 4096`);
    }
    return dims;
  }

  collectTick(fn) {
    if (!fn.name || fn.name.text !== "tick") {
      throw this.err(fn, "the only function allowed is `tick()`");
    }
    this.tickSeen = true;
    this.checkFunctionSyntax(fn);
    if (fn.parameters.length !== 0) {
      throw this.err(fn, "`tick()` takes no parameters");
    }
    if (fn.type && fn.type.kind !== ts.SyntaxKind.VoidKeyword) {
      throw this.err(fn, "`tick()` must return void");
    }
    if (!fn.body) throw this.err(fn, "`tick()` needs a body");
    this.fnNames.set("tick", fn.name);
    // tick() has no params but may declare locals (frame slots 0..).
    const prev = this.scope;
    this.scope = newFunctionScope("tick");
    this.prescan(fn.body.statements);
    for (const s of fn.body.statements) {
      this.stmts.push(this.stmt(s));
    }
    this.tickLocals = this.scope.count;
    this.scope = prev;
  }

  // --- statements ---

  // M36: public entry for every statement; mirrors `expr` (see there).
  stmt(node) {
    this.at = node;
    const r = this.stmtInner(node);
    this.attachSrc(r, node);
    return r;
  }

  stmtInner(node) {
    if (ts.isExpressionStatement(node)) return this.exprStmt(node);
    if (ts.isIfStatement(node)) return this.ifStmt(node);
    if (ts.isWhileStatement(node)) return this.whileStmt(node);
    if (ts.isDoStatement(node)) return this.doWhileStmt(node);
    if (ts.isForStatement(node)) return this.forStmt(node);
    if (ts.isForOfStatement(node)) return this.forOfStmt(node);
    if (ts.isSwitchStatement(node)) return this.switchStmt(node);
    if (ts.isReturnStatement(node)) return this.returnStmt(node);
    if (ts.isBreakStatement(node)) return this.breakStmt(node);
    if (ts.isContinueStatement(node)) return this.continueStmt(node);
    if (ts.isVariableStatement(node)) return this.localDecl(node);
    if (ts.isLabeledStatement(node)) return this.labeledStmt(node);
    if (ts.isEmptyStatement(node)) return { kind: "block", stmts: [] }; // a stray `;`
    if (ts.isBlock(node)) {
      // A block is a scope: its declarations end at the closing brace (M18).
      const stmts = this.withBlock(node.statements, () => node.statements.map((s) => this.stmt(s)));
      return { kind: "block", stmts };
    }
    throw this.err(
      node,
      "only assignments, local `let`/`const` decls, draw calls, `if`/`else`, `while`, `do`/`while`, `for`, `for`/`of`, `switch`, `break`, `continue`, `return`, and blocks are allowed in a function body",
    );
  }

  // `switch (e) { case k0: ...; break; case k1: ...; break; default: ...; }`
  // Desugars to an if/else-if chain over `e == k_i`. The case labels must be
  // constant expressions (literals/consts).
  //
  // Fall-through: an EMPTY `case` (no statements) falls through to the next
  // clause — the common `case 0: case 1: doIt(); break;` form. Its label joins
  // the label set of the next non-empty clause (or `default`), so the chain's
  // condition for that body becomes `e == k0 || e == k1`. A NON-empty case still
  // must leave the switch (`break;`, `continue;`, `return`): implicit
  // fall-through out of a case with code is not supported (it is the classic bug
  // source). A `default` that is not the last clause may fall through, as in TS:
  // see switchClauses.
  //
  // Jumps inside a case keep TS semantics (M18). A trailing `break;` is the
  // end-of-case marker and is dropped. An unlabeled `break` elsewhere in a case
  // (e.g. inside an `if`) exits the switch: the if/else chain is wrapped in a
  // `breakable` block that gives it a target, and that target is invisible to
  // `continue`, which goes on to the enclosing loop as in TS. A break/continue
  // inside a loop WITHIN the case targets that loop; a labeled one targets the
  // named loop.
  switchStmt(node) {
    // Evaluate the discriminant once into a fresh local so each comparison reads
    // the same value without re-running side effects (there are none in the
    // subset, but this keeps the lowering obviously correct and cheap).
    if (!this.scope) throw this.err(node, "`switch` outside a function");
    // The discriminant lives in a nameless slot. It is evaluated OUTSIDE the
    // case block's scope, as in TS (`switch (x) { case 0: let x ... }` reads
    // the outer x).
    const discSlot = this.allocSlot();
    const pre = { kind: "local-store", slot: discSlot, expr: this.expr(node.expression) };
    const values = valuesOf(node.expression, this);

    // The case block is one scope (M18), pre-scanned across all clauses.
    const allStmts = node.caseBlock.clauses.flatMap((cl) => [...cl.statements]);
    return this.withBlock(allStmts, () => this.switchClauses(node, discSlot, pre, values));
  }

  // Lower the statements of one clause. Returns the IR, whether control can run
  // off the end of the clause (into the next one), and whether some `break`
  // leaves the switch from inside the body.
  clauseBody(cl) {
    const list = [...cl.statements];
    // A trailing unlabeled `break;` is the end-of-case marker and is dropped,
    // also when it is the last statement of a trailing block — the TS idiom
    // `case k: { ...; break; }` that gives a case its own scope (M18). A break
    // anywhere else, even at the top level of the clause, stays: what follows it
    // cannot run, but it is still checked like the rest of the program.
    let braced = null;
    let ends = false;
    const last = list[list.length - 1];
    if (last && isPlainBreak(last)) {
      list.pop();
      ends = true;
    } else if (
      last &&
      ts.isBlock(last) &&
      isPlainBreak(last.statements[last.statements.length - 1])
    ) {
      list.pop();
      braced = last.statements.slice(0, -1);
      ends = true;
    }
    const escapes = [...list, ...(braced || [])].some(breaksOutOfSwitch);
    const falls = !ends && completesNormally(list);
    const stmts = list.map((s) => this.stmt(s));
    if (braced) {
      stmts.push({
        kind: "block",
        stmts: this.withBlock(braced, () => braced.map((s) => this.stmt(s))),
      });
    }
    return { stmts, falls, escapes };
  }

  // After a non-empty clause is lowered, its declarations become `dead`: a
  // later clause may be entered without having run that clause's initializer, and
  // TS would then throw a ReferenceError there.
  killCaseNames() {
    const b = this.innermostBlock();
    for (const name of b.names.keys()) b.dead.add(name);
    b.names.clear();
  }

  switchClauses(node, discSlot, pre, values) {
    const cases = []; // { keys, stmts }: an arm each, in source order
    let fallback = null; // the arm for every value no label matches
    // Labels of empty `case`s seen since the last non-empty clause; they fall
    // through and join the next clause's label set.
    let pendingKeys = [];
    let needsBreakTarget = false; // some case breaks out of the middle of its body
    let sawDefault = false;
    let openDefault = null; // the body of a `default` that runs on into the next clause
    // TS takes the FIRST clause whose label matches, so a repeated label is dead.
    const seen = new Set();
    const label = (cl) => {
      const k = this.evalConst(cl.expression);
      this.checkLabel(node.expression, values, cl.expression, k);
      if (seen.has(k)) return;
      seen.add(k);
      pendingKeys.push(k);
    };
    // A `default` above other clauses: a value no label matches runs its body,
    // then the next non-empty clause's; a value labeled there runs only the
    // latter. Both go through the final else, so each body is emitted once.
    const joinDefault = (keys, stmts) => {
      const body = { kind: "block", stmts: openDefault };
      const skip = this.matchesAny(discSlot, keys);
      const own = skip
        ? { kind: "if", cond: skip, then: { kind: "block", stmts: [] }, els: body }
        : body;
      fallback = { kind: "block", stmts: [own, ...stmts] };
      openDefault = null;
    };
    for (const cl of node.caseBlock.clauses) {
      const isDefault = ts.isDefaultClause(cl);
      if (isDefault) {
        if (sawDefault) throw this.err(cl, "duplicate `default` clause");
        sawDefault = true;
        // Empty cases above `default:` join it. They need no test of their own:
        // the final else already catches every value no other arm claims.
        pendingKeys = [];
      } else {
        label(cl);
      }
      // An EMPTY clause (no statements at all) falls through to the next clause.
      if (cl.statements.length === 0) {
        if (isDefault) openDefault = [];
        continue;
      }
      const body = this.clauseBody(cl);
      // A `break` that exits the switch from inside the case (e.g. within an
      // `if`) needs a target past the end of the if/else chain (M18): the whole
      // chain is then wrapped in a `breakable` block. A `continue` needs
      // nothing — it already reaches the enclosing loop.
      if (body.escapes) needsBreakTarget = true;
      this.killCaseNames();
      if (isDefault) {
        if (body.falls) openDefault = body.stmts;
        else fallback = { kind: "block", stmts: body.stmts };
        continue;
      }
      if (body.falls) {
        throw this.err(
          cl,
          "each non-empty `case` must end with `break;`, `continue;` or `return` (fall-through is only allowed from an empty `case`)",
        );
      }
      const keys = pendingKeys;
      pendingKeys = [];
      if (openDefault) joinDefault(keys, body.stmts);
      else if (keys.length) cases.push({ keys, stmts: body.stmts });
    }
    // Trailing empty case(s) with nothing after them: they match but do nothing.
    if (openDefault) joinDefault(pendingKeys, []);
    else if (pendingKeys.length) cases.push({ keys: pendingKeys, stmts: [] });

    // Build the if/else-if chain from the bottom up: default is the final else.
    let chain = fallback;
    for (let i = cases.length - 1; i >= 0; i--) {
      const { keys, stmts } = cases[i];
      chain = {
        kind: "if",
        cond: this.matchesAny(discSlot, keys),
        then: { kind: "block", stmts },
        els: chain,
      };
    }
    const stmts = [pre];
    if (chain) stmts.push(needsBreakTarget ? { kind: "breakable", body: chain } : chain);
    return { kind: "block", stmts };
  }

  // `disc == k0 || disc == k1 || ...` over a switch's discriminant slot, or null
  // when there is no key to test.
  matchesAny(discSlot, keys) {
    let cond = null;
    for (const k of keys) {
      const eq = {
        kind: "binop",
        op: "EQ",
        left: { kind: "local-load", slot: discSlot },
        right: { kind: "num", v: k },
      };
      cond = cond === null ? eq : { kind: "logic", op: "OR", left: cond, right: eq };
    }
    return cond;
  }

  // `break;` / `continue;` inside a loop. Lowered to a jump; the codegen fills
  // in the target (loop end for break, loop update/header for continue).
  breakStmt(node) {
    // `break L;` targets the loop labeled L (an enclosing loop); plain `break;`
    // targets the innermost loop/switch. The codegen resolves `label` against
    // its loop stack.
    this.checkJumpTarget(node, "break");
    const label = node.label ? node.label.text : undefined;
    return { kind: "break", label };
  }
  continueStmt(node) {
    this.checkJumpTarget(node, "continue");
    const label = node.label ? node.label.text : undefined;
    return { kind: "continue", label };
  }

  // TS's rule for where a jump may stand, checked on the AST so the error
  // carries a source position (the codegen's loop stack would otherwise be the
  // first to notice, without one). An unlabeled `break` needs an enclosing loop
  // or switch, an unlabeled `continue` an enclosing loop (a switch does not
  // count), a labeled one an enclosing statement with that label (labeledStmt
  // only admits labels on loops).
  checkJumpTarget(node, kind) {
    const label = node.label ? node.label.text : undefined;
    for (let p = node.parent; p && !ts.isFunctionLike(p) && !ts.isSourceFile(p); p = p.parent) {
      if (label !== undefined) {
        if (ts.isLabeledStatement(p) && p.label.text === label) return;
      } else if (
        ts.isIterationStatement(p, false) ||
        (kind === "break" && ts.isSwitchStatement(p))
      ) {
        return;
      }
    }
    if (label !== undefined)
      throw this.err(node, `\`${kind} ${label}\` has no enclosing loop labeled '${label}'`);
    throw this.err(
      node,
      kind === "break" ? "`break` outside a loop or switch" : "`continue` outside a loop",
    );
  }

  // `let x: i32 = expr;` — a function-local variable. Must be inside a function
  // (the top-level `let` form is state, handled by collectState). An initializer
  // is required (locals start defined); it lowers to a store into the new slot.
  localDecl(node) {
    if (!this.scope) {
      throw this.err(
        node,
        "`let` at the top level declares state; only i32 state and functions are allowed there",
      );
    }
    this.checkModifiers(node);
    // Locals may be `let` (reassignable) or `const` (assign-once). `var` is not
    // allowed — its function-scoping and hoisting don't match this subset's
    // block-scoped frame slots.
    const isConst = isConstList(node.declarationList);
    if (!isLetList(node.declarationList) && !isConst) {
      throw this.err(node, "locals must be declared with `let` or `const` (not `var`)");
    }
    const stores = [];
    for (const decl of node.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) {
        throw this.err(decl, "local name must be a plain identifier");
      }
      if (decl.type && !this.scalarType(decl.type)) {
        throw this.err(
          decl,
          `locals must be typed i32 or boolean (or untyped)${typeHint(decl.type)}`,
        );
      }
      if (!decl.initializer) {
        const kw = isConst ? "const" : "let";
        const example = `${kw} ${decl.name.text}${this.exampleOf(decl)};`;
        throw this.err(decl, `local '${decl.name.text}' needs an initializer, e.g. ${example}`);
      }
      // Evaluate the initializer while the name is still pending, so
      // `let x = x;` is TS's temporal-dead-zone error rather than a silent
      // reference to an outer x (M18).
      const expr = this.expr(decl.initializer);
      // A `const` local is a real frame slot (stored once) but may not be
      // reassigned; the binding records that so assignment/`++`/`--` reject it.
      const slot = this.declareVariable(decl, isConst);
      stores.push({ kind: "local-store", slot, expr });
    }
    return stores.length === 1 ? stores[0] : { kind: "block", stmts: stores };
  }

  returnStmt(node) {
    if (!this.scope) throw this.err(node, "`return` outside a function");
    const ret = this.scope.ret;
    if (ret === "tick") {
      if (node.expression)
        throw this.err(node.expression, "`tick()` returns nothing: use `return;`");
      // tick() is the entry, not a CALLed function: it has no frame to RET
      // from. An early `return;` ends the tick normally, exactly as falling off
      // the end does — HALT.
      return { kind: "halt" };
    }
    if (ret === "void" && node.expression) {
      throw this.err(
        node.expression,
        "a `void` function cannot return a value (TS: type 'number' is not assignable to type 'void')",
      );
    }
    if (ret !== "void" && !node.expression) {
      throw this.err(node, `a function returning \`${ret}\` must return a value: \`return expr;\``);
    }
    // void return (`return;`) -> return 0 by convention (RET always carries a
    // value; the caller drops it). Value return -> that value.
    const expr = node.expression ? this.expr(node.expression) : { kind: "num", v: 0 };
    this.requireType(ret, node.expression, `the result of ${this.scope.fn}()`);
    return { kind: "return", expr };
  }

  // `for (init; cond; update) body` lowers to a dedicated `for` IR node:
  //   { <init>; for-loop(cond, update) body }
  // The init (a `let` or assignment) is hoisted into an enclosing block so the
  // loop variable's slot is scoped to the loop. Keeping `update` separate (vs.
  // the old for->while desugaring that appended it to the body) is what lets
  // `continue` run the update before re-testing the condition.
  forStmt(node, label) {
    if (!this.scope) throw this.err(node, "`for` outside a function");
    // The loop header is its own scope (M18): a `let i` declared there is
    // visible in the condition, update and body, and gone after the loop — so
    // a later `for (let i ...)` or a global `i` is unaffected.
    return this.withBlock(null, () => {
      const pre = [];
      if (node.initializer) {
        if (ts.isVariableDeclarationList(node.initializer)) {
          const list = node.initializer;
          const isConst = isConstList(list);
          if (!isLetList(list) && !isConst) {
            throw this.err(
              list,
              "a for-init variable must be declared with `let` or `const` (not `var`)",
            );
          }
          const b = this.innermostBlock();
          for (const decl of list.declarations) {
            if (ts.isIdentifier(decl.name)) b.pending.add(decl.name.text);
          }
          for (const decl of list.declarations) {
            if (!ts.isIdentifier(decl.name)) {
              throw this.err(decl, "for-init variable must be a plain identifier");
            }
            if (decl.type && !this.scalarType(decl.type)) {
              throw this.err(
                decl,
                `for-init variable must be typed i32 or boolean (or untyped)${typeHint(decl.type)}`,
              );
            }
            if (!decl.initializer) {
              throw this.err(decl, "for-init variable needs an initializer");
            }
            const expr = this.expr(decl.initializer);
            const slot = this.declareVariable(decl, isConst);
            pre.push({ kind: "local-store", slot, expr });
          }
        } else {
          // An expression initializer, e.g. `i = 0` or `i = 0, j = 5`.
          pre.push(this.exprAsStmt(node.initializer, node));
        }
      }
      const cond = node.condition ? this.expr(node.condition) : { kind: "num", v: 1 }; // `for(;;)` -> for(;1;), bounded by STEP_LIMIT
      const update = node.incrementor ? this.updateExpr(node.incrementor, node) : null;
      const body = this.bodyStmt(node.statement);
      const forNode = { kind: "for", cond, update, body, label };
      return pre.length ? { kind: "block", stmts: [...pre, forNode] } : forNode;
    });
  }

  // The body of an if/else/loop. A bare `let`/`const` there (no braces) is a
  // TS error — the declaration would have no block to live in.
  bodyStmt(node) {
    if (ts.isVariableStatement(node)) {
      throw this.err(node, "a `let`/`const` declaration here needs a block: wrap it in { }");
    }
    return this.stmt(node);
  }

  // `for (const x of arr) { BODY }` iterates an array's elements in flat
  // (row-major) order. It desugars to an index loop over existing IR — no new
  // VM op. A synthetic index slot `#foN` drives the loop; each iteration binds
  // the element value to the loop variable:
  //
  //   { let #foN = 0;
  //     for (; #foN < len; #foN++) { let x = arr[#foN]; BODY } }
  //
  // `x` is a by-value copy (i32), so writing it does not change the array —
  // identical to `for..of` over numbers in real TS. A state array and a const
  // array may be iterated; the loop variable must be a single `let`/`const`
  // identifier (no destructuring), and `await`/index forms are rejected.
  forOfStmt(node, label) {
    if (!this.scope) throw this.err(node, "`for` outside a function");
    if (node.awaitModifier) {
      throw this.err(node, "`for await` is not supported");
    }
    // The iterable must be a bare array name.
    if (!ts.isIdentifier(node.expression)) {
      throw this.err(
        node.expression,
        "`for..of` may only iterate a fixed-size array by name, e.g. for (const x of board)",
      );
    }
    const arrName = node.expression.text;
    const local = this.lookupLocal(arrName, node.expression);
    const arr = local ? undefined : this.arrays.get(arrName) || this.constArrays.get(arrName);
    if (!arr) {
      throw (
        this.misused(node.expression, arrName, "an array") ||
        this.err(node.expression, `unknown array '${arrName}'`)
      );
    }

    // The loop variable: a single `let`/`const` plain identifier.
    const init = node.initializer;
    if (!ts.isVariableDeclarationList(init) || init.declarations.length !== 1) {
      throw this.err(
        node.initializer,
        "`for..of` needs a single `let`/`const` loop variable, e.g. for (const x of board)",
      );
    }
    const elemIsConst = isConstList(init);
    if (!isLetList(init) && !elemIsConst) {
      throw this.err(node.initializer, "`for..of` loop variable must be `let` or `const`");
    }
    const decl = init.declarations[0];
    if (!ts.isIdentifier(decl.name)) {
      throw this.err(
        decl.name,
        "`for..of` loop variable must be a plain identifier (no destructuring)",
      );
    }
    const elemName = decl.name.text;
    const declared = decl.type && this.scalarType(decl.type);
    if (decl.type && !declared) {
      throw this.err(decl, "`for..of` loop variable must be typed i32 or boolean (or untyped)");
    }
    const values = this.values.get(arrName);
    if (declared === "boolean" && values & NUMBER) {
      throw this.err(decl, `'${elemName}' is a boolean, and '${arrName}' holds numbers`);
    }

    // The loop is its own scope (M18): the element variable is gone after it.
    return this.withBlock(null, () =>
      this.forOfLoop(node, label, arr, {
        isConst: elemIsConst,
        values: declared ? TYPES[declared] : values,
        inferredFrom: declared ? undefined : decl,
      }),
    );
  }

  // `element` says how the loop variable is declared, as in declareLocal().
  forOfLoop(node, label, arr, element) {
    // The index lives in a nameless slot, invisible to user code.
    const idxSlot = this.allocSlot();
    const pre = { kind: "local-store", slot: idxSlot, expr: { kind: "num", v: 0 } };

    const cond = {
      kind: "binop",
      op: "LT",
      left: { kind: "local-load", slot: idxSlot },
      right: { kind: "num", v: arr.len },
    };
    const update = {
      kind: "local-store",
      slot: idxSlot,
      expr: {
        kind: "binop",
        op: "ADD",
        left: { kind: "local-load", slot: idxSlot },
        right: { kind: "num", v: 1 },
      },
    };

    // Bind the element value at the top of the body: `let/const x = arr[#foN];`.
    const [decl] = node.initializer.declarations;
    const elemSlot = this.declareLocal(decl, decl.name.text, element);
    const index = { kind: "local-load", slot: idxSlot };
    const bindElem = {
      kind: "local-store",
      slot: elemSlot,
      expr: arr.values
        ? selectInRun(arr.values, index)
        : { kind: "index", base: arr.base, len: arr.len, index },
    };

    const userBody = this.bodyStmt(node.statement);
    const body = { kind: "block", stmts: [bindElem, userBody] };
    const forNode = { kind: "for", cond, update, body, label };
    return { kind: "block", stmts: [pre, forNode] };
  }

  // Lower a for-loop update expression to an IR statement: anything an
  // expression statement may be (`i++` (M13), an assignment, a call), or a
  // comma list of those (`i++, j--`, M19).
  updateExpr(e, errNode) {
    return this.exprAsStmt(e, errNode);
  }

  // An expression statement is a draw-intrinsic call, a user-function call used
  // for its side effects (the result, if any, is dropped), an increment/
  // decrement, or an assignment.
  exprStmt(node) {
    return this.exprAsStmt(node.expression, node);
  }

  // An expression used for its effect (an expression statement, a `for` init
  // or update): the forms above, possibly parenthesized, or a comma list of
  // them run left to right (`i++, j--` in a for update — M19).
  exprAsStmt(e, errNode) {
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      return {
        kind: "block",
        stmts: [this.exprAsStmt(e.left, errNode), this.exprAsStmt(e.right, errNode)],
      };
    }
    if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
      const fn = e.expression.text;
      if (DRAW_FNS[fn]) {
        return this.drawCall(errNode, e);
      }
      // A user-defined function called as a statement. min/max are pure binops
      // with no side effect, so calling them as a statement is a no-op mistake;
      // only real user functions (in `sigs`) are allowed here.
      if (this.sigs.has(fn)) {
        // Reuse call() for arity/name checks; wrap as a discard statement so
        // codegen can CALL then DROP the (possibly void) return value.
        return { kind: "call-stmt", call: this.call(e, { asStatement: true }) };
      }
    }
    // `i++` / `++i` / `i-- ` / `--i` as a statement. Pre- and post-forms are
    // identical when the result is discarded (which it always is at statement
    // level), so both desugar to `i = i + 1` / `i = i - 1`.
    if (ts.isPostfixUnaryExpression(e) || ts.isPrefixUnaryExpression(e)) {
      const isInc = e.operator === ts.SyntaxKind.PlusPlusToken;
      const isDec = e.operator === ts.SyntaxKind.MinusMinusToken;
      if (isInc || isDec) {
        return this.incDecStmt(e.operand, isInc ? "ADD" : "SUB", e);
      }
    }
    return this.assignFromExpr(e, errNode);
  }

  // Lower `target++`/`target--` (as a statement) to `target = target (+/-) 1`.
  // `target` is a local, a state slot, or an array element — the same set of
  // assignable lvalues `assignFromExpr` handles.
  incDecStmt(target, op, errNode) {
    target = stripParens(target); // `(a)++`, `(arr[i])--`
    const one = { kind: "num", v: 1 };
    if (ts.isElementAccessExpression(target)) {
      const access = this.indexAccess(target);
      this.checkStored(target, op, errNode);
      return this.elementStore(target, access, one, op);
    }
    if (!ts.isIdentifier(target)) {
      throw this.err(errNode, "`++`/`--` target must be a variable or array element");
    }
    const name = target.text;
    const slot = this.localSlot(name, target);
    if (slot !== undefined) {
      if (this.isConstLocal(name, target)) {
        throw this.err(target, `cannot modify const local '${name}'`);
      }
      this.checkStored(target, op, errNode);
      return {
        kind: "local-store",
        slot,
        expr: { kind: "binop", op, left: { kind: "local-load", slot }, right: one },
      };
    }
    if (this.consts.has(name)) throw this.err(target, `cannot modify const '${name}'`);
    if (this.enums.has(name)) throw this.err(target, `cannot modify enum '${name}'`);
    if (this.constArrays.has(name)) {
      throw this.err(target, `cannot modify const array '${name}'`);
    }
    if (this.arrays.has(name)) {
      throw this.err(target, `cannot modify whole array '${name}'; use ${name}[i]++`);
    }
    const g = this.globalIndex.get(name);
    if (g === undefined) {
      throw (
        this.misused(target, name, "a variable") || this.err(target, `unknown variable '${name}'`)
      );
    }
    this.checkStored(target, op, errNode);
    return {
      kind: "assign",
      g,
      expr: { kind: "binop", op, left: { kind: "load", g }, right: one },
    };
  }

  drawCall(stmtNode, call) {
    const name = call.expression.text;
    this.checkCallee(call);
    const { tag, argc } = DRAW_FNS[name];
    if (call.arguments.length !== argc) {
      throw this.err(stmtNode, `${name}() takes exactly ${argc} arguments`);
    }
    return { kind: "emit", tag, args: call.arguments.map((a) => this.expr(a)) };
  }

  // Lower an assignment expression `lhs = rhs` (or compound `lhs op= rhs`) to an
  // IR statement. `errNode` is used for diagnostics when `e` isn't an assignment.
  // The target may be a local (frame slot), a global state slot, or an array
  // element; locals shadow same-named globals.
  assignFromExpr(e, errNode) {
    if (!ts.isBinaryExpression(e)) {
      throw this.err(errNode, "expected an assignment `name = expr;` or a call");
    }
    const compound = COMPOUND_ASSIGN[e.operatorToken.kind];
    if (e.operatorToken.kind !== ts.SyntaxKind.EqualsToken && !compound) {
      const branch = {
        [ts.SyntaxKind.AmpersandAmpersandToken]: "; for `a && f();` write `if (a) f();`",
        [ts.SyntaxKind.BarBarToken]: "; for `a || f();` write `if (!a) f();`",
      }[e.operatorToken.kind];
      throw this.err(errNode, `expected an assignment \`name = expr;\` or a call${branch ?? ""}`);
    }

    const left = stripParens(e.left); // `(a) = 1` is a plain assignment in TS

    // Array element target: `board[i] = e` (and compound forms).
    if (ts.isElementAccessExpression(left)) {
      const acc = this.indexAccess(left);
      const value = this.rightSide(e);
      this.checkStored(left, compound, e, value);
      return this.elementStore(left, acc, value, compound);
    }

    if (!ts.isIdentifier(left)) {
      throw this.err(left, "left side of assignment must be a variable or array element");
    }
    const name = left.text;

    // Local (frame slot) takes precedence over a same-named global.
    const slot = this.localSlot(name, left);
    if (slot !== undefined) {
      if (this.isConstLocal(name, left)) {
        throw this.err(left, `cannot assign to const local '${name}'`);
      }
      let expr = this.rightSide(e);
      this.checkStored(left, compound, e, expr);
      if (compound) expr = applyCompound(compound, { kind: "local-load", slot }, expr);
      return { kind: "local-store", slot, expr };
    }

    if (this.consts.has(name)) {
      throw this.err(left, `cannot assign to const '${name}'`);
    }
    if (this.constArrays.has(name)) {
      throw this.err(left, `cannot assign to const array '${name}'`);
    }
    if (this.arrays.has(name)) {
      throw this.err(
        left,
        `cannot assign to whole array '${name}'; assign an element, e.g. ${name}[i] = ...`,
      );
    }
    const g = this.globalIndex.get(name);
    if (g === undefined) {
      throw (
        this.misused(left, name, "a variable") ||
        this.err(left, `assignment to undeclared variable '${name}'`)
      );
    }
    let expr = this.rightSide(e);
    this.checkStored(left, compound, e, expr);
    // Desugar `x op= e` to `x = x op e`.
    if (compound) expr = applyCompound(compound, { kind: "load", g }, expr);
    return { kind: "assign", g, expr };
  }

  // `arr[idx] = value`, or `arr[idx] op= value` when `op` is given (also
  // `arr[idx]++`). TypeScript evaluates the subscript first and exactly once,
  // then the value. codegen emits the value BEFORE the index (STOREI pops index
  // then value), and a compound/`++` store reads the element through a second
  // copy of the index. Both are observable in the wrong way when:
  //   - the index can trap or has a side effect (a bounds-checked dynamic
  //     subscript, or a call): it must run once, and before the value; or
  //   - the value can trap or has a side effect: its trap/effect must not come
  //     before the subscript's own evaluation (incl. its bounds check); or
  //   - the index calls a function that may change what the value reads.
  // In those cases the flat index (bounds checks included) is computed once
  // into a temp slot first (M16/M17), so the emitted order matches TS. A
  // constant index (e.g. `grid[1][2]`) reads no state and cannot trap, so its
  // position is unobservable and it is left inline.
  elementStore(node, acc, value, op) {
    const { base, len } = acc;
    let index = acc.index;
    const pre = [];
    const indexRisky = mayTrapOrEffect(index); // can trap (bounds) or has a call
    // Hoist the index into a temp (compute it once, first) when either:
    //   - it is risky AND read more than once (a compound/`++` store reads then
    //     writes through the index), so it must not run twice; or
    //   - it is risky AND the value is risky, so the index's own
    //     trap/effect/bounds-check must happen before the value's; or
    //   - it CALLS a function and the value is not a constant: the call may
    //     write state the value reads (`a[h() & 1] = e` where h() does `e++`
    //     must see the new e), so it must run first even though the value
    //     itself cannot trap (M19, found by the fuzzer).
    // A pure index (no trap, no call) is reorder-safe and left inline.
    const indexCalls = irHasCall(index);
    if (
      indexRisky &&
      (op !== undefined || mayTrapOrEffect(value) || (indexCalls && foldIr(value) === undefined))
    ) {
      const slot = this.indexTempSlot(node);
      pre.push({ kind: "local-store", slot, expr: index });
      index = { kind: "local-load", slot };
    }
    const expr = op ? applyCompound(op, { kind: "index", base, len, index }, value) : value;
    const store = { kind: "store-index", base, len, index, expr };
    return pre.length ? { kind: "block", stmts: [...pre, store] } : store;
  }

  // The function's temp slot for an element store's precomputed index. One per
  // function suffices: it is live only within a single store statement, and a
  // statement never nests inside an expression. It is a nameless slot, so user
  // code can never see it.
  indexTempSlot() {
    if (this.scope.ixSlot === undefined) this.scope.ixSlot = this.allocSlot();
    return this.scope.ixSlot;
  }

  // The frame slot of the local/param `name` visible here, or undefined if none.
  localSlot(name, node) {
    const b = this.lookupLocal(name, node);
    return b ? b.slot : undefined;
  }

  // Is the visible local `name` a `const` (so reassignment is illegal)?
  isConstLocal(name, node) {
    const b = this.lookupLocal(name, node);
    return !!(b && b.isConst);
  }

  // Resolve `arr[i]` or `grid[r][c]` (any rank) to { base, len, index }, where
  // `index` is the IR for the row-major flat offset within the array, with
  // every subscript bounds-checked against its dimension (M16). codegen emits
  // base+index then LOADI/STOREI. Only arrays may be indexed, and the rank must
  // match the declaration exactly (partial indexing like `grid[r]` is not a
  // value).
  indexAccess(node) {
    // Peel nested ElementAccessExpressions to collect indices outer-to-inner.
    // `grid[r][c]` -> node(expr=grid[r], arg=c); innermost expr is the name.
    const idxNodes = [];
    let cur = node;
    while (ts.isElementAccessExpression(cur)) {
      if (!cur.argumentExpression) {
        throw this.err(cur, "missing array index");
      }
      this.checkNoOptionalChain(cur);
      idxNodes.unshift(cur.argumentExpression); // prepend: declaration order
      cur = cur.expression;
    }
    if (!ts.isIdentifier(cur)) {
      throw this.err(node, "only an array name may be indexed, e.g. board[i] or grid[r][c]");
    }
    const name = cur.text;
    const arr = this.lookupLocal(name, cur) ? undefined : this.arrays.get(name);
    if (!arr) {
      if (!this.lookupLocal(name, cur) && this.constArrays.has(name)) {
        if (idxNodes.length !== 1) {
          throw this.err(
            node,
            `'${name}' has 1 dimension(s); index it with exactly 1 subscript(s)`,
          );
        }
        // Reached only from a store path (reads are handled by constArrayRead):
        // a const array is immutable.
        throw this.err(
          node,
          `const array '${name}' is read-only; declare a mutable array with 'let ${name}: ${this.values.get(name) & NUMBER ? "i32" : "boolean"}[${this.constArrays.get(name).len}];' to assign to it`,
        );
      }
      throw this.misused(cur, name, "an array") || this.err(node, `unknown array '${name}'`);
    }
    const rank = arr.dims ? arr.dims.length : 1;
    if (idxNodes.length !== rank) {
      throw this.err(
        node,
        `'${name}' has ${rank} dimension(s); index it with exactly ${rank} subscript(s)`,
      );
    }

    // Build the flat offset: Σ idx_i * stride_i. For a 1-D array stride is [1]
    // so this reduces to the single index.
    //
    // Each subscript is checked against ITS OWN dimension (M16), not just the
    // flat total: `grid[0][C]` would otherwise land in row 1, and `board[N]` in
    // the next state slot. A constant subscript is checked here; a dynamic one
    // is wrapped in a `bounds` node that traps at run time.
    const strides = arr.strides || [1];
    const dims = arr.dims || [arr.len];
    let index = null;
    for (let d = 0; d < idxNodes.length; d++) {
      const sub = this.expr(idxNodes[d]);
      this.requireNumber(idxNodes[d], "an index");
      const k = foldIr(sub);
      let term0;
      if (k !== undefined) {
        if (k < 0 || k >= dims[d]) {
          const which = rank > 1 ? `subscript ${d + 1} of '${name}'` : `index into '${name}'`;
          throw this.err(
            idxNodes[d],
            `${which} is ${k}, out of bounds (valid range is 0..${dims[d] - 1})`,
          );
        }
        term0 = { kind: "num", v: k };
      } else {
        term0 = { kind: "bounds", expr: sub, n: dims[d] };
      }
      const s = strides[d];
      const term =
        s === 1 ? term0 : { kind: "binop", op: "MUL", left: term0, right: { kind: "num", v: s } };
      index = index === null ? term : { kind: "binop", op: "ADD", left: index, right: term };
    }
    return { base: arr.base, len: arr.len, index };
  }

  // M42: lower a read of a const-array element `K[i]`. Returns the value IR, or
  // null if `node` is not a const-array access (so the caller falls through to
  // the normal state-array path). A const array is immutable compile-time data
  // with no runtime slot, so:
  //   - a constant index folds to the stored literal (bounds-checked here);
  //   - a dynamic index lowers to a value selection over the stored literals,
  //     guarded by a bounds check so an out-of-range index traps exactly like a
  //     real array (bad-global), matching TS/array semantics.
  constArrayRead(node) {
    // Peel the access; only `K[i]` (single subscript, name is a const array).
    if (!ts.isElementAccessExpression(node)) return null;
    const base = node.expression;
    if (!ts.isIdentifier(base)) return null; // e.g. K[a][b] — base isn't a name
    const ca = this.lookupLocal(base.text, base) ? undefined : this.constArrays.get(base.text);
    if (!ca) return null;
    if (!node.argumentExpression) throw this.err(node, "missing array index");
    this.checkNoOptionalChain(node);
    const idx = this.expr(node.argumentExpression);
    this.requireNumber(node.argumentExpression, "an index");

    // Constant index: fold to the literal (compile-time bounds check).
    const k = foldIr(idx);
    if (k !== undefined) {
      if (k < 0 || k >= ca.len) {
        throw this.err(
          node.argumentExpression,
          `index into const array '${base.text}' is ${k}, out of bounds (valid range is 0..${ca.len - 1})`,
        );
      }
      return { kind: "num", v: ca.values[k] | 0 };
    }

    // Dynamic index: bounds-check it (traps out-of-range, yields 0..len-1), then
    // select the matching value. A single-element table needs no selection.
    const checked = { kind: "bounds", expr: idx, n: ca.len };
    if (ca.len === 1) {
      // bounds yields 0; the value is constant. Evaluate the check for its trap
      // effect, then DROP it via a `block`-less select: (checked * 0) + v0.
      return {
        kind: "binop",
        op: "ADD",
        left: { kind: "binop", op: "MUL", left: checked, right: { kind: "num", v: 0 } },
        right: { kind: "num", v: ca.values[0] | 0 },
      };
    }
    // The selection reads the validated index from a temp slot, so that the
    // (possibly effectful) index and its bounds check run exactly once. `seq`:
    // store the index to the slot, then evaluate the selection.
    const slot = this.tableTempSlot();
    const value = selectInRun(ca.values, { kind: "local-load", slot });
    return { kind: "seq", store: { slot, expr: checked }, value };
  }

  // The function's temp slot for the index of a const-array read. One suffices:
  // between its store and its last read only literals are evaluated, so no other
  // read can come in between. It is not indexTempSlot, which holds an element
  // store's index while the stored value — possibly a const-array read — runs.
  tableTempSlot() {
    if (this.scope.tableSlot === undefined) this.scope.tableSlot = this.allocSlot();
    return this.scope.tableSlot;
  }

  ifStmt(node) {
    const cond = this.expr(node.expression);
    const then = this.bodyStmt(node.thenStatement);
    const els = node.elseStatement ? this.bodyStmt(node.elseStatement) : null;
    return { kind: "if", cond, then, els };
  }

  whileStmt(node, label) {
    const cond = this.expr(node.expression);
    const body = this.bodyStmt(node.statement);
    return { kind: "while", cond, body, label };
  }

  // `do { body } while (cond);` — runs the body once, then repeats while cond is
  // nonzero. A dedicated IR node (not desugared to `while`) so break/continue
  // get the right targets: break -> after the loop, continue -> the cond test.
  doWhileStmt(node, label) {
    const body = this.bodyStmt(node.statement);
    const cond = this.expr(node.expression);
    return { kind: "dowhile", cond, body, label };
  }

  // `L: <loop>` — a labeled loop, so a `break L;`/`continue L;` anywhere inside
  // can target THIS loop (not just the innermost one). Only loops may be
  // labeled in this subset — a label on any other statement is rejected, since
  // `break L` to a non-loop block is the one JS form we don't lower. The label
  // is attached to the loop's IR node and matched by the codegen loop stack.
  labeledStmt(node) {
    const label = node.label.text;
    const inner = node.statement;
    if (ts.isWhileStatement(inner)) return this.whileStmt(inner, label);
    if (ts.isDoStatement(inner)) return this.doWhileStmt(inner, label);
    if (ts.isForStatement(inner)) return this.forStmt(inner, label);
    if (ts.isForOfStatement(inner)) return this.forOfStmt(inner, label);
    throw this.err(
      node,
      `label '${label}:' may only be placed on a loop (for/for-of/while/do-while); a label on any other statement is not supported`,
    );
  }

  // --- expressions ---

  // M36: public entry for every expression. Builds the IR via exprInner, then
  // stamps the node's source position onto the result (unless already set by a
  // more precise inner build — e.g. paren/`as` erasure returns the child
  // unchanged, which keeps its own, tighter src). Recursion goes through this
  // wrapper (the 30+ internal `this.expr(...)` calls), so every node is tagged.
  expr(node) {
    const r = this.exprInner(node);
    this.attachSrc(r, node);
    return r;
  }

  // The right side of a binary expression or an assignment.
  rightSide(node) {
    if (node.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken) {
      return { kind: "num", v: this.exponent(node.right) };
    }
    const ir = this.expr(node.right);
    if (UNSIGNED_SHIFTS.has(node.operatorToken.kind)) {
      this.checkUnsignedShift(node, foldIr(ir) ?? this.tryEvalConst(node.right));
    }
    return ir;
  }

  // An operand of a built-in that may read it more than once: a constant
  // expression becomes the literal it folds to, so that it counts as a leaf.
  operand(node) {
    const ir = this.expr(node);
    const v = foldIr(ir);
    return v === undefined || ir.kind === "num" ? ir : { kind: "num", v };
  }

  exprInner(node) {
    if (ts.isParenthesizedExpression(node)) return this.expr(node.expression);

    // Type assertions `e as i32`, `e satisfies boolean`, and the legacy `<i32>e` are
    // erased, as in TS: they carry no runtime meaning. Accepting them lets `.ts2` be
    // written the way real TypeScript often is, e.g. `(a & 0xFF) as i32`. One that
    // claims another type than the value has is an error (asserted()). `e!` is likewise
    // erased (there is no null/undefined).
    if (this.isErasedAssertion(node)) return this.asserted(node, (e) => this.expr(e));

    if (ts.isNumericLiteral(node)) {
      return { kind: "num", v: this.intLiteral(node) };
    }
    const bool = booleanLiteral(node);
    if (bool !== undefined) return { kind: "num", v: bool };

    // A single-character string literal is a char literal: its i32 is the
    // character's code point (e.g. 'A' -> 65). Handy for tile ids / glyphs.
    if (ts.isStringLiteral(node)) {
      return { kind: "num", v: this.charLiteral(node) };
    }

    // `E.Member` and `arr.length`: constants, the only values behind a `.` (there are
    // no objects).
    if (ts.isPropertyAccessExpression(node)) {
      return { kind: "num", v: this.member(node, (n) => this.operand(n)) };
    }

    if (ts.isIdentifier(node)) {
      // Local/param shadows a same-named const or global.
      const slot = this.localSlot(node.text, node);
      if (slot !== undefined) return { kind: "local-load", slot };
      // A module-level const inlines to its folded value (no runtime slot).
      if (this.consts.has(node.text)) {
        return { kind: "num", v: this.consts.get(node.text) };
      }
      if (this.arrays.has(node.text)) {
        throw this.err(node, `array '${node.text}' must be indexed, e.g. ${node.text}[i]`);
      }
      if (this.constArrays.has(node.text)) {
        throw this.err(node, `const array '${node.text}' must be indexed, e.g. ${node.text}[i]`);
      }
      const g = this.globalIndex.get(node.text);
      if (g === undefined) {
        throw (
          this.misused(node, node.text, "a value") ||
          this.err(node, `unknown variable '${node.text}'`)
        );
      }
      return { kind: "load", g };
    }

    if (ts.isElementAccessExpression(node)) {
      // M42: a const-array read `K[i]` has no runtime slot — fold a constant
      // index to its literal, or lower a dynamic index to a value selection.
      const ca = this.constArrayRead(node);
      if (ca) return ca;
      const { base, len, index } = this.indexAccess(node);
      return { kind: "index", base, len, index };
    }

    if (ts.isPrefixUnaryExpression(node)) {
      if (node.operator === ts.SyntaxKind.MinusToken) {
        return { kind: "neg", expr: this.signed(node) };
      }
      if (node.operator === ts.SyntaxKind.PlusToken) {
        return this.signed(node); // unary + is identity
      }
      if (node.operator === ts.SyntaxKind.ExclamationToken) {
        return { kind: "not", expr: this.expr(node.operand) };
      }
      if (node.operator === ts.SyntaxKind.TildeToken) {
        // Bitwise NOT. For 32-bit ints `~x === -x - 1`, so we lower to existing
        // IR (no new VM op): SUB(NEG(x), 1).
        return {
          kind: "binop",
          op: "SUB",
          left: { kind: "neg", expr: this.signed(node) },
          right: { kind: "num", v: 1 },
        };
      }
      // `++x` / `--x` are not expressions here (no value-producing side effects);
      // they are supported only as statements (see exprStmt). Give a targeted hint.
      if (
        node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken
      ) {
        throw this.err(
          node,
          "`++`/`--` may only be used as a statement (e.g. `i++;`), not inside an expression",
        );
      }
      throw this.err(node, "unsupported unary operator (only -, +, !, ~)");
    }

    // A postfix `i++`/`i--` as an expression value is not supported (only as a
    // statement). Give the same targeted hint as the prefix form.
    if (ts.isPostfixUnaryExpression(node)) {
      throw this.err(
        node,
        "`++`/`--` may only be used as a statement (e.g. `i++;`), not inside an expression",
      );
    }

    if (ts.isCallExpression(node)) return this.call(node);

    if (ts.isConditionalExpression(node)) {
      // `cond ? a : b`. Only the selected arm is evaluated, as in TS (M16): a
      // pure, trap-free pair lowers branch-free, otherwise codegen emits a real
      // branch — so an arm may call a function or divide by a runtime value.
      const cond = this.expr(node.condition);
      const whenTrue = this.expr(node.whenTrue);
      const whenFalse = this.expr(node.whenFalse);
      return { kind: "ternary", cond, whenTrue, whenFalse };
    }

    if (ts.isBinaryExpression(node)) {
      const k = node.operatorToken.kind;
      // Logical &&/|| with TS short-circuit semantics (see file note).
      if (k === ts.SyntaxKind.AmpersandAmpersandToken) {
        return logic("AND", this.expr(node.left), this.expr(node.right));
      }
      if (k === ts.SyntaxKind.BarBarToken) {
        return logic("OR", this.expr(node.left), this.expr(node.right));
      }
      if (k === ts.SyntaxKind.AsteriskAsteriskToken) {
        const base = this.tryEvalConst(node.left);
        const x = base === undefined ? this.operand(node.left) : { kind: "num", v: base };
        return power(x, this.exponent(node.right));
      }
      const op = BINOP[k];
      if (!op) {
        throw this.err(node, `unsupported operator '${node.operatorToken.getText(this.sf)}'`);
      }
      const ir = { kind: "binop", op, left: this.expr(node.left), right: this.rightSide(node) };
      this.checkStrictEquality(node);
      return ir;
    }

    throw this.err(node, "unsupported expression");
  }

  call(node, { asStatement = false } = {}) {
    if (this.isMath(node.expression)) return this.mathCall(node, (n) => this.operand(n));
    if (!ts.isIdentifier(node.expression)) {
      // A property call like `arr.push(x)`. Point at what the subset offers instead of
      // a generic "only direct calls". (M42)
      const hint = ts.isPropertyAccessExpression(node.expression)
        ? " — .ts2 has no methods; call a top-level function name(args) instead."
        : "";
      throw this.err(node, `only direct function calls are supported (name(args))${hint}`);
    }
    this.checkCallee(node);
    const fn = node.expression.text;

    // hash() — reduce a string/char-code sequence to an i32 (FNV-1a + triple32,
    // M43; src/hash.js, docs/design/hash-reduction.md). Two forms:
    //
    //   hash("literal")   folds ENTIRELY at compile time to the i32 constant.
    //                     The literal is hashed here as its UTF-16 code units
    //                     (what charCodeAt gives), so the plaintext string never
    //                     reaches the bytecode. This is the only place the
    //                     subset accepts a multi-char string literal.
    //   hash(buf, N)      runtime hash of a fixed-length array `buf: i32[N]` of
    //                     char codes, one UTF-16 code unit per element. N must
    //                     be a constant (the array's length or a smaller
    //                     constant), so the FNV loop fully UNROLLS into existing
    //                     MUL/XOR/SHR ops — no new VM opcode, and the hash melts
    //                     into ordinary instructions (good for obfuscation).
    //                     Each element is mixed as a whole i32, never truncated.
    //
    // Reads like ordinary TS: `if (hash(input, n) === hash("WIN")) { ... }`.
    if (fn === "hash") {
      return this.hashCall(node);
    }

    // Built-in min/max lower to pure binops (no call frame).
    if (fn === "min" || fn === "max") {
      if (node.arguments.length !== 2) {
        throw this.err(node, `${fn}() takes exactly 2 arguments`);
      }
      return {
        kind: "binop",
        op: fn === "min" ? "MIN" : "MAX",
        left: this.expr(node.arguments[0]),
        right: this.expr(node.arguments[1]),
      };
    }

    // 3-arg min3/max3 fold to a left-nested pair of MIN/MAX binops. Each argument
    // is evaluated exactly once.
    if (fn === "min3" || fn === "max3") {
      if (node.arguments.length !== 3) {
        throw this.err(node, `${fn}() takes exactly 3 arguments`);
      }
      const op = fn === "min3" ? "MIN" : "MAX";
      const [a, b, c] = node.arguments.map((x) => this.expr(x));
      return { kind: "binop", op, left: { kind: "binop", op, left: a, right: b }, right: c };
    }

    // Fixed-point mulfp/divfp (M40) lower to a single dedicated VM opcode with a
    // 64-bit intermediate. Each argument is evaluated exactly once and in order
    // (a, b, shift). The dedicated `fpop` IR node pushes all three operands then
    // emits MULFP/DIVFP (codegen.js), which pops shift, b, a. divfp can trap
    // (/0), tracked by mayTrapOrEffect.
    if (fn === "mulfp" || fn === "divfp") {
      if (node.arguments.length !== 3) {
        throw this.err(node, `${fn}() takes exactly 3 arguments (value, value, shift)`);
      }
      const [a, b, s] = node.arguments.map((x) => this.expr(x));
      return { kind: "fpop", op: fn === "mulfp" ? "MULFP" : "DIVFP", a, b, shift: s };
    }

    // lerp(a, b, t, shift) = a + mulfp(b - a, t, shift): fixed-point linear
    // interpolation (M46). t is a Q(shift) fraction (0 -> a, 1<<shift -> b). It
    // reuses the MULFP opcode so (b-a)*t keeps its 64-bit intermediate, exact for
    // any i32 endpoints. `a` is read twice.
    if (fn === "lerp") {
      if (node.arguments.length !== 4) {
        throw this.err(node, "lerp() takes exactly 4 arguments (a, b, t, shift)");
      }
      const [a, b, t, shift] = node.arguments.map((x) => this.operand(x));
      if (!isLeafOperand(a) || (a.kind === "load" && irHasCall(b))) {
        return { kind: "lerp", a, b, t, shift };
      }
      const delta = { kind: "binop", op: "SUB", left: b, right: a };
      return {
        kind: "binop",
        op: "ADD",
        left: a,
        right: { kind: "fpop", op: "MULFP", a: delta, b: t, shift },
      };
    }

    // Built-in pure helpers that lower to existing ops (no new VM op, no call
    // frame): abs, sign, clamp, avg. abs/sign/avg read an operand more than once.
    // A leaf operand (a literal or a slot read) is simply repeated; any other is
    // evaluated once and copied on the operand stack (the `abs`/`sign`/`avg`/
    // `lerp` IR nodes), so a call in it runs exactly once, in source order, and
    // nesting does not multiply the code.
    if (fn === "abs" || fn === "sign" || fn === "clamp" || fn === "avg") {
      const want = fn === "clamp" ? 3 : fn === "avg" ? 2 : 1;
      if (node.arguments.length !== want) {
        throw this.err(node, `${fn}() takes exactly ${want} argument${want === 1 ? "" : "s"}`);
      }
      const args = node.arguments.map((a) => this.operand(a));
      if (fn === "abs") return absolute(args[0]);
      if (fn === "sign") return signOf(args[0]);
      if (fn === "avg") {
        // Overflow-safe floor average (M46): (a & b) + ((a ^ b) >> 1). Unlike
        // (a + b) >> 1 this never overflows i32 — a+b can wrap, but a&b and a^b
        // cannot, and SHR is arithmetic so the result is floor((a+b)/2) for all
        // i32.
        if (!args.every(isLeafOperand)) return { kind: "avg", left: args[0], right: args[1] };
        return {
          kind: "binop",
          op: "ADD",
          left: { kind: "binop", op: "BAND", left: args[0], right: args[1] },
          right: {
            kind: "binop",
            op: "SHR",
            left: { kind: "binop", op: "BXOR", left: args[0], right: args[1] },
            right: { kind: "num", v: 1 },
          },
        };
      }
      // clamp(x, lo, hi) = min(max(x, lo), hi): each operand is read once.
      return {
        kind: "binop",
        op: "MIN",
        left: { kind: "binop", op: "MAX", left: args[0], right: args[1] },
        right: args[2],
      };
    }

    // Fixed-point conversions with a CONSTANT shift (M46): tofp(x, shift) and
    // fromfp(x, shift). The shift must fold to a constant in 0..31 — tofp is
    // `x << shift`; fromfp rounds via `(x + half) >> shift` where half = the
    // compile-time 1<<(shift-1) (0 for shift 0), so the rounding bias is a folded
    // literal, not a runtime branch. x appears exactly once in each.
    if (fn === "tofp" || fn === "fromfp") {
      if (node.arguments.length !== 2) {
        throw this.err(node, `${fn}() takes exactly 2 arguments (value, shift)`);
      }
      const x = this.expr(node.arguments[0]);
      const shiftIr = this.expr(node.arguments[1]);
      const shift = foldIr(shiftIr);
      if (shift === undefined) {
        throw this.err(
          node,
          `${fn}(): the shift must be a constant in 0..31 (the fixed-point scale is fixed at compile time)`,
        );
      }
      if (shift < 0 || shift > 31) {
        throw this.err(node, `${fn}(): shift ${shift} is out of range (must be 0..31)`);
      }
      if (fn === "tofp") {
        // x << shift
        return { kind: "binop", op: "SHL", left: x, right: { kind: "num", v: shift } };
      }
      // fromfp: round to nearest, half away from zero toward +inf via +half then
      // arithmetic SHR. half is 0 when shift==0 (SHR by 0 is identity).
      const half = shift === 0 ? 0 : 1 << (shift - 1);
      return {
        kind: "binop",
        op: "SHR",
        left: { kind: "binop", op: "ADD", left: x, right: { kind: "num", v: half } },
        right: { kind: "num", v: shift },
      };
    }

    // Integer square root (M47): isqrt(x) -> floor(sqrt(x)), 0 for x < 0. Unlike
    // the macros above it lowers to a dedicated ISQRT opcode (the bit-by-bit
    // method has no finite expression-tree form). A fully-constant isqrt folds in
    // evalConst / the bytecode peephole.
    if (fn === "isqrt") {
      if (node.arguments.length !== 1) {
        throw this.err(node, "isqrt() takes exactly 1 argument");
      }
      return { kind: "isqrt", expr: this.expr(node.arguments[0]) };
    }

    // User-defined function call -> a real CALL frame.
    const sig = this.sigs.get(fn);
    if (!sig) {
      if (DRAW_FNS[fn]) {
        throw this.err(
          node,
          `'${fn}()' is a draw command and may only be used as a statement, not in an expression`,
        );
      }
      throw this.err(node, `unknown function '${fn}'${CONVERSIONS[fn] ?? ""}`);
    }
    if (fn === "tick") {
      throw this.err(node, "`tick()` is the entry point and cannot be called");
    }
    if (node.arguments.length !== sig.nparams) {
      throw this.err(node, `${fn}() takes exactly ${sig.nparams} argument(s)`);
    }
    // A void function has no value, so it may not appear in an expression.
    if (sig.isVoid && !asStatement) {
      throw this.err(
        node,
        `'${fn}()' returns void and can only be called as a statement, not used in an expression`,
      );
    }
    const args = node.arguments.map((a) => this.expr(a));
    sig.params.forEach((p, i) => {
      this.requireType(p.type, node.arguments[i], `parameter '${p.name}' of ${fn}()`);
    });
    return { kind: "call", name: fn, args };
  }

  // Is `node` a member of the built-in `Math`? A program that declares something of
  // that name hides it, as in TS; an enum is then the only kind that has members.
  isMath(node) {
    if (!ts.isPropertyAccessExpression(node)) return false;
    const { expression: object } = node;
    if (!ts.isIdentifier(object) || object.text !== "Math") return false;
    return !(
      this.lookupLocal("Math", object) ||
      this.isEnumMember("Math") ||
      this.topLevel.has("Math")
    );
  }

  // `Math.name(...)` as IR (M84). `operand` lowers an argument: to an expression at run
  // time, to a number in a constant expression. Both go through here, so a value folded
  // at build time cannot differ from the one the VM computes.
  mathCall(node, operand) {
    this.checkCallSyntax(node);
    this.checkNoOptionalChain(node.expression);
    const { op, args, rounding, reason } = readMathCall(node, this);
    if (op === "pow") return power(operand(args[0]), this.exponent(args[1], operand));
    const [x, ...rest] = args.map(operand);
    switch (op) {
      case "refused":
        throw this.err(node, reason);
      case "max":
      case "min":
        return rest.reduce(
          (left, right) => ({ kind: "binop", op: op === "max" ? "MAX" : "MIN", left, right }),
          x,
        );
      case "abs":
        return absolute(x);
      case "sign":
        return signOf(x);
      case "imul":
        return { kind: "binop", op: "MUL", left: x, right: rest[0] };
      case "isqrt":
        return { kind: "isqrt", expr: x };
      case "quotient":
        return rest.length === 2
          ? { kind: "muldiv", a: x, b: rest[0], d: rest[1], mode: ROUNDING[rounding] }
          : roundedQuotient(x, rest[0], ROUNDING[rounding]);
    }
    throw new Error(`cannot lower Math operation: ${op}`);
  }

  // The exponent of a power, which must be known at build time: there is no loop to
  // multiply in.
  exponent(node, operand = (n) => this.operand(n)) {
    const ir = operand(node);
    const n = foldIr(ir) ?? this.tryEvalConst(node);
    if (n === undefined) {
      throw this.err(
        node,
        "the exponent must be a constant, as in x ** 2. For a power of two write 1 << n; otherwise multiply in a loop",
      );
    }
    if (n < 0) throw this.err(node, negativeExponent(n));
    return n;
  }

  // The value of `object.name` outside a call: an enum member or the length of an array.
  // Both are constants. `operand` is as in mathCall().
  member(node, operand) {
    if (this.isMath(node)) throw this.err(node, mathValueError(node.name.text));
    const length = node.name.text === "length" ? this.arrayLength(node, operand) : undefined;
    return length ?? this.enumMember(node);
  }

  // `board.length` or `grid[r].length`: the size it was declared with, or undefined if
  // `node` does not start with the name of an array. All rows of a grid are equally long,
  // so `r` does not matter and is not evaluated at run time. It is checked all the same:
  // a constant must be in range, and a subscript that would do something is refused.
  arrayLength(node, operand) {
    const subscripts = [];
    let object = node.expression;
    while (ts.isElementAccessExpression(object)) {
      subscripts.unshift(object);
      object = object.expression;
    }
    if (!ts.isIdentifier(object)) return undefined;
    const dims = this.dimensions(object);
    if (!dims) return undefined;
    this.checkNoOptionalChain(node);
    if (subscripts.length >= dims.length) {
      const text = node.expression.getText(this.sf);
      throw this.err(node, `'${text}' is an i32, not an array, so it has no length`);
    }
    subscripts.forEach((access, i) => {
      this.checkNoOptionalChain(access);
      const index = operand(access.argumentExpression);
      const k = foldIr(index);
      if (k === undefined ? mayTrapOrEffect(index) : k < 0 || k >= dims[i]) {
        throw this.err(
          access.argumentExpression,
          k === undefined
            ? `this subscript is not evaluated, because all rows of '${object.text}' have the same length; write ${object.text}${"[0]".repeat(subscripts.length)}.length`
            : `subscript ${i + 1} of '${object.text}' is ${k}, out of bounds (valid range is 0..${dims[i] - 1})`,
        );
      }
    });
    return dims[subscripts.length];
  }

  // The dimensions of the array that `id` names, or undefined if it names none. A
  // constant is evaluated before the state is laid out, so a state array is looked up in
  // the source then. Like any other name, it must be declared above.
  dimensions(id) {
    const name = id.text;
    if (this.lookupLocal(name, id) || this.isEnumMember(name)) return undefined;
    if (this.constArrays.has(name)) return [this.constArrays.get(name).len];
    if (this.arrays.has(name)) return this.arrays.get(name).dims;
    this.checkEvaluated(id);
    const { kind, node } = this.topLevel.get(name) ?? {};
    const type = kind === "state slot" && this.stateArrayType(node);
    if (!type) return undefined;
    if (node.pos > id.pos) throw this.err(id, `'${name}' is used before its declaration`);
    return this.arrayDims(node, type);
  }

  // M43: lower a hash() call. See the comment at its call() dispatch for the two
  // forms. Both compute FNV-1a + triple32 (src/hash.js) — the literal form folds
  // to a constant in JS; the runtime form unrolls to IR that computes the SAME
  // function, so the two agree bit-for-bit (compiler fold vs VM run), just like
  // mulfp/divfp. No new VM opcode: it lowers to existing MUL/XOR/SHR.
  hashCall(node) {
    const args = node.arguments;
    if (args.length === 0) {
      throw this.err(node, "hash() takes a string literal, or an array and a length");
    }

    // Form 1: hash("literal") — fold entirely at compile time.
    if (ts.isStringLiteral(args[0])) {
      if (args.length !== 1) {
        throw this.err(node, 'hash("literal") takes exactly one argument (the string)');
      }
      // The whole point: the plaintext string is consumed here and only its i32
      // hash survives into the IR/bytecode. Keyed by the per-build finalizer key
      // (M43-B) so the folded constant differs per build.
      return { kind: "num", v: hashString(args[0].text, this.hashKey) | 0 };
    }

    // Form 2: hash(buf, N) — runtime hash of a fixed-length char-code array.
    if (args.length !== 2) {
      throw this.err(
        node,
        'hash() takes either a string literal, or an array and a constant length: hash("WIN") or hash(buf, N)',
      );
    }
    if (
      !ts.isIdentifier(args[0]) ||
      this.lookupLocal(args[0].text, args[0]) ||
      !this.arrays.has(args[0].text)
    ) {
      throw this.err(
        node,
        "hash(buf, N): the first argument must be the name of a fixed-length array of char codes",
      );
    }
    const arr = this.arrays.get(args[0].text);
    if (arr.dims && arr.dims.length !== 1) {
      throw this.err(node, "hash(buf, N): the array must be one-dimensional");
    }
    const lenExpr = this.expr(args[1]);
    const n = foldIr(lenExpr);
    if (n === undefined) {
      throw this.err(
        node,
        "hash(buf, N): the length N must be a constant (the FNV loop is unrolled at compile time)",
      );
    }
    if (n < 0 || n > arr.len) {
      throw this.err(
        node,
        `hash(buf, N): length ${n} is out of range for an array of ${arr.len} element(s)`,
      );
    }

    // Nothing to read: the hash of the empty sequence is a constant.
    if (n === 0) return { kind: "num", v: hashBytes([], this.hashKey) };

    // The FNV-1a loop unrolled, then triple32, as one chain over a running value
    // `h`. Mirrors hash.js/hashBytes bit-for-bit: 0x811c9dc5 start, XOR each
    // element, MUL by the FNV prime; then the three triple32 rounds. MUL is the
    // VM's wrapping (Math.imul) multiply, and each XOR-fed shift is logical
    // (USHR). A round reads h twice; `xorshr` does that through a copy on the
    // stack, so the loop below it is emitted once and not once per read.
    const num = (v) => ({ kind: "num", v: v | 0 });
    const op = (name, v) => ({ op: name, arg: num(v) });
    const steps = [];
    for (let i = 0; i < n; i++) {
      const elem = { kind: "index", base: arr.base, len: arr.len, index: num(i) };
      steps.push({ op: "BXOR", arg: elem }, op("MUL", 0x01000193));
    }
    // triple32 finalizer (constants/shifts fixed — see hash.js). When a per-build
    // finalizer key is present (M43-B), wrap the core with keyed input/output
    // whitening + an odd multiply — the SAME shell hash.js applies — so the
    // unrolled runtime hash matches the keyed compile-time fold bit-for-bit.
    const key = this.hashKey;
    if (key) steps.push(op("BXOR", key.K0)); // keyed input whitening
    steps.push({ xorshr: 17 }, op("MUL", 0xed5ad4bb));
    steps.push({ xorshr: 11 }, op("MUL", 0xac4c1b51));
    steps.push({ xorshr: 15 }, op("MUL", 0x31848bab));
    steps.push({ xorshr: 14 });
    if (key) {
      steps.push(op("MUL", key.M)); // odd multiply (bijective diffusion)
      steps.push(op("BXOR", key.K1)); // keyed output whitening
    }
    return { kind: "pipe", expr: num(0x811c9dc5), steps };
  }

  intLiteral(node) {
    const text = node.getText(this.sf);
    if (/[.eE]/.test(text) && !/^0[xX]/.test(text)) {
      const rounding = roundingAround(node, this) ?? "round";
      throw this.err(
        node,
        `only integer literals are allowed (no floats)${ratioHint(node, text, rounding)}`,
      );
    }
    const n = Number(text.replace(/_/g, ""));
    // Accept signed i32 and unsigned u32 (e.g. 0xRRGGBBAA color constants);
    // both are stored as the i32 bit pattern.
    if (!Number.isInteger(n) || n < -2147483648 || n > 4294967295) {
      throw this.err(node, `integer literal out of 32-bit range: ${text}`);
    }
    return n | 0;
  }

  // A char literal `'A'` -> the code point of its single character (65). Must be
  // exactly one UTF-16 code unit (the subset is ASCII/BMP; values 0..0xFFFF fit
  // an i32). Escapes like '\n', '\t', '\0', '\\', '\'' are honored via `node.text`
  // (TS already unescapes it). An empty or multi-char string is an error.
  charLiteral(node) {
    const s = node.text; // already unescaped by the TS parser
    if (s.length !== 1) {
      throw this.err(
        node,
        `a string literal is only valid as a char literal of exactly one character (got ${JSON.stringify(
          s,
        )}); multi-character and empty strings are not supported`,
      );
    }
    return s.charCodeAt(0) | 0;
  }

  // Resolve an enum member access `E.Member` to its folded i32 value. Both `E`
  // and `E.Member` must be known from a top-level `enum E { ... }` collected by
  // collectEnum.
  enumMember(node) {
    if (!ts.isIdentifier(node.expression) || !ts.isIdentifier(node.name)) {
      throw this.err(node, "`.` is supported only in `Enum.Member`, `array.length` and `Math.*`");
    }
    this.checkNoOptionalChain(node);
    const enumName = node.expression.text;
    const hidden = this.lookupLocal(enumName, node.expression) || this.isEnumMember(enumName);
    const members = hidden ? undefined : this.enumMembers(node.expression, enumName);
    if (!members) {
      const wanted = node.name.text === "length" ? "array" : "enum";
      throw (
        this.misused(node.expression, enumName, `an ${wanted}`) ||
        this.err(
          node.expression,
          `unknown ${wanted} '${enumName}' (\`.\` is supported only in \`Enum.Member\`, \`array.length\` and \`Math.*\`)`,
        )
      );
    }
    const member = node.name.text;
    if (!members.has(member)) {
      if (this.enumScope && this.enumScope.name === enumName) this.checkNotLaterMember(node.name);
      throw this.err(node.name, `enum '${enumName}' has no member '${member}'`);
    }
    return members.get(member);
  }

  // Refuse a member of the enum being evaluated that has no value yet: itself, or
  // one further down. Looking past it would find an outer const of that name,
  // which TS does not do.
  checkNotLaterMember(id) {
    if (this.isEnumMember(id.text)) {
      throw this.err(
        id,
        `enum member '${this.enumScope.name}.${id.text}' is used before it has a value (an initializer may use only the members above it)`,
      );
    }
  }

  // The members of a top-level enum, or undefined if there is none of that name.
  // While enums and consts are still being evaluated the enum may be the current
  // one (its earlier members are known), or one further down: a const may use
  // that, and it is evaluated now. An enum may not use a later enum, as in TS.
  enumMembers(node, name) {
    const cur = this.enumScope;
    if (cur && cur.name === name) return cur.members;
    const decl = this.enumNodes.get(name);
    if (decl && !this.enums.has(name)) {
      if (cur && decl.pos > cur.node.pos) {
        throw this.err(node, `enum '${name}' is used before its declaration`);
      }
      this.collectEnum(decl, node);
    }
    return this.enums.get(name);
  }
}

// M42: a short, actionable hint for a type that `.ts2` lacks, written while
// porting TS. The goal is to say WHAT to write instead, not just "no". Returns "" when nothing specific applies (the caller appends it, so an
// empty string is harmless). Keep each hint to one sentence.
function typeHint(typeNode) {
  if (!typeNode) return "";
  const k = typeNode.kind;
  // `number` / `float` / `double` — the most common port, and the one with a
  // real answer: fixed-point.
  if (
    k === ts.SyntaxKind.NumberKeyword ||
    (ts.isTypeReferenceNode(typeNode) &&
      ts.isIdentifier(typeNode.typeName) &&
      /^(number|float|double)$/.test(typeNode.typeName.text))
  ) {
    return " — .ts2 has no float; use i32 and fixed-point for fractions (store value*256, multiply with mulfp(a,b,8)). See examples/recipes/fixed-point/.";
  }
  if (k === ts.SyntaxKind.StringKeyword) {
    return " — .ts2 has no string type; represent text as i32 codes (char literals like 'A') or an enum.";
  }
  if (k === ts.SyntaxKind.TypeLiteral || k === ts.SyntaxKind.ObjectKeyword) {
    return " — .ts2 has no objects; use separate i32 state slots, or a fixed-size array.";
  }
  return "";
}

// How to multiply by a decimal in integers: `x * 1.1` is `x * 11 / 10`, inside the function
// `Math[rounding]`. Returns "" where that advice does not fit.
function ratioHint(literal, text, rounding) {
  const [, whole, fraction] = /^(\d*)\.(\d+)$/.exec(text.replaceAll("_", "")) ?? [];
  const { parent } = literal;
  if (!fraction || !ts.isBinaryExpression(parent)) return "";
  const [value, scale] = [Number(whole + fraction), 10 ** fraction.length];
  if (value === 0 || value > INT_MAX || scale > INT_MAX) return "";
  const times = parent.operatorToken.kind === ts.SyntaxKind.AsteriskToken;
  const over = parent.operatorToken.kind === ts.SyntaxKind.SlashToken && parent.right === literal;
  if (!times && !over) return "";
  const ratio = times ? `${value} / ${scale}` : `${scale} / ${value}`;
  return `; write \`${times ? "*" : "/"} ${text}\` as \`* ${ratio}\`, inside Math.${rounding}()`;
}

function isLetList(list) {
  return (list.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Let;
}

function isConstList(list) {
  return (list.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const;
}

// An unlabeled `break;`.
function isPlainBreak(s) {
  return s !== undefined && ts.isBreakStatement(s) && !s.label;
}

// Does `node` hold a `break` that leaves the switch it is directly in — an
// unlabeled one NOT itself nested inside a loop or an inner `switch`, which
// would capture it instead? Decides whether the if/else chain needs a break
// target (a `breakable` wrapper, M18). A `continue` never targets a switch, and
// a labeled jump names an enclosing loop; the codegen loop stack resolves both.
function breaksOutOfSwitch(node) {
  if (ts.isBreakStatement(node)) return !node.label;
  if (ts.isIterationStatement(node, false) || ts.isSwitchStatement(node)) return false;
  return ts.forEachChild(node, (c) => (breaksOutOfSwitch(c) ? true : undefined)) === true;
}

// Can control run off the end of these statements? Used for the fall-through
// rule of `switch`. A loop counts as completing even when it never does, so the
// answer errs towards asking for an explicit `break;`.
function completesNormally(stmts) {
  return !stmts.some(leaves);
}

function leaves(s) {
  if (ts.isReturnStatement(s) || ts.isContinueStatement(s) || ts.isBreakStatement(s)) return true;
  if (ts.isBlock(s)) return s.statements.some(leaves);
  if (ts.isIfStatement(s)) {
    return s.elseStatement !== undefined && leaves(s.thenStatement) && leaves(s.elseStatement);
  }
  if (ts.isSwitchStatement(s)) {
    // Every value runs some clause, no `break` stops at the switch's own end,
    // and the last clause does not run off it either.
    const cl = s.caseBlock.clauses;
    return (
      cl.some(ts.isDefaultClause) &&
      !cl.some((c) => c.statements.some(breaksOutOfSwitch)) &&
      cl[cl.length - 1].statements.some(leaves)
    );
  }
  return false;
}

// Does a `return` statement appear anywhere in `node`? (The subset has no
// nested functions, so every return found belongs to this body.)
function containsReturn(node) {
  if (ts.isReturnStatement(node)) return true;
  return ts.forEachChild(node, (c) => (containsReturn(c) ? true : undefined)) === true;
}

function stripParens(e) {
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

// A function's local scope (M18): a frame-slot counter and a stack of blocks.
// The root block holds the params and the body's top-level declarations.
// `ret` is what a `return` in this body must look like: "tick" (the entry:
// `return;` ends the tick), "void" (`return;`), or the type of the value,
// "i32" or "boolean" (`return expr;`). `fn` is the name of the function.
function newFunctionScope(ret, fn) {
  return { count: 0, blocks: [newBlock()], ixSlot: undefined, tableSlot: undefined, ret, fn };
}

// One lexical block: the names declared so far, the names it will declare
// later (pending: in the TDZ), and names declared in an earlier `case` of the
// same switch (dead: never initialized in this case).
function newBlock() {
  return { names: new Map(), pending: new Set(), dead: new Set() };
}

// Fold an already-lowered IR expression to its i32 value when it is built only
// from literals (a const or enum member has already become a `num`), else
// undefined. Used to bounds-check a constant subscript at compile time. Works
// on the IR — not the TS node — so a local that shadows a const is never
// mistaken for it. Arithmetic wraps exactly like the VM; a division by a
// constant zero is left to run (and trap) rather than folded.
function foldIr(node) {
  if (node.kind === "num") return node.v | 0;
  if (node.kind === "neg") {
    const v = foldIr(node.expr);
    return v === undefined ? undefined : foldI32Unary("NEG", v);
  }
  if (node.kind === "isqrt") {
    const v = foldIr(node.expr);
    return v === undefined ? undefined : foldI32Unary("ISQRT", v);
  }
  if (node.kind === "muldiv") {
    const [a, b, d] = [node.a, node.b, node.d].map(foldIr);
    if (a === undefined || b === undefined || d === undefined) return undefined;
    const v = foldMulDiv(a, b, d, node.mode);
    return v === DIV_BY_ZERO ? undefined : v;
  }
  if (node.kind !== "binop") return undefined;
  const a = foldIr(node.left);
  if (a === undefined) return undefined;
  const b = foldIr(node.right);
  if (b === undefined) return undefined;
  // Shared i32 arithmetic (exact VM semantics). A div/mod by a constant zero is
  // left to run and trap (DIV_BY_ZERO), and any op this evaluator doesn't fold
  // returns undefined — both map to "not a constant" here.
  const v = foldI32Bin(node.op, a, b);
  return typeof v === "number" ? v : undefined;
}

// |x| = max(x, -x). Like the next one it reads x twice: see isLeafOperand().
function absolute(x) {
  if (!isLeafOperand(x)) return { kind: "abs", expr: x };
  return { kind: "binop", op: "MAX", left: x, right: { kind: "neg", expr: x } };
}

// The sign of x, -1 / 0 / 1: (x > 0) - (x < 0).
function signOf(x) {
  if (x.kind === "num") return { kind: "num", v: Math.sign(x.v) };
  if (!isLeafOperand(x)) return { kind: "sign", expr: x };
  const zero = { kind: "num", v: 0 };
  return {
    kind: "binop",
    op: "SUB",
    left: { kind: "binop", op: "GT", left: x, right: zero },
    right: { kind: "binop", op: "LT", left: x, right: zero },
  };
}

// a / d rounded once. Two roundings have a cheaper form than MULDIV: DIV truncates, and
// a shift rounds down when d is a power of two.
function roundedQuotient(a, d, mode) {
  if (mode === ROUNDING.trunc) return { kind: "binop", op: "DIV", left: a, right: d };
  if (mode === ROUNDING.floor && d.kind === "num" && d.v > 0 && (d.v & (d.v - 1)) === 0) {
    return { kind: "binop", op: "SHR", left: a, right: { kind: "num", v: 31 - Math.clz32(d.v) } };
  }
  return { kind: "muldiv", a, b: { kind: "num", v: 1 }, d, mode };
}

const negativeExponent = (n) =>
  `the exponent is ${n} here, and a power with a negative exponent is not an integer`;

// x ** n for a constant n >= 0: repeated multiplication, wrapping like `*`.
function power(x, n) {
  if (x.kind === "num") return { kind: "num", v: powI32(x.v, n) };
  if (n === 0 && !mayTrapOrEffect(x)) return { kind: "num", v: 1 };
  return n === 1 ? x : { kind: "pow", expr: x, n };
}

// The element of a const array at `index` (a slot read known to be in range), as
// Σ (index == k) * values[k]: exactly one term is nonzero, so the sum is
// values[index], with no jump and no array in memory. `first` is the index of
// values[0], for a part of a table.
function selectValue(values, index, first = 0) {
  const term = (v, k) => ({
    kind: "binop",
    op: "MUL",
    left: { kind: "binop", op: "EQ", left: index, right: { kind: "num", v: first + k } },
    right: { kind: "num", v: v | 0 },
  });
  const [head, ...rest] = values.map(term);
  return { kind: "pipe", expr: head, steps: rest.map((arg) => ({ op: "ADD", arg })) };
}

// Most elements of a const array that one read sums over.
const TABLE_RUN = 8;

// The element of a const array at `index` (a slot read known to be in range), at
// a cost that hardly depends on the length. With the sum over the whole table, a
// loop that reads every element would take steps in proportion to the square of
// the length, and a table of 200 would already pass STEP_LIMIT. A binary search
// therefore picks a short run of the table first (`lazy`: with a real jump, so
// that the runs not picked cost no steps). It does not check the bounds: the
// condition of a for-of loop, or the `bounds` node of a `K[i]`, has done so.
function selectInRun(values, index, first = 0) {
  if (values.length <= TABLE_RUN) return selectValue(values, index, first);
  const half = TABLE_RUN * Math.ceil(values.length / TABLE_RUN / 2);
  return {
    kind: "ternary",
    lazy: true,
    cond: { kind: "binop", op: "LT", left: index, right: { kind: "num", v: first + half } },
    whenTrue: selectInRun(values.slice(0, half), index, first),
    whenFalse: selectInRun(values.slice(half), index, first + half),
  };
}

// Row-major strides for dimensions [d0, d1, ..., dk]: the multiplier for each
// index so that flat = i0*s0 + i1*s1 + ... + ik. For [R, C] -> [C, 1].
function rowMajorStrides(dims) {
  const strides = new Array(dims.length);
  let acc = 1;
  for (let i = dims.length - 1; i >= 0; i--) {
    strides[i] = acc;
    acc *= dims[i];
  }
  return strides;
}

// TypeScript binary operator token -> IR binop op name.
const BINOP = {
  [ts.SyntaxKind.PlusToken]: "ADD",
  [ts.SyntaxKind.MinusToken]: "SUB",
  [ts.SyntaxKind.AsteriskToken]: "MUL",
  [ts.SyntaxKind.SlashToken]: "DIV",
  [ts.SyntaxKind.PercentToken]: "MOD",
  [ts.SyntaxKind.EqualsEqualsToken]: "EQ",
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: "EQ",
  [ts.SyntaxKind.ExclamationEqualsToken]: "NE",
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: "NE",
  [ts.SyntaxKind.LessThanToken]: "LT",
  [ts.SyntaxKind.LessThanEqualsToken]: "LE",
  [ts.SyntaxKind.GreaterThanToken]: "GT",
  [ts.SyntaxKind.GreaterThanEqualsToken]: "GE",
  // Bitwise (distinct from the logical &&/|| which lower to a `logic` node).
  [ts.SyntaxKind.AmpersandToken]: "BAND",
  [ts.SyntaxKind.BarToken]: "BOR",
  [ts.SyntaxKind.CaretToken]: "BXOR",
  [ts.SyntaxKind.LessThanLessThanToken]: "SHL",
  [ts.SyntaxKind.GreaterThanGreaterThanToken]: "SHR",
  [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken]: "USHR",
};

// Compound assignment token -> the binop applied in `x = x op e`.
const COMPOUND_ASSIGN = {
  [ts.SyntaxKind.PlusEqualsToken]: "ADD",
  [ts.SyntaxKind.MinusEqualsToken]: "SUB",
  [ts.SyntaxKind.AsteriskEqualsToken]: "MUL",
  [ts.SyntaxKind.SlashEqualsToken]: "DIV",
  [ts.SyntaxKind.PercentEqualsToken]: "MOD",
  [ts.SyntaxKind.AmpersandEqualsToken]: "BAND",
  [ts.SyntaxKind.BarEqualsToken]: "BOR",
  [ts.SyntaxKind.CaretEqualsToken]: "BXOR",
  [ts.SyntaxKind.LessThanLessThanEqualsToken]: "SHL",
  [ts.SyntaxKind.GreaterThanGreaterThanEqualsToken]: "SHR",
  [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken]: "USHR",
  // No opcodes: see applyCompound().
  [ts.SyntaxKind.AsteriskAsteriskEqualsToken]: "POW",
  [ts.SyntaxKind.AmpersandAmpersandEqualsToken]: "AND",
  [ts.SyntaxKind.BarBarEqualsToken]: "OR",
};

// The new value of the target of `target op= right`.
function applyCompound(op, target, right) {
  if (op === "POW") return power(target, right.v);
  // TS does not assign at all where the target decides, but writing back what it holds
  // cannot be told from that.
  if (op === "AND" || op === "OR") return logic(op, target, right);
  return { kind: "binop", op, left: target, right };
}

// `left && right` or `left || right`. A constant on the left decides now, so that
// `DEBUG && log()` costs nothing where DEBUG is false.
function logic(op, left, right) {
  if (left.kind === "num") return (left.v !== 0) === (op === "AND") ? right : left;
  return { kind: "logic", op, left, right };
}

// 1 for `true`, 0 for `false`, undefined for any other node.
function booleanLiteral(node) {
  if (node.kind === ts.SyntaxKind.TrueKeyword) return 1;
  return node.kind === ts.SyntaxKind.FalseKeyword ? 0 : undefined;
}

// The operator of an assignment, or of `x++`.
function operatorText(node, sf) {
  return ts.isBinaryExpression(node)
    ? node.operatorToken.getText(sf)
    : ts.tokenToString(node.operator);
}

// What to write for TypeScript's functions that convert between numbers and booleans.
const CONVERSIONS = {
  __proto__: null,
  Number: "; write `+x` for `Number(x)`",
  Boolean: "; write `!!x` for `Boolean(x)`",
};

const CONFUSED =
  "this value can be a boolean or a number, and `===` tells false from 0 and true from 1 in TypeScript but not here";

const LOOSE_EQUALITY = {
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: "==",
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: "!=",
};

const UNSIGNED_SHIFTS = new Set([
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
]);

// Fold a binary op over two i32 constants, mirroring the VM's runtime
// semantics exactly (wrapping 32-bit, truncating division, masked shifts).
// `opKind` is a TS SyntaxKind; `mkErr(msg)` builds a CompileError for throws.
function foldBinary(opKind, a, b, mkErr) {
  a |= 0;
  b |= 0;
  switch (opKind) {
    case ts.SyntaxKind.PlusToken:
      return (a + b) | 0;
    case ts.SyntaxKind.MinusToken:
      return (a - b) | 0;
    case ts.SyntaxKind.AsteriskToken:
      return Math.imul(a, b);
    case ts.SyntaxKind.SlashToken:
      if (b === 0) throw mkErr("division by zero in a constant expression");
      return (a / b) | 0;
    case ts.SyntaxKind.PercentToken:
      if (b === 0) throw mkErr("modulo by zero in a constant expression");
      return a % b | 0;
    case ts.SyntaxKind.AsteriskAsteriskToken: {
      // Negative exponents are not integer-valued; reject them. Every product wraps,
      // as repeated `*` does on the VM.
      if (b < 0) throw mkErr(negativeExponent(b));
      return powI32(a, b);
    }
    case ts.SyntaxKind.AmpersandToken:
      return (a & b) | 0;
    case ts.SyntaxKind.BarToken:
      return a | b | 0;
    case ts.SyntaxKind.CaretToken:
      return (a ^ b) | 0;
    case ts.SyntaxKind.LessThanLessThanToken:
      return (a << (b & 31)) | 0;
    case ts.SyntaxKind.GreaterThanGreaterThanToken:
      return (a >> (b & 31)) | 0;
    case ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken:
      return (a >>> (b & 31)) | 0;
    case ts.SyntaxKind.EqualsEqualsToken:
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
      return a === b ? 1 : 0;
    case ts.SyntaxKind.ExclamationEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsEqualsToken:
      return a !== b ? 1 : 0;
    case ts.SyntaxKind.LessThanToken:
      return a < b ? 1 : 0;
    case ts.SyntaxKind.LessThanEqualsToken:
      return a <= b ? 1 : 0;
    case ts.SyntaxKind.GreaterThanToken:
      return a > b ? 1 : 0;
    case ts.SyntaxKind.GreaterThanEqualsToken:
      return a >= b ? 1 : 0;
    case ts.SyntaxKind.AmpersandAmpersandToken:
      return a && b;
    case ts.SyntaxKind.BarBarToken:
      return a || b;
    default:
      throw mkErr("unsupported operator in a constant expression");
  }
}
