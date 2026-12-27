# `.ts2` Language Reference

日本語: **[language.md](language.md)**

`.ts2` is a **strict subset of real TypeScript**. It is not run through `tsc`; instead
`@ts2vault/compiler` parses the AST with the TypeScript Compiler API, compiles it to a custom
bytecode, and runs it on the wasm VM. A value is an `i32` (32-bit signed integer) or a `boolean`.
Anything outside the subset is rejected with a **`CompileError`** (with line, column, and caret).

This document is the **source of truth for the allowed syntax** (the implementation lives in
[`packages/compiler/src/frontend-ts.js`](../packages/compiler/src/frontend-ts.js); the ambient
types for completion are in
[`packages/compiler/types/ts2.d.ts`](../packages/compiler/types/ts2.d.ts)).

## Editor-completion setup

This gives you completion and descriptions for the built-ins, and marks typing mistakes, when you
open a `.ts2` file in VS Code. In an app that has `@ts2vault/compiler` installed, create these two
files.

**1. Put a `tsconfig.json` in the folder of the `.ts2` files and list each of them.** Add every new
`.ts2` file here. (TypeScript does not know the `.ts2` extension, so `"include"` cannot find them.)

```json
// src/logic/tsconfig.json
{
  "extends": "@ts2vault/compiler/tsconfig.ts2.json",
  "files": ["score.ts2"]
}
```

**2. Tell VS Code to open `.ts2` as TypeScript.**

```json
// .vscode/settings.json
{
  "files.associations": { "*.ts2": "typescript" }
}
```

**Do not change the `tsconfig.json` of the app itself.** The shipped config turns
`strictNullChecks` off and adds global names such as `min` and `clear`. Applied to the whole app, it
would weaken the app's type checking. In a folder of its own, as above, it affects only `.ts2`.

Completion is a convenience. What decides whether something is valid `.ts2` is the compiler's
`CompileError`. This is what the editor can and cannot tell you:

