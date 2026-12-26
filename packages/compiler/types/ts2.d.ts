// Ambient type definitions for the ts2vault `.ts2` language subset.
//
// `.ts2` files are written in a strict TypeScript subset (see LANGUAGE.md) and
// compiled to the bytecode VM — they are NOT run by the TypeScript compiler.
// These declarations exist only so an editor gives you completion and catches
// out-of-subset mistakes early (unknown builtin, wrong arity, non-i32 types).
//
// To get editor support, point your tsconfig/jsconfig at this file. The
// shipped snippet (packages/compiler/types/tsconfig.ts2.json) does this; or add
// a triple-slash reference at the top of a .ts2 file:
//
//     /// <reference types="@ts2vault/compiler/ts2" />
//
// NOTE: these types intentionally model only what the subset allows. They will
// NOT stop every out-of-subset construct (the compiler's CompileError is the
// real gate) — they are a convenience, not the specification. LANGUAGE.md and
// the compiler are the source of truth.

/**
 * A 32-bit signed integer — the only value type in ts2vault. Declared as a
 * branded `number` so editors treat `i32` arithmetic as numeric while flagging
 * obviously-wrong assignments. There are no floats, strings, booleans or
 * objects in the subset; comparisons and `!`/`&&`/`||` yield `0`/`1` (also i32).
 */
declare type i32 = number;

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
