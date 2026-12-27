# Custom Bytecode / VM Specification (v10)

日本語: **[bytecode.md](bytecode.md)**

A stack machine. Values are 32-bit signed integers (`i32`). Integers only.
See [language.en.md](language.en.md) for the `.ts2` language spec,
[architecture.en.md](architecture.en.md) for the overall structure, and
[security.en.md](security.en.md) for the details of each obfuscation layer.

## Module format `.b2v`

A linear byte string. The VM expects this layout after decryption.

```
offset  size   field
0       4      magic = 0x42 0x32 0x56 0x00  ("B2V\0")
4       2      version (u16, LE) = 10
6       2      num_globals (u16, LE)   ; number of state slots (= state region in linear memory)
8       2      num_consts (u16, LE)
10      4      layout_seed (u32, LE)   ; seed for opcode polymorphism
14      4      digest (u32, LE)        ; tamper-detection digest
18      ...    consts: num_consts × i32 (LE) ; each element is masked (below)
...     ...    code: byte string (instruction stream to the end)
```

**Constant-pool masking**: every numeric literal in the program is interned into the constant pool
(the assemble stage rewrites `PUSHI` immediates to `PUSHC`), and each element is stored XOR-masked
with a per-index keystream `const_word(const_mask_seed, idx)` derived from `layout_seed`. So the
`consts` region above is not plaintext i32 even after the at-rest encryption is removed. The VM
unmasks only transiently when executing `PUSHC`; the plaintext never lands in a resident array. The
masked bytes are covered by the digest as before.

At load time the bytecode is encrypted with an XOR rolling key (`src/crypto.rs`). The VM decrypts,
then verifies and runs it. For key composition (split key, per-session nonce) see
[security.en.md](security.en.md).

## Tamper-detection digest

`digest` is a non-cryptographic hash (FNV-1a + avalanche) keyed by `layout_seed`, computed over the
**integrity-covered bytes** (`num_globals`, `num_consts`, `layout_seed` = `buf[6..14]`, then the
body `buf[18..]`) and baked into the header. The VM recomputes and compares it at load time; a
mismatch of even one byte traps with `bad-digest`.

- Because it is computed over the plaintext module, an attacker who rewrites it must **recompute the
  digest and re-encrypt** (a "one-byte flip" escalates to "reconstruct the integrity layer").
  `layout_seed` is also covered, so a substitution to a simpler instruction layout is likewise
  ruled out.
- The compiler (`opcodes.js: digest`) and VM (`opcodes.rs: Digest`) mirror each other byte for
  byte.
- It is also **re-verified periodically during execution**. The VM re-hashes and compares the
  header integrity bytes + constants + code body every `INTEGRITY_CHECK_INTERVAL = 240` ticks (and
  on the first tick). A mismatch traps with `bad-digest`. An attack that patches instructions into
  linear memory after load is thus caught at the next check (within at most 240 ticks).

## Opcode polymorphism

An instruction's **physical byte value differs per build**. A byte permutation is derived from
`layout_seed` via Fisher–Yates, mapping "logical opcode (the meaning in the table below)" to
"physical byte." The VM maps each physical byte back to its logical opcode before executing.

- The `slot` column below is the **logical slot number** (order of the `Op` enum), **not the actual
  byte value** (the real byte depends on `layout_seed`).
- An analyst must re-recover the instruction set for each build.
- The compiler (`deriveLayout`) and VM (`OpLayout::derive`) mirror this derivation byte for byte.

## Instruction encoding

Each instruction is a 1-byte (physical) opcode plus variable-length operands. Operands are LE.