- **Marked**: undefined names, a wrong number of arguments, assigning a value of another type.
- **Not marked**: decimal numbers, and much of the syntax outside the subset. The build finds those.
- **Marked although it is valid `.ts2`**: a boolean used as a number
  (`x = a > b`, `x = !a`), a character literal (`x = 'A'`), and a constant table with a length
  (`const K: i32[3] = [1, 2, 3]`). TypeScript leaves no way around this. Write `x = a > b ? 1 : 0`,
  `x = a ? 0 : 1`, `x = 65` and `const K: i32[] = [1, 2, 3]` and the marks are gone. If `x` can be
  a [`boolean`](#booleans), `x = a > b` is fine as it is. After `alive = false;`, `alive === true` is
  marked too, even if a function called in between changed `alive`. Write `if (alive)`. TypeScript takes
  the inside of that `if`, and what follows `if (!alive) return;`, for code that never runs, though, and
  does not mark a boolean used as a number there. The same goes for `VERBOSE && DEBUG` where the constants
  say that one is false if the other is true. Where you need a number, write `+(alive)`.
- **Does not work**: the native TypeScript 7 (the VS Code setting `js/ts.experimental.useTsgo`)
  cannot load `.ts2` files. Use the TypeScript that comes with VS Code, which is the default. `tsc`
  does not accept `.ts2` either.

## Types

- **`i32`**: a 32-bit signed integer.
- **`boolean`**: `true` and `false` ([below](#booleans)). Comparisons
  (`== === != !== < <= > >=`) and `!` give this type too.
- These are the only two types of a value. Floats, strings, objects, unions, and `any` are not allowed.
- Values that are bit patterns (such as a color `0xRRGGBBAA`) are passed as the 32-bit
  representation of an i32 (unsigned u32 literals are accepted too).
- **Type assertions**: `e as i32`, `e satisfies i32`, `<i32>e`, and non-null `e!` are **erased**
  (they do not change the value). They exist only to accept idiomatic TS (e.g. `(x & 0xFF) as i32`)
  without error. `as boolean` can only be written on an expression that is a boolean. `as i32` on
  [a value that can be a boolean or a number](#booleans) is an error too: write `+(a > b && n)`. An
  assertion to any other type (`as any`, `as const`, `as number`) is an error.
- **Char literals**: `'A'` is a string literal of **exactly one character** and denotes that
  character's code point (`'A'` → 65) as an i32. Escapes such as `'\n'`, `'\t'`, `'\0'` are
  allowed. Two or more characters, or an empty string, is an error, and so are `+'A'`, `-'A'` and `~'A'`,
  where TypeScript does not use the code point (`+'A'` is NaN). Handy for IDs and glyphs.

### Booleans

```ts
const DEBUG: boolean = false;
let alive: boolean;              // state
let seen: boolean[9];            // an array (of any number of dimensions)

function near(d: i32, wide: boolean): boolean {
  return abs(d) < (wide ? 8 : 4);
}
```

- State, arrays, `const`, const arrays, locals, parameters and return values can be booleans. A `const`
  or a local without a type has the type of its initializer, as in TS (`hit` is a `boolean` in
  `let hit = hp < 3;`).
- **A number cannot be put where a boolean belongs**, as in TS. `alive = hp;` is a build error that says
  what to write instead (`hp != 0`). So are `alive++` and `alive &= x > 0`; for the latter write
  `alive &&= x > 0`. `&&=` and `||=` do not evaluate the right side if the left one decides. To call a
  function there every time, put its result in a `const` first
  (`const hit = step(2) > 0; moved ||= hit;`).
- In the VM a boolean is an i32: `false` is 0 and `true` is 1. So **a boolean can be written where a number
  belongs** (`score += hit`, `x = a > b`, `alive === 1`). That is a type error in TypeScript, so the
  editor marks it.
- **Some values can be a boolean or a number**: `a > b && n` is `false` or a number. TypeScript's `===`
  tells `false` from 0 and `true` from 1, which are the same in the VM. So two things are build errors. In
  a condition, in arithmetic and with `==` you can use such a value as it is.
  - **Putting it where a number belongs** (`x = a > b && n`, an `i32` parameter or return value, an index).
    Make it a number with `+(a > b && n)`, or write `a > b ? n : 0`.
  - **Comparing it by `===`, `!==` or `switch`**, but only where that could compare `false` with 0 or `true`
    with 1: `(a > b && n) === 5` is fine. Use `==`, or make it a number with `+(...)`. To `==`, `false`
    equals 0 and `true` equals 1. A `let` variable counts as one that can become `true` and `false` later.
- After a **constant that is true**, `&&` always gives its right side. With `const FAST = true;`,
  `x = FAST && n` is a number and fine as it is. Change `FAST` to `false` and it is a boolean, which is a
  build error. For a flag that you switch, write `+(FAST && n)` from the start.
- The host can write one with `m.set("alive", true)`. `m.get("alive")` returns 1 or 0. If the host writes
  another number, the slot holds that number, and so does a variable you assign it to: `if (alive)` then
  holds, and `alive === true` does not.

## Top level

At module top level you may write only **constant declarations**, **state declarations**,
**enums**, **function definitions**, and **exactly one `tick()`**. They all share **one namespace**:
declaring the same name twice is an error even when the two are of different kinds
(`const speed` and `let speed`), as in TS.

### Constants

```ts
const W: i32 = 320;
const MASK: i32 = 0xFF;
const FP: i32 = 1 << 8;             // 1.0 in fixed point (8 fraction bits)
const PACKED: i32 = (1 << 4) | 2;   // earlier consts and min/max are usable too
```

- `const NAME: i32 = <const-expr>;`. The initializer must be a **constant expression foldable at
  compile time** (integer literals, earlier-declared consts, `+ - * / % & | ^ << >> >>>`, `**`,
  comparisons, logical ops, `?:`, `min`/`max`, `abs`/`sign`/`clamp`, `min3`/`max3`, `avg`, `mulfp`/`divfp`,
  `tofp`/`fromfp`/`lerp`, `isqrt`, [`Math.*`](#math), the `.length` of an array). Runtime values (state,
  locals, array elements, function calls) are not allowed.
- **Consumes no runtime slot**: the value is inlined at each reference. Naming a magic number
  costs nothing.
- No reassignment. A constant expression containing `/0` or `%0` is a compile error.
- Constants and enums are evaluated **in source order**, so an initializer may use the ones declared
  above it, enum members included. A `const` may also name an enum declared further down. That enum is
  then evaluated where the `const` stands, so every constant it uses, directly or through another
  enum, must be declared above that `const`.
- In constant expressions you may also use `~` (bitwise not) and char literals / enum members.
- A switch such as `const HARD: boolean = false;` can choose another constant:
  `const LIVES: i32 = HARD ? 1 : 3;`. The side that is not chosen must be a constant expression too.

### Enums

```ts
enum Tile { Empty, Wall = 10, Goal }   // 0, 10, 11 (auto-increments by +1 after an explicit value)
enum State { Idle, Active, Done }      // 0, 1, 2
```

- `enum Name { A, B = <const-expr>, C }`. Each member is a **compile-time i32 constant** and, like
  `const`, consumes no runtime slot. It auto-increments as in TS (unspecified = previous + 1,
  first = 0).
- Reference it as `Name.Member`. It folds like a const or literal as a value. The only other uses of
  `.` are the `.length` of an array and [`Math.*`](#math).
- An explicit initializer is a constant expression (earlier members, consts and enums declared
  above, literals, operators). String members and runtime computation are not allowed. You cannot assign to or
  mutate the enum name itself.
- As in TS, all members of the enum are in scope in its initializers and hide a `const` of the same
  name. Using the member itself or one declared below it is a build error.

### Const arrays (lookup tables)

```ts
const KEY: i32[] = [2, 0, 3, 1, 1, 2, 0, 3];   // written exactly as in TS
const WEIGHT: i32[] = [FP, FP * 2, MASK & 7];  // each element may be a const-expr
```

- `const NAME: i32[] = [<const-expr>, ...];`. **Immutable compile-time data.** The length is
  inferred from the elements (if you write it explicitly, as in `i32[8]`, it must match). At
  least one element is required.
- Read it as `KEY[i]`, **written as ordinary TS**. This is the point of a `const` array: a lookup
  table that used to be a `keyAt(i)` `switch` function now reads like the TypeScript you'd write.
  `KEY.length` is the number of elements, a constant too.
- **Consumes no runtime slot.** Reads are expanded at compile time:
  - A **constant index** (`KEY[3]`) folds directly to that element's value. Out of range is a
    build error.
  - A **dynamic index** (`KEY[i]`) lowers to a bounds check, a binary search for the run of at most 8
    elements that holds `i`, and the sum `Σ (i==k)*KEY[k]` over that run. Out of range traps
    `bad-global` at runtime (recoverable).
- So **no plaintext array sits in memory at rest** — the values fold into the bytecode and are
  subject to obfuscation.
- **A read with a runtime index costs a few hundred instructions, however long the table is**: in a
  loop, 200 to 300 on average, and outside loops about 700, where the code is
  [obfuscated more densely](design/deobf-cost-metric.en.md#2-what-decides-the-amount-and-what-it-costs).
  A table of only a few elements costs less, and so does a read outside loops from one of more than a
  few hundred.
- `for (const v of KEY) { ... }` visits the elements in order. A loop over the index that reads `KEY[i]`
  costs about the same. With one assignment in the body, that is about 500 instructions per element on
  average and about 800 in the slowest builds, so about 1,000 elements fit in one tick, and fewer with
  a longer body.
- It cannot be mutated (`KEY[i] = …` is a build error). If you need mutable data, use a
  fixed-length state slot (`let a: i32[N]`, below). Nested arrays (`[[1,2],[3,4]]`) aren't allowed.

### State slots

```ts
let guess: i32;         // scalar state (the only window the host reads/writes)
let board: i32[9];      // fixed-length 1-D array (N is a positive integer literal)
let grid: i32[8][8];    // multi-dimensional array, laid out contiguously row-major
```

- Declaration order is global-index order. Arrays occupy contiguous slots (at most 4,096 elements in
  one array, and 65,535 slots in the module).
- **No initializer** (the host supplies initial values at runtime).
- 1-D is `board[i]`; multi-dimensional is `grid[r][c]`, with dynamic indices. The index's
  **dimension count must match the declaration** (a partial index like `grid[r]` is not allowed).
  Multi-dimensional indices are converted to the row-major flat offset `base + r*C + c`.
- **`board.length` is the declared number of elements**, a compile-time constant. Of a multi-dimensional
  array, `grid.length` is the number of rows and `grid[0].length` the number of elements in a row. It
  also works where a constant is required, as in `hash(buf, buf.length)`. (`for (const v of grid)` visits
  every element, and a two-dimensional array has `grid.length * grid[0].length` of them.)
- **Bounds checks**: each index is checked **per dimension** against `0 <= index < that dimension's
  length`. A **constant index** (literal, const, enum) is checked at compile time; out of range is
  a build error. A **runtime index** that is out of range or negative traps with `bad-global`. An
  index never silently reaches a neighboring state slot or the next row (`board[5]` does not
  read/write the following state, and `grid[0][C]` does not spill into the next row).
- The names the host sees are flat (`grid[0]`..`grid[63]`). `grid[r][c]` is `grid[r*C+c]`.

### Functions

```ts
function dmg(atk: i32, def: i32): i32 {
  let raw: i32 = atk - def;   // local variable (frame slot)
  return max(raw, 1);
}

function reset(): void {      // void side-effect function
  guess = 0;
}
```

- Parameters are `i32` or `boolean`, **with the type written out**, at most 255 of them. The return
  type is **required and explicit** too (`: i32`, `: boolean` or `: void`).
- **The form of `return` must match the return type**: an `i32` or `boolean` function uses
  `return expr;` (a bare `return;` is a build error, and so is a function with no `return expr;` at
  all); a `void` function uses `return;` (returning a value is a build error). If a function that
  returns a value reaches the end on some path, it returns 0 (`false`). In JavaScript that is
  `undefined`, so `=== 0` and `=== false` would differ, and the editor marks it.
- A **`void` function** returns no value and can be called **only as a statement** (not inside an
  expression): `reset();` is fine, `x = reset();` is an error. The VM drops the CALL result with
  `DROP`.
- Compiles to **real VM call frames** (CALL/RET). Recursion is allowed (too-deep recursion traps
  with `call-overflow`).
- Forward references are allowed (you may call a function defined later).
- A single function may have **at most 255 locals** (excluding parameters; declarations in nested
  blocks each count one by one; exceeding it is a build error, so split the function).
- Built-in names (`min`/`max`/`clear`/`rect`/`number`, etc.) cannot be redefined.

### Entry `tick()`

```ts
export function tick(): void {
  // one step of state update (+ optional output)
}
```

- No parameters, returns `void` (the `: void` may be left out here). Exactly one. `export` is
  optional.
- May have locals. May call the output built-ins (below).

### Per-tick caps

The VM enforces the following caps per `tick()`. Exceeding one traps that tick and no state is
written back (the host recovers via `recover()`). See [bytecode.md](bytecode.md) for details.

| Cap | Value | On exceed |
| --- | --- | --- |
| Instructions executed (`STEP_LIMIT`) | 1,000,000 instructions | `step-limit` |
| Output buffer (`DRAW_CAP`) | 65,536 words | `draw-overflow` |
| Call depth (`CALL_CAP`) | 256 frames | `call-overflow` |
| Operand stack (`STACK_CAP`) | 1,024 elements (including args and locals) | `stack-overflow` |

- The default control-flow flattening routes each statement through a dispatcher, so it uses more
  instructions than straight-line code (`flatten: false`): 4 to 6 times as many in the four programs of
  `node packages/compiler/bench/steps.mjs --seeds 300`. Give heavy loops headroom under `STEP_LIMIT`.
- The compiler post-optimizes the emitted bytecode: it folds constant subexpressions and strips
  redundant `0`/`1` normalization and identity ops like `x + 0` / `x * 1` from desugaring, cutting
  the instructions executed per tick. Semantics are unchanged, and constant `/0` / `%0` are not
  folded, so they still trap at runtime as before. Obfuscation is unaffected.

**The instruction count differs between builds of the same source**, because the obfuscation passes are
randomized. A loop that passes today can trap after the next build. For example, this is a loop with one
`if`/`else` in its body, with the default options, in 600 builds each:

| Iterations per tick | Builds that trapped with `step-limit` |
| --- | --- |
| 1,000 | none (the highest count was about 720,000) |
| 1,500 | 2 |
| 2,000 | 32 |
| 3,000 | 285 |

With 1,000 iterations, the build that needed the most took more than four times the instructions of the
one that needed the least. `getStats()` therefore returns the count of the last tick (`lastSteps`), the
highest so far (`peakSteps`) and the limit (`stepLimit`). In development, the browser console shows a
warning, once per module, when a tick passes a quarter of the limit. Then do less in one tick, or spread
the work over several.

### Build-time limits

These are fixed by the VM and the module format. A program over one of them is a `CompileError`
that points at the construct responsible.

| Limit | Value |
| --- | --- |
| Code of one module | 65,535 bytes |
| State slots of one module (every array element counts) | 65,535 |
| Elements of one state array | 4,096 |
| Parameters of one function / locals of one function | 255 / 255 |
| Operand stack at its deepest point | 992 slots |
| Nesting of expressions and statements | no fixed number; "nested too deeply" is reported where the compiler runs out |

- **Operand stack**: the compiler adds up locals, arguments and intermediate values along the
  deepest chain of calls. It accepts 992 of the VM's 1,024 slots; the other 32 are kept for what
  the obfuscation passes push. A recursive function is counted once, because its depth is not known
  at build time, so deep recursion can still trap with `stack-overflow` or `call-overflow`.
- **Code size**: these are the constructs that grow with the data you write. With the default
  options, a module containing nothing else holds roughly this many (measured over 100 seeds):
  - about 1,500 elements of a const array that is **iterated or read with a runtime index**. Every such
    read or loop emits the whole table again, so read it once into a local, or put the read in a
    function;
  - about 290 `case` clauses;
  - about 1,400 elements of `hash(buf, N)`.

  With `flatten: false` a table or a `hash()` holds about as many elements, and a `switch` about 1,800
  clauses.
- The obfuscation passes are randomized, so the size of the same source changes from build to build.
  Near the limit the largest build was about 10% bigger than the smallest, so a program just under
  the limit can fit in one build and not in the next. Leave some room, or fix the seeds
  (`layoutSeed`, `flattenSeed` and `hashSeed` in `compile()`; `--seed` on the CLI fixes them too, but
  [not for a public build](cli.en.md#rebuilding-a-public-artifact)).

## Statements

| Statement | Example |
| --- | --- |
| Assignment | `x = x - 1;` (the target may be parenthesized: `(x) = 0;`) |
| Compound assignment | `x += 1;` `score *= 2;` (`+= -= *= /= %= **= &= \|= ^= <<= >>= >>>=`; the right side of `**=` is a constant) |
| Logical assignment | `x \|\|= 10;` (assigns only if `x` is 0) `ok &&= f();` (assigns only if `ok` is not 0). As in TS, the right side is not evaluated when nothing is assigned |
| Increment/decrement | `i++;` `++i;` `i--;` `a[k]--;` (**statement only**) |
| Array-element assignment | `board[i] = 5;` `grid[r][c] += 1;` (as in TS, the **index is evaluated first and exactly once**; its bounds check runs first even when the value can trap) |
| Local declaration | `let t: i32 = a + b;` (**initializer required**; block-scoped as in TS, below) |
| Local `const` | `const t: i32 = a + b;` (**initializer required, no reassignment**; uses a runtime slot) |
| `if` / `else` / `else if` | `if (x==0) {..} else if (x==1) {..} else {..}` |
| `switch` / `case` | `switch (s) { case 0: ..; break; default: ..; }` (below) |
| `while` | `while (i < n) { ...; i++; }` |
| `do` / `while` | `do { ...; i++; } while (i < n);` (**runs the body at least once**) |
| `for` | `for (let i: i32 = 0; i < n; i++) { ... }` (init/update may be comma-separated: `for (let i = 0, j = 9; i < j; i++, j--)`; `for (;;)` is allowed) |
| `for` / `of` | `for (const x of board) { ... }` (iterates array elements in flat order; `x` is a value copy) |
| `break` / `continue` | exit a loop / go to next iteration (`break` targets the innermost loop or switch; `continue` the innermost loop) |
| Labeled `break L` / `continue L` | `L: for (..) { for (..) { break L; } }` (exit/continue an outer loop at once) |
| `return` | `return expr;` (`i32` or `boolean` function) / `return;` (`void` function and `tick()`; in `tick()` it **ends that tick normally**, keeping the state updates and output so far) |
| Empty statement | `;` (does nothing) |
| Function-call statement | `reset();` `spawn(x, y);` (return value is dropped) |
| Output call | `clear(c);` `rect(x,y,w,h,c);` `number(x,y,v,c);` (statement only; the optional output channel, below) |
| Block | `{ ... }` (has its own scope) |

An infinite loop traps with `step-limit` via the VM's `STEP_LIMIT` rather than hanging the host.
`continue` runs a `for` loop's update expression before returning to the condition (it does not
skip the update).

### Scope

Locals, local `const`, and parameters follow the **same lexical (block) scope as TS**.

```ts
let x: i32;                        // state
export function tick(): void {
  { let x: i32 = 5; x = x + 2; }   // the x inside the block (distinct from the state x)
  x = x + 1;                       // the state x
  for (let i: i32 = 0; i < 3; i++) { /* ... */ }
  for (let i: i32 = 0; i < 3; i++) { /* same name may be re-declared in a sibling loop */ }
}
```

- A name is visible **from its declaration to the end of that block**. Leaving the block (`{ }`,
  an `if`/loop body, a `for` init, a braced `case` body) makes it invisible.
- You **may re-declare** the same name in a sibling block or a following loop. Declaring a variable
  in an inner block with the same name as an outer local, state, const, or parameter means the
  **inner one shadows** it within that block. Each declaration gets its own frame slot, so same
  names never mix values.
- The inner variable also hides a function, a built-in, an enum or an array of that name. Calling
  or indexing the name there is a build error that says so (`'board' is a local i32 here, not an
  array`).
- **TDZ (temporal dead zone)**: using a name **declared later in the same block** before its
  declaration is a build error (`{ b = a; let a: i32 = 1; }`, `let t: i32 = t + 1;`). As in TS, it
  does not read an outer same-named variable.
- A double declaration in the same block, or a top-level body declaration with the same name as a
  parameter, is a build error (as in TS).
- A declaration placed **directly under a control statement without a block**, like
  `if (c) let t ...;`, is a build error (wrap it in `{ }`).
- A `const` init variable in `for (const k: i32 = ...; ...; ...)` is allowed (mutating it in the
  update, etc. is a build error).

### `switch`

```ts
switch (state) {
  case 0: hp = 100; break;
  case 1: hp = hp - 1; break;
  default: over = 1;
}
```

- `case` labels are **constant expressions** (literal, const, enum member). Desugars to an
  if/else-if chain. If a label is repeated, the first clause with it wins, as in TS.
- **Only empty-case fall-through is supported**: a `case` with an **empty body**, like
  `case 0: case 1: doIt(); break;`, joins the next clause (`disc == 0 || disc == 1` selects one
  body). A **non-empty** `case`, by contrast, must not run off its end: it finishes with `break;`,
  `continue;` or `return`, or with an `if`/`else` or a nested `switch` that leaves on every path
  (implicit fall-through is a bug magnet, so it is not supported).
- `default` is optional and at most one. It may stand anywhere, and it is chosen only when no
  `case` matches, wherever it stands. Unlike a `case`, a `default` that is not the last clause **may
  run on** into the clause below it, as in TS (`default: a = 1; case 1: b = 1; break;` sets both when
  nothing matches).
- A `switch` may sit directly inside a `case`, without braces. Its `break` belongs to the inner
  `switch`.
- **`break`**: a `break` inside a switch (not in a loop) **exits the switch**, as in TS. It may sit
  mid-case or inside an `if`. It does not propagate to a loop. A labeled `break L;` inside a case
  targets an outer loop and correctly exits across the switch.
- **`continue`**: in a switch inside a loop, a case may end with `continue;` (as in TS it crosses
  the switch to the **outer loop's next iteration**). A `continue` in a switch outside any loop is
  a build error.
- **Braced case body**: wrapping a body in `{ }`, like
  `case 0: { let t: i32 = a * 2; b = t; break; }`, gives that case its own scope so it may declare
  names shared with other cases.
- A name declared in an unbraced case belongs (as in TS) to the whole switch scope. Referencing it
  from another case would be an uninitialized variable (runtime ReferenceError) in TS, so it is a
  build error (the message suggests wrapping in `{ }`).

## Expressions

- Arithmetic: `+ - * / %`. `/` drops the fraction, so `-7 / 2` is -3. To round in another way, write the
  division inside `Math.floor()` or a similar function ([below](#math)). `/0` traps with `div-by-zero`.
  Results wrap around at 32 bits, so `*` is TypeScript's `Math.imul`, not its `*`
  ([below](#unsigned-numbers)).
- **Exponentiation `**`**: `x ** 3`, `x **= 2`, `2 ** 10`. **The exponent must be a constant of 0 or
  more**: a literal, a top-level `const` or an enum member, but not a `const` inside a function. (For
  `2 ** n` with `n` from 0 to 30, write `1 << n`.) It wraps around at 32 bits like `*`, and expands to
  multiplications such as `x * x` (no VM instruction added).
- **Bitwise ops**: `& | ^ << >> >>>`. `>>` is arithmetic shift (sign-preserving), `>>>` is logical
  shift (zero fill). The shift amount is masked with `& 31` (same as JS). For bit packing, flags,
  fixed-point `>>8`, and so on. `x >>> 0` is a build error ([below](#unsigned-numbers)).
- Unary: `-x`, `+x` (identity), `!x` (logical not → `boolean`), **`~x` (bitwise not)** (in 32-bit,
  `~x === -x - 1`; desugars to `SUB(NEG(x), 1)` with no VM instruction added).
- Comparisons: `== === != !== < <= > >=` (→ `boolean`).
- Logical: `&&` `||`. **Short-circuits exactly as in TS**: if the left operand
  decides the result, the right is not evaluated. `x != 0 && 100 / x > 2`, `i < N && board[i] == 0`,
  and `ok && f()` behave as in TS (no division by zero, no out-of-range trap, no side effect of
  `f()`).
- **The value of `&&` and `||` is that of TS too**: the value of the operand that decided. `a || b` is `a`
  if `a` is not 0, and `b` if it is, so `limit || 10` gives a default. `a && b` is 0 if `a` is 0, and `b`
  if it is not. The result is a `boolean` if both operands are, and a number if both are numbers. If only
  one is a `boolean`, as in `a > b && n`, it is [a value that can be either](#booleans).
  `a > b && n || 10` is always a number.
- **Ternary `?:`**: `a > b ? a : b`. **Only the chosen branch is evaluated**, so a branch may
  contain a function call or a runtime-valued division (`x > 0 ? left() : right()`).
- `&&` / `||` / `?:` desugar to branch-free integer ops when the skipped side is pure and cannot
  trap, and to a jump kept inside the expression otherwise (when it includes a function call, a
  runtime-valued `/` `%`, or an array read). Both add no VM instruction, and the observed behavior
  matches TS.
- The `Math.*` functions with an integer result, such as `Math.max(a, b)` and `Math.round(a / b)`
  ([below](#math)).
- Built-ins: `min(a, b)` `max(a, b)`, `abs(x)` `sign(x)` `clamp(x, lo, hi)`, `min3(a,b,c)`
  `max3(a,b,c)`. All are **pure macros** that desugar into existing IR with no VM instruction or
  call frame (`abs`→`max(x,-x)`, `sign`→`(x>0)-(x<0)`, `clamp`→`min(max(x,lo),hi)`,
  `min3`→`min(min(a,b),c)`). Every argument is evaluated **exactly once, left to right**, so a
  function call is allowed in any of them. None can be redefined; all fold as constants.
- Fixed-point built-ins: `mulfp(a, b, s)` `divfp(a, b, s)` (`s` = fractional-bit count). The
  standard way to handle fractions in an i32-only world is *fixed-point* (store `value * 2^s`);
  these are its multiply and divide. `mulfp` ≡ `(a*b) >> s` and `divfp` ≡ `(a<<s) / b`, but where a
  plain `*`/`/` would overflow the 32-bit intermediate and corrupt the result, the dedicated VM
  opcodes `MULFP`/`DIVFP` (v7) compute it with a **64-bit intermediate** and then narrow back to
  i32. Each argument is evaluated exactly once, so a function call is allowed. `divfp` traps
  `div-by-zero` when `b==0` (like `/`). Neither can be redefined; both fold as constants. See
  `examples/recipes/fixed-point/` for the Q-format convention and idioms.
- i32 / fixed-point helpers (M46, all lower to existing IR, no new VM opcode):
  - `avg(a, b)` — overflow-safe **floor average** `floor((a+b)/2)`. Lowers to `(a & b) + ((a ^ b) >> 1)`,
    so unlike `(a+b)>>1` it never breaks when `a+b` overflows i32.
  - `tofp(x, shift)` / `fromfp(x, shift)` — convert between an integer and Q(`shift`) fixed-point.
    `tofp` ≡ `x << shift`; `fromfp` rounds to nearest via `(x + half) >> shift` where `half` is the
    compile-time `1<<(shift-1)` (0 when `shift==0`). `shift` must be a **constant in 0..31** (so the
    rounding bias folds).
  - `lerp(a, b, t, shift)` — fixed-point **linear interpolation** `a + (b-a)*t` (`t` is Q(`shift`),
    0..1). Reuses `mulfp`'s 64-bit intermediate so `(b-a)*t` does not overflow.
  - Every argument is evaluated exactly once, left to right, so a function call is allowed in any of
    them.
  - None can be redefined; all fold as constants. **Note:** these names are now built-ins, so a
    user function of the same name is rejected (`'lerp' is a built-in and cannot be redefined`).
- Integer square root `isqrt(x)` (M47) — `Math.floor(Math.sqrt(x))`, with `x < 0` giving `0` (a branch-free
  sign mask). A total function that **never traps** over the whole domain. Its argument is evaluated
  exactly once, so a **function call is allowed**. It const-folds and cannot be redefined. Unlike the
  M46 helpers it cannot lower to existing IR (the bit-by-bit method has no finite expression-tree
  form), so it lowers to a **dedicated VM opcode `ISQRT`** (bytecode v9). The result is at most
  `isqrt(2147483647) = 46340`.
- Hash built-in: `hash(...)` (FNV-1a + triple32 → i32; M43). A reduction utility for checking a
  match against a secret string (an answer key, a license key, a hidden command) **without leaving
  the plaintext in the bundle**. Two forms:
  - `hash("WIN")` — a **string-literal constant**. The `hash()` argument position is the only place
    a multi-char string literal is allowed; its UTF-16 code units are hashed and it is **folded
    entirely to an i32 constant at compile time** (the original string never reaches the bytecode).
  - `hash(buf, N)` — a **runtime hash** of the first `N` elements of `buf`. `N` is constant, so the
    FNV loop **unrolls** at compile time into existing `MUL`/`XOR`/`SHR` instructions (no new VM
    opcode — it melts into the obfuscation layers).
  - The two agree for any string when the host puts **one `s.charCodeAt(i)` in each element** and `N`
    is `s.length`. That includes Japanese, and emoji (two code units each). TS strings are not
    normalized, so the same visible text in another Unicode form (é as one character or as e plus an
    accent) is a different string; call `s.normalize()` on the host if input may arrive in both.
  - Every element is mixed as a whole i32. Nothing is cut to 8 bits, so a value outside 0..255 never
    passes for one inside.
  - Usage: `if (hash(input, n) === hash("WIN")) { ... }` reads like **ordinary TS**. Not redefinable.
  - **Important (obfuscation, not encryption)**: the hash function is visible on the client, so a
    low-entropy secret is breakable by dictionary/brute force; a 32-bit hash has no cryptographic
    strength. Do real key validation on the server. See `docs/design/hash-reduction.en.md`.
- User function call: `dmg(atk, def)` (a `void` function is not allowed inside an expression).
- Array read: `board[i]` / `grid[r][c]`.
- Integer literals (decimal, `0x` hex, `0b` binary, `0o` octal; `_` separators allowed),
  **char literals `'A'`**, **enum members `E.M`**, parentheses, and const/state/local identifiers.
- `++`/`--` are **not allowed in expressions** (statement only; `y = x++;` is an error).

### `Math`

The `Math.*` functions in the table below are written as in TypeScript. For the same integers they return
the same number, as long as it fits in an i32. Rounding that would give another number is a build error.

```ts
const TAX_BPS: i32 = 880;   // 8.8% (1 is 0.01%)

function withTax(cents: i32): i32 {
  return cents + Math.round(cents * TAX_BPS / 10000);
}

function average(): i32 {
  let sum: i32 = 0;
  for (const v of board) sum += v;
  return Math.floor(sum / board.length);
}
```

| Form | Note |
| --- | --- |
| `Math.max(a, b, c)`, `Math.min(a, b, c)` | any number of arguments, but at least one |
| `Math.abs(x)`, `Math.sign(x)`, `Math.imul(a, b)` | `Math.imul` is what `*` does here |
| `Math.floor(a / b)`, `Math.ceil(a / b)`, `Math.round(a / b)`, `Math.trunc(a / b)` | also `a * b / c` |
| `Math.floor(Math.sqrt(x))` | the same as `isqrt(x)`: 0 for a negative `x` |
| `Math.pow(x, 3)` | the same as `x ** 3`; the exponent is a constant of 0 or more |

- **Write the division to round directly inside the rounding function.** `-7 / 2` alone is -3, but
  `Math.floor(-7 / 2)` is -4, as in TypeScript. An i32 variable cannot hold a fraction, so after
  `const q = a / b;` there is nothing left for `Math.round(q)` to round. That is a build error. In the
  functions that do not round, as in `Math.max(a / b, c)`, the `/` drops its fraction first, as it does
  anywhere else.
- **Divide once, as the last step.** Write `Math.round(a / b * 100)` as `Math.round(a * 100 / b)`, and
  `Math.round(a / 100 / 12)` as `Math.round(a / (100 * 12))`. As they stand, the `/` on the way would
  drop its fraction, so they are build errors.
- **The one product that is divided may exceed an i32.** It is computed in 64 bits, so `withTax` above is
  right for every amount whose result fits in an i32. In TypeScript, a product of 2^52 (about 4.5
  quadrillion) or more can bring a rounding error, which it does not here. Everything else wraps around
  at 32 bits as usual: the sum in `(a * b + c) / d`, the `a * b` in `a * b * c / d`, and the final result.
- **Multiply by a ratio instead of a decimal.** Write `Math.round(x * 1.1)` as `Math.round(x * 11 / 10)`.
- A literal that does not fit in an i32, such as `0xffffffff` or `-3000000000`, is a build error as an
  argument, because the function would see another number. `Math.imul` takes it.
- What is not listed here, such as `Math.random()`, `Math.sin()` and `Math.PI`, is a build error, which
  says what to write instead.
- Every argument is evaluated exactly once, left to right, so a function call is allowed in any of them.
  All of this also works in constant expressions.
- If you declare a variable, a function or an enum named `Math`, the name means that one, as in
  TypeScript.

### Unsigned numbers

TypeScript code writes `x >>> 0` to read a number as unsigned. An `i32` is always signed, so it would
change nothing here: with `x = -5`, `(x >>> 0) % 7` is 6 in TypeScript and would be -5. That is why
`x >>> 0` and `x >>>= 0` are build errors, and so is `>>>` by any other multiple of 32 written as a
literal, a top-level `const`, an enum member, an element of a const array or an expression of these. The
compiler does not look into variables: `x >>> n` with `n = 0` compiles and keeps the sign, even where
`n` is a `const` declared inside a function. What to write instead depends on what the number is for:

- **Only its bits matter**, as in most hash functions: leave `>>> 0` out. `^ & | ~ << >> >>>`, `+ -`
  and `Math.imul` (as does `*` here) give the same 32 bits either way. So does `==`, provided that in
  TypeScript both sides are unsigned or both are signed.

  **A plain `*` in TypeScript is different**: it rounds a product beyond 2^53 and loses the low bits,
  which `*` here keeps. `h * 31` gives the same bits, but `(h * 16777619) >>> 0` and
  `(s * 1103515245 + 12345) >>> 0` do not. If the two must agree, write `Math.imul` in both.
- **It must not be negative**, as with a random number or an index: clear the sign bit.
  `(x & 0x7fffffff) % n` is always from 0 to `n - 1`. For a negative `x` it can differ from what
  `(x >>> 0) % n` gives in TypeScript.
- **It must be the number TypeScript gives**, for example because a server computes it as well:

| In TypeScript | In `.ts2` | Note |
| --- | --- | --- |
| `(h ^ x) >>> 0` | `h ^ x` | the same 32 bits, which may read as a negative number |
| `(x >>> 0) % n` | `((x >>> 1) % n * 2 + (x & 1)) % n` | `n` from 1 to 1,073,741,824 |
| `(a >>> 0) < (b >>> 0)` | `(a ^ 0x80000000) < (b ^ 0x80000000)` | `<=`, `>` and `>=` work the same way |
| `Math.floor((x >>> 0) / 4294967296 * n)` | `((x >>> 16) * n + ((x & 0xffff) * n >>> 16)) >>> 16` | `n` from 0 to 65,536 |

### Random numbers

The VM has no random numbers of its own. The logic draws them from a seed that the host sets, for
example with `crypto.getRandomValues(new Int32Array(1))[0]`. This is the generator known as mulberry32,
and `random(6) + 1` rolls a die:

```ts
let seed: i32;                   // the host sets it once, to any number

function random(n: i32): i32 {   // 0 to n - 1, for n >= 1
  seed += 0x6d2b79f5;
  let t: i32 = (seed ^ (seed >>> 15)) * (seed | 1);
  t ^= t + (t ^ (t >>> 7)) * (t | 61);
  return ((t ^ (t >>> 14)) & 0x7fffffff) % n;
}
```

The same seed gives the same numbers, which helps with tests and replays. It also means that anyone who
reads `seed` can predict them, and it is state, which the app can read. If a prediction would be worth
something, draw the numbers on a server.

## Optional output channel (drawing built-ins)

`clear` / `rect` / `number` are **one example of an optional structured output channel**, not the
point of the language. They merely append commands to an output buffer the host interprets (via the
VM's `EMIT` instruction), typically used for `<canvas>` rendering. The VM itself does not interpret
the contents (see [bytecode.md](bytecode.md)). Bit-pattern values such as colors are passed as
`0xRRGGBBAA` i32s. Logic that needs no output never calls them.

The runtime's renderers (Canvas 2D, WebGL and WebGPU) paint the same picture from these commands:

- **Every tick describes the whole picture.** It starts from an empty, transparent canvas. Nothing of
  the previous tick stays, even if the tick does not call `clear()`.
- **`clear(c)` is the background**, wherever in the tick it is called. If it is called twice, the last
  color counts. With a translucent color, the page behind the canvas shows through.
- **`rect` and `number` paint in the order of the calls.** A translucent color is blended with what is
  below it, by the usual rule (source-over, as `fillRect` does).
- **Edges are sharp.** With a display scale of 125 %, or on a zoomed page, an edge can fall between two
  pixels of the screen. It then goes to the nearest one. A thin line never gets thinner than one pixel,
  so it does not vanish.

To leave a trail or to keep something on screen, draw it again in every tick.

## Unsupported (= build error)

The **core value** of this subset is "every value an i32 in the VM, a custom-bytecode VM,
obfuscation resilience." The following are not left out because you *can't accidentally write them* but are
**intentionally unsupported because they are incompatible with that core** (ts2vault is not a
general-purpose TS→Wasm compiler).

**Values / types (unsupportable at the core)**: `string` (except 1-char char literals), floats,
`object`, variable-length arrays, object literals, **runtime** array literals (a `const`
lookup table is fine — see "Const arrays" above), `null`/`undefined`, `any`/unions/
`interface`/`type`/generics. Adding these would require a heap, type tags, and GC in the VM, and
would put the protected constants into the wasm in plaintext, breaking obfuscation.

**Execution model (unsupportable at the core)**: closures, higher-order functions, arrow functions
`=>`, `class`/`this`/`new`, `async`/`await`/`Promise`, `try`/`catch`/`throw`, generators,
destructuring, spread, optional chaining `?.` (also on an index or a call), type arguments
(`f<i32>(x)`, `i32<number>`), decorators, `declare`, `import`/`export` (except `tick`'s `export`).

**Formatting constraints of the subset**: `++`/`--` as an expression (statement only), an exponent that
is not a constant (`2 ** n`), rounding without a division inside (`Math.round(x)`; see [`Math`](#math)),
`x >>> 0` (see [Unsigned numbers](#unsigned-numbers)), `??` (nullish), the comma expression as
a value (`x = (a, b)`; it is allowed in statement position and in `for` init/update), implicit
fall-through of a non-empty `case` (empty cases are allowed), `var`, references within a TDZ /
re-declaration in the same block, an initializer on state (top-level `let`), a function other than
`tick()` with the return type omitted, calling an undefined function, default/optional/variadic
parameters, type assertions to anything but `i32` and `boolean`, member access (`a.b`) other than enum members, the
`.length` of an array and `Math.*`, labeling anything other than a loop.

## Error diagnostics

Anything outside the subset throws a `CompileError` whose message carries the **line and column**
and a **caret excerpt** of the offending line:

```text
ts2vault: only integer literals are allowed (no floats); write `* 0.5` as `* 5 / 10`, inside Math.round() (line 13:25)

13 |   score = grade(guess * 0.5);
                             ^
```

`CompileError` has `.line` / `.column` / `.reason` / `.frame`.

## Full example (scoring logic)

```ts
const ANSWER: i32 = 3776; // the answer; in a state slot, the app could read it

let guess: i32;    // input
let score: i32;    // output
let attempts: i32; // output

function grade(g: i32): i32 {
  // full marks on an exact match; lose points the farther off (floored at 0)
  return g === ANSWER ? 100 : max(90 - abs(ANSWER - g), 0);
}

export function tick(): void {
  score = grade(guess);
  attempts++;
}
```
