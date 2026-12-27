// Ambient types for the ts2vault `.ts2` language subset.
//
// `.ts2` files are compiled by @ts2vault/compiler, never by TypeScript. These
// declarations exist only for the editor: completion, signatures, and an early
// hint for an unknown name or a wrong argument count.
//
// They change the global scope (`min` and `clear` become known names, and a
// number can be indexed), so they must not be loaded into the project of the app
// itself. The shipped tsconfig.ts2.json loads them; extend it from a
// tsconfig.json that sits next to the .ts2 files and lists them. The steps are in
// docs/language.md, "エディタ補完のセットアップ" / "Editor-completion setup".
//
// They are a convenience, not the specification: the compiler's CompileError is
// the real gate, and docs/language.md says what the language is. TypeScript also
// has no way to accept a few things that `.ts2` does: a boolean used as a number
// (`x = a > b`, `x = !a`), a character literal (`'A'`), and a size in the type of
// a `const` table (`const K: i32[3] = [...]`). It also marks `on === true` after
// `on = false;` where a function called in between changed `on`; `if (on)` it does not.

/**
 * A 32-bit signed integer. This and `boolean`, which the VM holds as `0` or `1`,
 * are the only types of a value in ts2vault: there are no floats, strings or
 * objects in the subset.
 */
declare type i32 = number;

/**
 * State arrays. `let board: i32[9];` reads to TypeScript as "the type of
 * property 9 of i32", so numbers get an index signature here. That makes the
 * declaration, `board[i]`, `grid[r][c]`, `board.length` and
 * `for (const x of board)` valid.
 */
interface Number {
  [index: number]: i32;
  /** The declared size of a state array, a constant. */
  readonly length: i32;
  [Symbol.iterator](): Iterator<i32>;
}

/** The same for `let open: boolean[9];`. */
interface Boolean {
  [index: number]: boolean;
  /** The declared size of a state array, a constant. */
  readonly length: i32;
  [Symbol.iterator](): Iterator<boolean>;
}

/**
 * Smaller of two i32 values. Lowers to a single VM `MIN` op (no call frame).
 */
declare function min(a: i32, b: i32): i32;

/**
 * Larger of two i32 values. Lowers to a single VM `MAX` op (no call frame).
 */
declare function max(a: i32, b: i32): i32;

/**
 * Absolute value of an i32. A pure built-in (M14) that lowers to `max(x, -x)` —
 * no VM op or call frame. Its argument is evaluated exactly once, so a
 * function-call argument is allowed.
 */
declare function abs(x: i32): i32;

/**
 * Sign of an i32: `-1`, `0`, or `1`. A pure built-in (M14) that lowers to
 * `(x > 0) - (x < 0)` — no VM op or call frame. Its argument is evaluated
 * exactly once, so a function-call argument is allowed.
 */
declare function sign(x: i32): i32;

/**
 * Clamp `x` into the inclusive range [`lo`, `hi`]. A pure built-in (M14) that
 * lowers to `min(max(x, lo), hi)` — no VM op or call frame. Each argument is
 * evaluated exactly once, so a function-call argument is allowed.
 */
declare function clamp(x: i32, lo: i32, hi: i32): i32;

/**
 * Smallest of three i32 values. A pure built-in (M15) that lowers to
 * `min(min(a, b), c)` — no VM op or call frame. Each argument is evaluated
 * exactly once, so a function-call argument is allowed.
 */
declare function min3(a: i32, b: i32, c: i32): i32;

/**
 * Largest of three i32 values. A pure built-in (M15) that lowers to
 * `max(max(a, b), c)` — no VM op or call frame. Each argument is evaluated
 * exactly once, so a function-call argument is allowed.
 */
declare function max3(a: i32, b: i32, c: i32): i32;

/**
 * Fixed-point multiply: `(a * b) >> s` with a 64-bit product, where `s` is the
 * number of fraction bits. Rounds down.
 */
declare function mulfp(a: i32, b: i32, s: i32): i32;

/**
 * Fixed-point divide: `(a << s) / b` with a 64-bit dividend, where `s` is the
 * number of fraction bits. Traps with `div-by-zero` when `b` is 0, like `/`.
 */
declare function divfp(a: i32, b: i32, s: i32): i32;

/**
 * Average of two i32 values, rounded down. Unlike `(a + b) >> 1` it cannot
 * overflow.
 */
declare function avg(a: i32, b: i32): i32;

/**
 * Integer to fixed point: `x << shift`. `shift` must be a constant from 0 to 31.
 */
declare function tofp(x: i32, shift: i32): i32;

/**
 * Fixed point to integer, rounded to nearest. `shift` must be a constant from 0
 * to 31.
 */
declare function fromfp(x: i32, shift: i32): i32;

/**
 * Linear interpolation from `a` to `b`. `t` is a fixed-point fraction with
 * `shift` fraction bits: 0 gives `a`, `1 << shift` gives `b`.
 */
declare function lerp(a: i32, b: i32, t: i32, shift: i32): i32;

/**
 * Integer square root: `floor(sqrt(x))`, and 0 for a negative `x`. Never traps.
 */
declare function isqrt(x: i32): i32;

/**
 * Hash of a string literal, computed at build time. The text itself does not
 * reach the bytecode. This is obfuscation, not cryptography: a short or common
 * secret can still be found by trying candidates.
 */
declare function hash(text: string): i32;

/**
 * Hash of the first `count` elements of an array, computed at run time. `count`
 * must be a constant. Equals `hash("...")` when each element holds one
 * `charCodeAt()` of the same text.
 */
declare function hash(buffer: i32 | i32[] | boolean, count: i32): i32;

/**
 * Draw intrinsic: clear the canvas to `color` (0xRRGGBBAA). Statement only —
 * it emits a draw command and returns nothing; it may not be used in an
 * expression. The VM is agnostic to color meaning; the runtime canvas driver
 * interprets the emitted command.
 */
declare function clear(color: i32): void;

/**
 * Draw intrinsic: fill a rectangle at (`x`,`y`) sized `w`×`h` with `color`
 * (0xRRGGBBAA), in logical pixels. Statement only.
 */
declare function rect(x: i32, y: i32, w: i32, h: i32, color: i32): void;

/**
 * Draw intrinsic: render the integer `value` at (`x`,`y`) in `color`
 * (0xRRGGBBAA) using the built-in 3×5 bitmap font. Statement only.
 */
declare function number(x: i32, y: i32, value: i32, color: i32): void;