| mnemonic | slot | operand | stack effect | meaning |
| --- | --- | --- | --- | --- |
| `HALT`    | 0  | —        | —              | end execution |
| `PUSHC`   | 1  | u16 idx  | → v            | push constant consts[idx] |
| `PUSHI`   | 2  | i32      | → v            | push immediate |
| `LOADG`   | 3  | u16 idx  | → v            | push global[idx] |
| `STOREG`  | 4  | u16 idx  | v →            | store into global[idx] |
| `DUP`     | 5  | —        | v → v v        | duplicate |
| `DROP`    | 6  | —        | v →            | discard |
| `ADD`     | 7  | —        | a b → a+b      | addition |
| `SUB`     | 8  | —        | a b → a-b      | subtraction |
| `MUL`     | 9  | —        | a b → a*b      | multiplication |
| `DIV`     | 10 | —        | a b → a/b      | integer division (traps on b=0) |
| `MOD`     | 11 | —        | a b → a%b      | remainder (traps on b=0) |
| `NEG`     | 12 | —        | a → -a         | negate |
| `MIN`     | 13 | —        | a b → min      | minimum |
| `MAX`     | 14 | —        | a b → max      | maximum |
| `EQ`      | 15 | —        | a b → (a==b)   | equal (0/1) |
| `NE`      | 16 | —        | a b → (a!=b)   | not equal |
| `LT`      | 17 | —        | a b → (a<b)    | less than |
| `LE`      | 18 | —        | a b → (a<=b)   | less or equal |
| `GT`      | 19 | —        | a b → (a>b)    | greater than |
| `GE`      | 20 | —        | a b → (a>=b)   | greater or equal |
| `NOT`     | 21 | —        | a → !a         | logical not |
| `JMP`     | 22 | u16 addr | —              | unconditional jump (absolute offset from code start) |
| `JZ`      | 23 | u16 addr | v →            | jump if v==0 |
| `JNZ`     | 24 | u16 addr | v →            | jump if v!=0 |
| `EMIT`    | 25 | u8 argc  | v0..v_{n-1} →  | pop n values, append to the output buffer in push order |
| `LOADI`   | 26 | —        | idx → v        | push global[idx] (idx on stack, dynamic index); out of range/negative traps bad-global |
| `STOREI`  | 27 | —        | v, idx →       | store into global[idx] (pop idx first, then v); out of range/negative traps |
| `LOADL`   | 28 | u16 idx  | → v            | push frame-local `stack[fp+idx]` (arg/local) |
| `STOREL`  | 29 | u16 idx  | v →            | store into `stack[fp+idx]` |
| `CALL`    | 30 | u16 addr, u8 nargs, u8 nlocals | arg0..arg_{n-1} → | push a frame and branch to addr (below) |
| `RET`     | 31 | —        | rv → (rv to caller) | fold the frame and return one value to the caller |
| `BAND`    | 32 | —        | a b → a&b      | bitwise AND |
| `BOR`     | 33 | —        | a b → a\|b     | bitwise OR |
| `BXOR`    | 34 | —        | a b → a^b      | bitwise XOR |
| `SHL`     | 35 | —        | a b → a<<(b&31) | left shift (count masked to 5 bits) |
| `SHR`     | 36 | —        | a b → a>>(b&31) | arithmetic right shift (sign-preserving) |
| `USHR`    | 37 | —        | a b → a>>>(b&31) | logical right shift (zero fill) |
| `OVER`    | 38 | —        | a b → a b a    | copy the second element to top (stack shuffle) |
| `SWAP`    | 39 | —        | a b → b a      | swap the top two (stack shuffle) |
| `MULFP`   | 40 | —        | a b s → ((a*b)>>(s&31)) | fixed-point multiply. Computed with a **64-bit intermediate**, then narrowed to i32 (a plain `MUL`+`SHR` overflows the 32-bit product and corrupts the result) |
| `DIVFP`   | 41 | —        | a b s → ((a<<(s&31))/b) | fixed-point divide. The numerator is pre-scaled in 64 bits. Traps `div-by-zero` when `b==0` (like `DIV`) |
| `ISQRT`   | 43 | —        | x → floor(sqrt(x)) | integer square root. `x<0` yields `0` (a branch-free sign mask). **Never traps** for any input. The result is at most `isqrt(INT_MAX)=46340` |
| `MULDIV`  | 44 | —        | a b d m → a*b/d | quotient of a product, rounded once. The product has a **64-bit intermediate**. `m & 3` is the rounding: 0 = toward zero, 1 = down, 2 = up, 3 = to nearest (a half goes up). Traps `div-by-zero` when `d==0` (like `DIV`) |

`MULFP`/`DIVFP` (added in v7) are emitted by the compiler's `mulfp(a, b, s)` / `divfp(a, b, s)` built-ins. `s` (the fractional-bit count) is taken from the stack, so it can be a runtime value, and is masked to `& 31`. See `examples/recipes/fixed-point/` for the fixed-point convention and idioms.

`ISQRT` (added in v9, slot 43) is emitted by the compiler's `isqrt(x)` built-in and by `Math.floor(Math.sqrt(x))`. The bit-by-bit method (16 rounds carrying two interdependent state words) has no finite expression-tree form — it blows up exponentially — so unlike the M46 helpers (expression macros) it has a dedicated opcode. It is branch-free, total over the whole domain (negatives give 0), and constant-folds.

`MULDIV` (added in v10, slot 44) is emitted for a division inside a rounding function of `Math`, such as `Math.floor(a / b)` or `Math.round(a * b / c)`. The rounding needs the remainder, and the product can exceed 32 bits, so `MUL` and `DIV` cannot express it. Like `s` of `MULFP`, `m` is taken from the stack, so the way of rounding ends up in the masked constant pool and not in the code. Where a cheaper instruction does the same, that one is used: `DIV` for `Math.trunc(a / b)`, and `SHR` for a `Math.floor` by a power of two, such as `Math.floor(a / 8)`.

> Slot 42 (`FUSE`) is a non-user-facing internal obfuscation superoperator and is deliberately left out of this table. See `docs/design/handler-semantic-merging.md`.

## Fixed-length arrays (LOADI / STOREI)

`let board: i32[N];` reserves **N contiguous slots** in the state window (declaration order =
global-index order; arrays sit in the same row). `board[i]` computes its index at runtime, so it
cannot be expressed with `LOADG`/`STOREG`, which carry a static u16 operand. Instead it uses
`LOADI`/`STOREI`, which take the index from the stack:

- read `board[i]` → `PUSHI base; <i>; ADD; LOADI`
- write `board[i] = e` → `<e>; PUSHI base; <i>; ADD; STOREI`

The VM traps with `bad-global` if the absolute index (base+i) is outside the global window or
negative. But that is only a **whole-window** check — `board[N]` would reach the state slot right
after it. So the compiler embeds a **per-dimension** bounds check (no VM instruction added). A
runtime index `<i>` becomes:

```text
<i>; DUP; PUSHI 0x80000000; BXOR; PUSHI (n ^ 0x80000000); LT; JNZ ok
DROP; PUSHI -1; LOADI          ; out of range: read global[-1] to trigger a bad-global trap
ok:                            ; in range: i remains as is
```

A signed comparison of sign-bit-flipped values is equivalent to the unsigned comparison `i <u n`
(a negative i becomes a huge value), so a single comparison checks both ends of `0 <= i < n`. For a
multi-dimensional `grid[r][c]`, `r` and `c` are each checked against their own dimension length. A
constant index is checked at compile time; out of range is a build error (no runtime check is
emitted). The array size N must be a positive integer literal (≤ 4096).

## User-defined functions and call frames (CALL / RET / LOADL / STOREL)

User-defined functions compile to **real call frames** (not inline expansion). Arguments and locals
live on the operand stack and are read/written relative to the frame base `fp`
(`LOADL`/`STOREL idx` = `stack[fp+idx]`). The VM keeps a separate
`call_stack: [{ret_pc, ret_fp}]`. `fp` and `call_stack` reset at the start of each tick.

Frame layout on the stack:

```
[ ...caller temporaries | arg0 .. arg_{n-1} | local0 .. local_{m-1} | this function's temporaries ]
                         ^ fp
```

- `CALL addr, nargs, nlocals`: at the call point, `nargs` actual arguments are on top of the stack.
  Compute `new_fp = len - nargs`, reserve `nlocals` local slots zeroed, push `{ret_pc, ret_fp=fp}`
  onto `call_stack`, and set `fp = new_fp`, `pc = addr`. `addr` is the absolute offset from code
  start (same as JMP).
- `RET`: pop the return value `rv` from the stack top, truncate `stack` back to `fp` to discard the
  frame (args + locals + surplus temporaries), restore one frame from `call_stack` to recover `fp`
  and `pc`, and push `rv` onto the caller's stack.

Functions are control-flow-flattened independently, one at a time
([architecture.en.md](architecture.en.md)). Each function's dispatcher state ID is pushed **above
the frame** (above the locals), so `fp`-relative local indices are unaffected by flattening. The
`tick()` body is not entered via `CALL`, so it reserves its own local slots zeroed at entry before
running.

Safety: recursion is capped by `CALL_CAP` (default 256), and exceeding it traps with `call-overflow`
(so the host stack never overflows). A frame inconsistency (a `RET` on an empty frame, etc., reached
only by a tampered module) traps with `bad-frame`.

## Output command buffer (EMIT)

`EMIT argc` takes `argc` values off the stack and appends them, **in push order** (v0 first), to the
VM's output buffer (`Vec<i32>`, cleared at the start of each tick). **The VM does not interpret the
contents at all** (a structured output channel that merely copies raw i32s). After the tick the host
reads them with `h()`/`i()` and interprets them. The `.ts2` drawing built-ins (`clear`/`rect`/
`number`) are one example of this channel; commands are a sequence of `[tag, arg0, ...]` (the tag
meanings are a convention shared by the compiler's drawing built-ins and the canvas driver):

| tag | name | args | meaning |
| --- | --- | --- | --- |
| 1 | CLEAR  | color                | clear the screen |
| 2 | RECT   | x, y, w, h, color    | rectangle |
| 3 | NUMBER | x, y, value, color   | an integer (built-in 3×5 bitmap font) |

color is stored as the i32 bit pattern of `0xRRGGBBAA` (the driver restores it with `>>> 0`). One
drawing command is "1 word for the kind + args": `clear` 2 words, `number` 5 words, `rect` 6 words.
At most 10,922 `rect`s fit in one tick within `DRAW_CAP` (65,536 words).

## Execution model and caps

- One "tick" = run the code from the start to HALT. Input and output go through globals (= state
  slots).
  - JS writes i32s directly into the state region of linear memory, then calls tick.
  - After the tick, JS reads the state region and applies it.
- The stack is internal to the VM. It is not part of the boundary, and it is wiped when the tick ends.
- Exceeding a per-tick cap traps that tick and no state is written back (the host recovers via
  `recover()`).

| Cap | Value | On exceed |
| --- | --- | --- |
| Instructions executed (`STEP_LIMIT`) | 1,000,000 | `step-limit` |
| Output buffer (`DRAW_CAP`) | 65,536 words | `draw-overflow` |
| Call depth (`CALL_CAP`) | 256 frames | `call-overflow` |
| Operand stack (`STACK_CAP`) | 1,024 elements | `stack-overflow` |

The number of instructions that the same source needs differs from build to build, by a factor of four
and more in measurements ([language.en.md](language.en.md#per-tick-caps)). The VM exports the count of
the last tick as `k()`.

## Linear-memory layout (JS boundary)

```
[ STATE region ]  num_globals × 4 bytes (i32, LE)   ← the only window JS reads/writes
```

From JS, all that is visible is "an i32 array at this offset." There are no meaningful struct or
field names.

## Always-encrypted memory and data obfuscation

So that plaintext instructions and plaintext constants do not stay in linear memory between ticks,
the code body and the constant pool are masked even in memory. A tick unmasks the whole code body into
a scratch buffer and each constant as `PUSHC` pushes it, and wipes the scratch and the operand stack
when it ends, whether it succeeds or traps. For the details of each obfuscation layer — instruction substitution (MBA), arithmetic
splitting of constants, woven-in dummy operations, decoy arms, and so on — see
[security.en.md](security.en.md). All of these are exactly i32-equivalent and stack-neutral, and
change neither the on-wire byte layout nor the VERSION (the compiler and VM ship together and are
version-locked).
