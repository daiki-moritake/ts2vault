// End-to-end: JS compiler -> encrypted .b2v -> real wasm VM -> ticks.
// This is the decisive test that the JS and Rust crypto agree byte-for-byte
// and that the whole pipeline runs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { compile } from "../../compiler/src/index.js";
import { xorInPlace, keySchedule } from "../../compiler/src/crypto.js";
import {
  loadVm,
  VaultModule,
  TRAP,
  TRAP_INFO,
  classifyTrap,
  formatTrapFrame,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const WASM_PATH = resolve(
  here,
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
);

async function freshVm() {
  const bytes = await readFile(WASM_PATH);
  return loadVm(new Uint8Array(bytes));
}

test("damage logic runs in the real VM", async () => {
  const src = `
    let hp: i32;
    let atk: i32;
    export function tick(): void {
      hp = max(hp - atk, 0);
    }
  `;
  const { module, seed, globalIndex } = compile(src, { seed: 0x12345678 });
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex);

  assert.equal(m.numGlobals, 2);
  m.set("hp", 50).set("atk", 20);

  assert.equal(m.tick(), "ok");
  assert.equal(m.get("hp"), 30);
  assert.equal(m.tick(), "ok");
  assert.equal(m.get("hp"), 10);
  assert.equal(m.tick(), "ok");
  assert.equal(m.get("hp"), 0, "clamped at 0, not negative");
});

test("if/else branch runs in the real VM", async () => {
  const src = `
    let hp: i32;
    let dead: i32;
    export function tick(): void {
      if (hp <= 0) { dead = 1; } else { dead = 0; }
    }
  `;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex);

  m.set("hp", 5);
  m.tick();
  assert.equal(m.get("dead"), 0);

  m.set("hp", 0);
  m.tick();
  assert.equal(m.get("dead"), 1);
});

test("fixed-size arrays: fill and sum (both codegens)", async () => {
  const src = `
    let board: i32[5];
    let i: i32;
    let total: i32;
    export function tick(): void {
      i = 0;
      while (i < 5) { board[i] = i * i; i = i + 1; }
      total = 0;
      i = 0;
      while (i < 5) { total = total + board[i]; i = i + 1; }
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("total"), 30, `sum of i*i for i<5 (flatten=${flatten})`);
    assert.equal(m.get("board[2]"), 4);
    assert.equal(m.get("board[4]"), 16);
  }
});

test("array compound assignment into an element", async () => {
  const src = `
    let acc: i32[3];
    let i: i32;
    export function tick(): void {
      i = 0;
      while (i < 3) { acc[i] = 10; i = i + 1; }
      acc[1] += 5;
      acc[2] *= 3;
    }
  `;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex);
  assert.equal(m.tick(), "ok");
  assert.equal(m.get("acc[0]"), 10);
  assert.equal(m.get("acc[1]"), 15);
  assert.equal(m.get("acc[2]"), 30);
});

test("array out-of-bounds and negative index trap (bounds check)", async () => {
  const oob = `let a: i32[3]; let i: i32; export function tick(): void { i = 5; a[i] = 1; }`;
  const neg = `let a: i32[3]; let i: i32; export function tick(): void { i = 0 - 1; a[i] = 1; }`;
  for (const [src, label] of [
    [oob, "index 5 on i32[3]"],
    [neg, "index -1"],
  ]) {
    const { module, seed, globalIndex } = compile(src);
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "bad-global", label);
  }
});

test("a trapped VM recovers by re-creating from the same module", async () => {
  // Division by a zeroable slot lets us force a div-by-zero trap on demand.
  const src = `
    let a: i32;
    let b: i32;
    export function tick(): void { a = a / b; }
  `;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();

  // 1. Force a trap.
  let m = VaultModule.create(vm, module, seed, globalIndex);
  m.set("a", 10).set("b", 0);
  assert.equal(m.tick(), "div-by-zero", "b=0 traps");

  // 2. Recover: re-create from the SAME loaded wasm + module. The VM's d()
  //    entry rebuilds with zeroed state, so this is a clean reset (this is the
  //    primitive useVault().recover() is built on — no wasm re-instantiate).
  m = VaultModule.create(vm, module, seed, globalIndex);
  m.set("a", 10).set("b", 2);
  assert.equal(m.tick(), "ok", "recovered VM ticks cleanly");
  assert.equal(m.get("a"), 5, "state is correct after recovery");
});

test("step-limit traps rather than hanging, and recovers", async () => {
  // An unbounded loop: while(1) with no exit. The VM's STEP_LIMIT must trap it.
  const src = `
    let x: i32;
    export function tick(): void { while (1) { x = x + 1; } }
  `;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex);
  assert.equal(m.tick(), "step-limit", "runaway loop traps, does not hang");

  // A fresh instance with benign logic recovers.
  const safe = compile(`let x: i32;\nexport function tick(): void { x = x + 1; }`);
  const m2 = VaultModule.create(vm, safe.module, safe.seed, safe.globalIndex);
  m2.set("x", 0);
  assert.equal(m2.tick(), "ok");
  assert.equal(m2.get("x"), 1);
});

test("tampering with the bytecode is rejected (digest, patch scenario)", async () => {
  // The real attacker move: decrypt the module (they recovered the keystream),
  // flip a code byte to change the logic, re-encrypt. The tamper digest must
  // catch it at load time — a patch no longer "just works". Note the keystream
  // is the SPLIT key (keySchedule of the bundle seed + the embedded keyB), so a
  // JS-only attacker would also need keyB — here the test knows the default.
  const src = `let hp: i32;\nexport function tick(): void { hp = hp - 1; }`;
  const { module, seed, keyB, globalIndex } = compile(src, { seed: 0xabcdef });
  const k = keySchedule(seed, keyB);

  // Decrypt, flip the last byte (in the code region), re-encrypt.
  const dec = module.slice();
  xorInPlace(k, dec);
  dec[dec.length - 1] ^= 0x01;
  xorInPlace(k, dec); // re-encrypt with the same (effective) keystream

  const vm = await freshVm();
  assert.throws(
    () => VaultModule.create(vm, dec, seed, globalIndex),
    /failed to load/,
    "a patched module must fail to load (bad-digest)",
  );

  // The exact trap is bad-digest (13). Verify via the lower-level boundary.
  const vm2 = await freshVm();
  const len = dec.length;
  const inPtr = vm2.exports.c(len);
  new Uint8Array(vm2.memory.buffer, inPtr, len).set(dec);
  const statePtr = vm2.exports.d(inPtr, len, seed >>> 0);
  assert.equal(statePtr, 0, "d() returns null for a tampered module");
});

test("an untampered module still loads (digest is not a false-positive)", async () => {
  const src = `let hp: i32;\nexport function tick(): void { hp = hp - 1; }`;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex);
  m.set("hp", 10);
  assert.equal(m.tick(), "ok");
  assert.equal(m.get("hp"), 9);
});

test("wrong seed fails to load (crypto is load-bearing)", async () => {
  const src = `let x: i32;\nexport function tick(): void { x = x + 1; }`;
  const { module, seed, globalIndex } = compile(src, { seed: 1 });
  const vm = await freshVm();
  const wrongSeed = (seed ^ 0xffff) >>> 0;
  assert.throws(() => VaultModule.create(vm, module, wrongSeed, globalIndex), /failed to load/);
});

test("split key: the bundle seed alone can't decrypt (wrong keyB fails)", async () => {
  // Simulate an attacker who read the bundle-side `seed` in devtools but does
  // NOT have the wasm-embedded keyB: they compile/encrypt with a guessed keyB.
  // The VM uses its real embedded keyB (the default here), so the effective
  // keys differ, decryption yields garbage, and the digest check rejects it.
  const src = `let x: i32;\nexport function tick(): void { x = x + 1; }`;
  const seed = 0x0bad_c0de >>> 0;
  const wrong = compile(src, { seed, keyB: 0xdead_0000 }); // attacker's guess
  const right = compile(src, { seed }); // uses DEFAULT_KEY_B (== VM's embedded)

  const vm = await freshVm();
  // Wrong keyB -> load fails even though the seed passed to d() is correct.
  assert.throws(
    () => VaultModule.create(vm, wrong.module, seed, wrong.globalIndex),
    /failed to load/,
    "a module encrypted with the wrong keyB must not load",
  );
  // Right keyB -> loads fine with the same seed, proving the seed is right and
  // only the embedded half was missing.
  const vm2 = await freshVm();
  const m = VaultModule.create(vm2, right.module, seed, right.globalIndex);
  assert.equal(m.tick(), "ok");
});

test("per-session nonce: a module loads only with its matching nonce (M12)", async () => {
  // Compile with a per-session nonce; the VM must be given the same nonce to
  // decrypt. A captured module replayed with a different nonce fails to load —
  // this is the replay-resistance property (when the host derives the nonce
  // from a per-session server token).
  const src = `let x: i32;\nexport function tick(): void { x = x + 1; }`;
  const seed = 0x0bad_c0de >>> 0;
  const nonce = 0xcafe_1234 >>> 0;
  const { module, globalIndex } = compile(src, { seed, nonce });

  // Matching nonce -> loads and runs.
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex, nonce);
  m.set("x", 10);
  assert.equal(m.tick(), "ok");
  assert.equal(m.get("x"), 11);

  // Wrong nonce -> decryption garbage -> digest rejects it.
  const vm2 = await freshVm();
  assert.throws(
    () => VaultModule.create(vm2, module, seed, globalIndex, (nonce + 1) >>> 0),
    /failed to load/,
    "a different nonce must not load the module",
  );

  // nonce 0 (default) also rejects a nonce-encrypted module (it's a real key
  // difference), while a nonce-0-compiled module loads with the default path.
  const vm3 = await freshVm();
  assert.throws(
    () => VaultModule.create(vm3, module, seed, globalIndex), // nonce defaults to 0
    /failed to load/,
    "default (nonce 0) must not load a module encrypted with a nonzero nonce",
  );
});

test("JS layout matches Rust layout across many seeds (parity)", async () => {
  // If deriveLayout (JS) and OpLayout::derive (Rust) ever diverge, a module
  // built with one won't decode in the other and this fails. Exercise a spread
  // of layout seeds and every opcode category.
  const src = `
    let a: i32;
    let b: i32;
    let c: i32;
    let flag: i32;
    let mem: i32[3];
    export function tick(): void {
      c = (a + b) * 2 - a / 2 % 3;
      c = max(min(c, 100), 0);
      flag = c >= 50;
      if (flag != 0) { c = c - 1; } else { c = c + 1; }
      mem[0] = c;
      mem[flag] = mem[0] + 1;
    }
  `;
  for (const layoutSeed of [1, 2, 7, 255, 65537, 0x9e3779b9, 0xffffffff]) {
    const { module, seed, globalIndex } = compile(src, { layoutSeed });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("a", 40).set("b", 30).set("c", 0).set("flag", 0);
    assert.equal(m.tick(), "ok", `layoutSeed=${layoutSeed} should run`);
    // reference computation
    let c = (40 + 30) * 2 - (((40 / 2) | 0) % 3); // 140 - 20%3(=2) = 138
    c = Math.max(Math.min(c, 100), 0); // 100
    const flag = c >= 50 ? 1 : 0; // 1
    c = flag !== 0 ? c - 1 : c + 1; // 99
    assert.equal(m.get("c"), c, `layoutSeed=${layoutSeed} wrong result`);
    assert.equal(m.get("flag"), flag);
    // mem[0]=c=99, then mem[flag=1]=mem[0]+1=100 (exercises LOADI/STOREI)
    assert.equal(m.get("mem[0]"), 99, `layoutSeed=${layoutSeed} mem[0]`);
    assert.equal(m.get("mem[1]"), 100, `layoutSeed=${layoutSeed} mem[1]`);
  }
});

test("draw intrinsics emit a draw-command buffer through the real VM", async () => {
  // The logic draws a background, an HP bar whose width tracks hp, and the hp
  // value as a number. The VM copies the [tag, ...args] records verbatim.
  const src = `
    let hp: i32;
    export function tick(): void {
      clear(0x101828FF);
      rect(10, 10, hp, 8, 0x60A5FAFF);
      number(10, 24, hp, 0xE2E8F0FF);
    }
  `;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex);

  m.set("hp", 75);
  assert.equal(m.tick(), "ok");
  const cmds = Array.from(m.drawCommands());

  // CLEAR=1, RECT=2, NUMBER=3; colors round-trip as i32 bit patterns.
  assert.deepEqual(cmds, [
    1,
    0x101828ff | 0,
    2,
    10,
    10,
    75,
    8,
    0x60a5fa_ff | 0,
    3,
    10,
    24,
    75,
    0xe2e8f0ff | 0,
  ]);

  // Next tick with new hp updates the bar width and number.
  m.set("hp", 40);
  m.tick();
  const cmds2 = Array.from(m.drawCommands());
  // layout: [CLEAR,c, RECT,x,y,w,h,c, NUMBER,x,y,value,c]
  assert.equal(cmds2[5], 40, "rect width (index 5) tracks hp");
  assert.equal(cmds2[11], 40, "number value (index 11) tracks hp");
});

test("flattened and straight-line bytecode behave identically", async () => {
  // Branch-heavy logic: result must match whether control-flow flattening is
  // on (default) or off, proving flattening preserves semantics.
  const src = `
    let n: i32;
    let cls: i32;
    export function tick(): void {
      if (n < 0) {
        cls = 0 - 1;
      } else {
        if (n == 0) { cls = 0; } else { cls = 1; }
      }
    }
  `;
  const flat = compile(src, { flatten: true });
  const plain = compile(src, { flatten: false });
  // The flattened module is a different (larger, dispatcher-based) program.
  assert.notEqual(flat.plaintextSize, plain.plaintextSize);
  assert.ok(flat.plaintextSize > plain.plaintextSize, "flattening adds a dispatcher");

  for (const [variant, built] of [
    ["flat", flat],
    ["plain", plain],
  ]) {
    const vm = await freshVm();
    const m = VaultModule.create(vm, built.module, built.seed, built.globalIndex);
    for (const [n, want] of [
      [-5, -1],
      [0, 0],
      [7, 1],
    ]) {
      m.set("n", n);
      assert.equal(m.tick(), "ok");
      assert.equal(m.get("cls"), want, `${variant}: n=${n}`);
    }
  }
});

test("M26: opaque-predicate decoy transitions never change behavior (many seeds, all chunks)", async () => {
  // M26 routes a seed-chosen subset of real dispatcher arms through an opaque
  // predicate whose always-false edge pushes a decoy id. The predicate is an
  // identity true for every i32, so the real branch is ALWAYS taken and the
  // result must equal the straight-line build — across many flatten seeds and
  // every chunk setting (which vary which arms get guarded and with which
  // predicate). Branch + loop + user function exercise goto/branch terminators.
  const src = `
    let n: i32;
    let acc: i32;
    function step(x: i32): i32 {
      if (x < 0) { return 0 - x; }
      return x * 2;
    }
    export function tick(): void {
      acc = 0;
      let i: i32 = 0;
      while (i < n) {
        if ((i & 1) == 0) { acc = acc + step(i); } else { acc = acc - step(i); }
        i = i + 1;
      }
    }
  `;
  // Reference: straight-line (no flattening, so no M26 guards at all).
  const plain = compile(src, { flatten: false, seed: 1, layoutSeed: 1 });
  const expected = {};
  {
    const vm = await freshVm();
    const m = VaultModule.create(vm, plain.module, plain.seed, plain.globalIndex);
    for (const n of [0, 1, 5, 12, -3]) {
      m.set("n", n);
      assert.equal(m.tick(), "ok", `plain n=${n}`);
      expected[n] = m.get("acc");
    }
  }
  // Flattened (guards present) must match for every seed/chunk combination.
  for (const flattenSeed of [1, 2, 3, 7, 11, 23, 101]) {
    for (const flattenChunk of [1, 2, 3, 6]) {
      const flat = compile(src, {
        flatten: true,
        seed: 1,
        layoutSeed: 1,
        flattenSeed,
        flattenChunk,
      });
      const vm = await freshVm();
      const m = VaultModule.create(vm, flat.module, flat.seed, flat.globalIndex);
      for (const n of [0, 1, 5, 12, -3]) {
        m.set("n", n);
        assert.equal(m.tick(), "ok", `seed=${flattenSeed} chunk=${flattenChunk} n=${n}`);
        assert.equal(
          m.get("acc"),
          expected[n],
          `seed=${flattenSeed} chunk=${flattenChunk} n=${n}: flattened must equal straight-line`,
        );
      }
    }
  }
});

test("M28: add/subtract instruction substitution preserves i32 results (many layout seeds)", async () => {
  // M28 rewrites a seed-chosen subset of ADD/SUB into NEG+the-other-op
  // (a + b == a - (-b); a - b == a + (-b)). This must be exact for EVERY i32,
  // including the wrapping edges (NEG of INT_MIN wraps to INT_MIN), and must
  // hold for whatever subset a given layout_seed happens to substitute. We
  // compute a reference with plain JS i32 wrapping and compare the real VM
  // across many layout seeds. `w` is the state read back (wraps to i32).
  const src = `
    let a: i32; let b: i32; let w: i32;
    export function tick(): void {
      w = a + b - a + b - b + a - b;
    }
  `;
  // w = a + b - a + b - b + a - b  ==  a (mod 2^32). Verify that identity, then
  // check the VM matches plain i32 wrapping for a range of inputs incl. edges.
  const ref = (a, b) => (a + b - a + b - b + a - b) | 0; // JS wraps via |0
  const INT_MIN = -2147483648,
    INT_MAX = 2147483647;
  const inputs = [
    [0, 0],
    [1, 2],
    [-3, 7],
    [INT_MAX, 1],
    [INT_MIN, -1],
    [INT_MIN, INT_MIN],
    [INT_MAX, INT_MAX],
    [123456, -654321],
    [-1, -1],
  ];
  for (const layoutSeed of [1, 2, 3, 5, 8, 13, 21, 34, 99, 1000]) {
    const built = compile(src, { seed: 1, layoutSeed });
    const vm = await freshVm();
    const m = VaultModule.create(vm, built.module, built.seed, built.globalIndex);
    for (const [a, b] of inputs) {
      m.set("a", a).set("b", b);
      assert.equal(m.tick(), "ok", `layoutSeed=${layoutSeed} a=${a} b=${b}`);
      assert.equal(
        m.get("w") | 0,
        ref(a, b),
        `layoutSeed=${layoutSeed} a=${a} b=${b}: substitution must match i32 arithmetic`,
      );
    }
  }
});

test("M29: XOR MBA substitution preserves i32 results (many layout seeds)", async () => {
  // M29 rewrites a seed-chosen subset of BXOR into the MBA identity
  //   a ^ b == (a + b) - 2*(a & b)
  // emitted with the new OVER/SWAP stack shuffles (v6). This must be exact for
  // every i32 and must hold whatever subset a given layout_seed substitutes. We
  // exercise several XORs in one tick (so a multi-op stream is substituted) and
  // compare the real VM against plain JS i32 arithmetic across many seeds.
  const src = `
    let a: i32; let b: i32; let c: i32; let w: i32;
    export function tick(): void {
      w = (a ^ b) ^ (b ^ c) ^ (a ^ c);
    }
  `;
  // (a^b)^(b^c)^(a^c) == 0 for all inputs, but we don't rely on that — compare
  // against the same expression evaluated with JS i32 wrapping.
  const ref = (a, b, c) => (a ^ b ^ (b ^ c) ^ (a ^ c)) | 0;
  const INT_MIN = -2147483648,
    INT_MAX = 2147483647;
  const inputs = [
    [0, 0, 0],
    [1, 2, 3],
    [-3, 7, -11],
    [INT_MAX, 1, -1],
    [INT_MIN, -1, 1],
    [INT_MIN, INT_MIN, INT_MIN],
    [INT_MAX, INT_MAX, 0],
    [123456, -654321, 42],
    [0x55555555 | 0, 0x33333333, 0x0f0f0f0f],
  ];
  for (const layoutSeed of [1, 2, 3, 5, 8, 13, 21, 34, 99, 1000]) {
    const built = compile(src, { seed: 1, layoutSeed });
    const vm = await freshVm();
    const m = VaultModule.create(vm, built.module, built.seed, built.globalIndex);
    for (const [a, b, c] of inputs) {
      m.set("a", a).set("b", b).set("c", c);
      assert.equal(m.tick(), "ok", `layoutSeed=${layoutSeed} a=${a} b=${b} c=${c}`);
      assert.equal(
        m.get("w") | 0,
        ref(a, b, c),
        `layoutSeed=${layoutSeed} a=${a} b=${b} c=${c}: XOR MBA must match i32 arithmetic`,
      );
    }
  }
});

test("M32: MUL MBA substitution preserves i32 results (many layout seeds)", async () => {
  // M32 rewrites a seed-chosen subset of MUL into a sign-cancelling identity
  //   a*b == (-a)*(-b)   or   a*b == -(a*(-b))
  // (compiler-only, v6 unchanged). It must be exact for every i32 — including
  // INT_MIN, where -INT_MIN wraps back to INT_MIN but the products still agree
  // under Math.imul. We exercise several multiplies in one tick so a multi-op
  // stream gets substituted, and compare the real VM to JS Math.imul.
  const src = `
    let a: i32; let b: i32; let c: i32; let w: i32;
    export function tick(): void {
      w = a * b + b * c - a * c;
    }
  `;
  const ref = (a, b, c) => (Math.imul(a, b) + Math.imul(b, c) - Math.imul(a, c)) | 0;
  const INT_MIN = -2147483648,
    INT_MAX = 2147483647;
  const inputs = [
    [0, 0, 0],
    [1, 2, 3],
    [-3, 7, -11],
    [INT_MAX, 1, -1],
    [INT_MIN, -1, 1],
    [INT_MIN, INT_MIN, INT_MIN],
    [INT_MAX, INT_MAX, 2],
    [46341, -46341, 46340],
    [123456, -654321, 42],
    [65536, 65536, -65536],
    [-1, -1, -1],
  ];
  for (const layoutSeed of [1, 2, 3, 5, 8, 13, 21, 34, 99, 1000]) {
    const built = compile(src, { seed: 1, layoutSeed });
    const vm = await freshVm();
    const m = VaultModule.create(vm, built.module, built.seed, built.globalIndex);
    for (const [a, b, c] of inputs) {
      m.set("a", a).set("b", b).set("c", c);
      assert.equal(m.tick(), "ok", `layoutSeed=${layoutSeed} a=${a} b=${b} c=${c}`);
      assert.equal(
        m.get("w") | 0,
        ref(a, b, c),
        `layoutSeed=${layoutSeed} a=${a} b=${b} c=${c}: MUL MBA must match i32 arithmetic`,
      );
    }
  }
});

test("M34: DIV/MOD substitution preserves results AND the div-by-zero trap (many layout seeds)", async () => {
  // M34 rewrites a seed-chosen subset of DIV/MOD into trap-preserving hiding
  // sequences (compiler-only, v6 unchanged): divisor double-negate / MOD-wrapped
  // DIV; divisor-sign-flip / division-definition MOD. Every rewrite must (1) give
  // the exact truncated-i32 result including the INT_MIN/-1 wrap, and (2) trap
  // DivByZero at the same point when the divisor is 0. We verify both: non-zero
  // divisors against a JS truncated-division reference, and a zero divisor must
  // still trap "div-by-zero" (not silently compute).
  const src = `
    let a: i32; let b: i32; let q: i32; let r: i32;
    export function tick(): void {
      q = a / b;
      r = a % b;
    }
  `;
  const trunc = (x) => Math.trunc(x) | 0;
  const refDiv = (a, b) => (a === -2147483648 && b === -1 ? -2147483648 : trunc(a / b) | 0);
  const refMod = (a, b) => (a === -2147483648 && b === -1 ? 0 : (a - trunc(a / b) * b) | 0);
  const INT_MIN = -2147483648,
    INT_MAX = 2147483647;
  const nonzero = [
    [0, 1],
    [7, 2],
    [-7, 2],
    [7, -2],
    [-7, -2],
    [INT_MAX, 1],
    [INT_MIN, -1],
    [INT_MIN, 1],
    [INT_MIN, 2],
    [INT_MAX, INT_MIN],
    [INT_MIN, INT_MIN],
    [123456789, 1000],
    [-987654321, 7],
    [46341, -46341],
    [100, 3],
    [-100, 3],
  ];
  for (const layoutSeed of [1, 2, 3, 5, 8, 13, 21, 34, 99, 1000, 65537, 0x9e3779b9]) {
    const built = compile(src, { seed: 1, layoutSeed });
    const vm = await freshVm();
    const m = VaultModule.create(vm, built.module, built.seed, built.globalIndex);
    for (const [a, b] of nonzero) {
      m.set("a", a).set("b", b);
      assert.equal(m.tick(), "ok", `layoutSeed=${layoutSeed} a=${a} b=${b}`);
      assert.equal(
        m.get("q") | 0,
        refDiv(a, b),
        `layoutSeed=${layoutSeed} a=${a} b=${b}: DIV must match truncated i32`,
      );
      assert.equal(
        m.get("r") | 0,
        refMod(a, b),
        `layoutSeed=${layoutSeed} a=${a} b=${b}: MOD must match truncated i32`,
      );
    }
    // A zero divisor must STILL trap after the rewrite (trap timing preserved).
    const m2 = VaultModule.create(vm, built.module, built.seed, built.globalIndex);
    m2.set("a", 42).set("b", 0);
    assert.equal(
      m2.tick(),
      "div-by-zero",
      `layoutSeed=${layoutSeed}: a/0 must still trap div-by-zero`,
    );
  }
});

test("M33: dummy-op weaving preserves results in the real VM (many layout seeds)", async () => {
  // M33 weaves inert, net-zero snippets into the instruction stream at a
  // seed-chosen subset of boundaries (compiler-only, v6 unchanged). Each
  // snippet pushes its own operands, mangles them, and DROPs the result, so the
  // operand stack is left exactly as found — the program's observable behavior
  // must be identical to an unwoven build. We run a tick that mixes every op
  // family (arithmetic, bitwise, compare/branch, array store, a call) across
  // many layout seeds (each wiring up a different woven stream) and edge inputs,
  // and compare the real wasm VM to a JS reference. Because weaving runs BEFORE
  // the M28/M29/M30/M32 passes, this also exercises woven ops flowing through
  // the full substitution/splitting pipeline.
  const src = `
    let a: i32; let b: i32; let out: i32; let mem: i32[4];
    function mix(x: i32, y: i32): i32 {
      return (x * y) + (x ^ y) - (x > y ? x : y);
    }
    export function tick(): void {
      let t: i32 = mix(a, b);
      if ((a & 1) == 0) { t = t + (a | b); } else { t = t - (a - b); }
      mem[(a & 3)] = t;
      out = mem[(a & 3)] + (b << 2) - (a >>> 1);
    }
  `;
  const INT_MIN = -2147483648,
    INT_MAX = 2147483647;
  const ref = (a, b) => {
    const mix = (x, y) => (Math.imul(x, y) + (x ^ y) - (x > y ? x : y)) | 0;
    let t = mix(a, b);
    if ((a & 1) === 0) t = (t + (a | b)) | 0;
    else t = (t - (a - b)) | 0;
    const mem = [0, 0, 0, 0];
    mem[a & 3] = t | 0;
    return (mem[a & 3] + (b << 2) - (a >>> 1)) | 0;
  };
  const inputs = [
    [0, 0],
    [1, 2],
    [-3, 7],
    [INT_MAX, 1],
    [INT_MIN, -1],
    [INT_MIN, INT_MIN],
    [INT_MAX, INT_MAX],
    [46341, -46341],
    [123456, -654321],
    [-1, -1],
    [8, 3],
    [255, 256],
  ];
  for (const layoutSeed of [1, 2, 3, 5, 8, 13, 21, 34, 99, 1000, 65537, 0x9e3779b9]) {
    const built = compile(src, { seed: 1, layoutSeed });
    const vm = await freshVm();
    const m = VaultModule.create(vm, built.module, built.seed, built.globalIndex);
    for (const [a, b] of inputs) {
      m.set("a", a).set("b", b);
      assert.equal(m.tick(), "ok", `layoutSeed=${layoutSeed} a=${a} b=${b}`);
      assert.equal(
        m.get("out") | 0,
        ref(a, b),
        `layoutSeed=${layoutSeed} a=${a} b=${b}: weaving must not change results`,
      );
    }
  }
});

test("M30: constant arithmetic-splitting preserves literal values (many layout seeds)", async () => {
  // M30 rewrites a seed-chosen subset of immediates into two addends + a
  // combining op (k == k1^k2 / k1+k2 / k1-k2). Whatever subset a given
  // layout_seed splits, every literal the program uses must still evaluate to
  // its original value. Use a spread of literals incl. edges, and read each one
  // back through a global. (The splits also flow through the M28/M29
  // op-substitution pass, so this exercises the full stacked pipeline.)
  const src = `
    const A: i32 = 0x0badf00d;
    const B: i32 = -2147483648;
    const C: i32 = 2147483647;
    const D: i32 = 0;
    const E: i32 = -1;
    const F: i32 = 1013904223;
    let a: i32; let b: i32; let c: i32; let d: i32; let e: i32; let f: i32;
    export function tick(): void {
      a = A; b = B; c = C; d = D; e = E; f = F;
    }
  `;
  const want = {
    a: 0x0badf00d | 0,
    b: -2147483648,
    c: 2147483647,
    d: 0,
    e: -1,
    f: 1013904223,
  };
  for (const layoutSeed of [1, 2, 3, 5, 8, 13, 21, 34, 55, 99, 1000, 65537]) {
    const built = compile(src, { seed: 1, layoutSeed });
    const vm = await freshVm();
    const m = VaultModule.create(vm, built.module, built.seed, built.globalIndex);
    assert.equal(m.tick(), "ok", `layoutSeed=${layoutSeed} should run`);
    for (const [name, v] of Object.entries(want)) {
      assert.equal(m.get(name) | 0, v, `layoutSeed=${layoutSeed}: ${name} must be ${v}`);
    }
  }
});

test("while loop + compound assignment sum correctly (both generators)", async () => {
  // sum = n + (n-1) + ... + 1 via a while loop and `+=`/`-=`. The loop body
  // and its back-edge must survive control-flow flattening unchanged.
  const src = `
    let n: i32;
    let sum: i32;
    export function tick(): void {
      sum = 0;
      while (n > 0) {
        sum += n;
        n -= 1;
      }
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("n", 5).set("sum", 999);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("sum"), 15, `flatten=${flatten}: 5+4+3+2+1`);
    assert.equal(m.get("n"), 0, `flatten=${flatten}: loop drained n`);
  }
});

test("logical && || ! evaluate to 0/1 (both generators)", async () => {
  // Pure-operand logical ops lowered branch-free. Must yield exactly 0/1 and
  // match the truth tables whether flattened or straight-line.
  const src = `
    let a: i32;
    let b: i32;
    let andR: i32;
    let orR: i32;
    let notR: i32;
    export function tick(): void {
      andR = (a > 0) && (b > 0);
      orR = (a > 0) || (b > 0);
      notR = !(a > 0);
    }
  `;
  const cases = [
    // a, b -> and, or, not
    [5, 3, 1, 1, 0],
    [5, 0, 0, 1, 0],
    [0, 3, 0, 1, 1],
    [0, 0, 0, 0, 1],
    [-2, 4, 0, 1, 1], // a>0 is false for negatives
  ];
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    for (const [a, b, wAnd, wOr, wNot] of cases) {
      m.set("a", a).set("b", b);
      assert.equal(m.tick(), "ok");
      assert.equal(m.get("andR"), wAnd, `flatten=${flatten} a=${a} b=${b} &&`);
      assert.equal(m.get("orR"), wOr, `flatten=${flatten} a=${a} b=${b} ||`);
      assert.equal(m.get("notR"), wNot, `flatten=${flatten} a=${a} b=${b} !`);
    }
  }
});

test("a multi-op tick computes correctly", async () => {
  // dmg = max(atk - def, 1); hp = max(hp - dmg, 0)
  const src = `
    let hp: i32;
    let atk: i32;
    let def: i32;
    let dmg: i32;
    export function tick(): void {
      dmg = max(atk - def, 1);
      hp = max(hp - dmg, 0);
    }
  `;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex);

  m.set("hp", 100).set("atk", 30).set("def", 12);
  m.tick();
  assert.equal(m.get("dmg"), 18);
  assert.equal(m.get("hp"), 82);

  // defense higher than attack -> chip damage of 1
  m.set("def", 50);
  m.tick();
  assert.equal(m.get("dmg"), 1);
  assert.equal(m.get("hp"), 81);
});

// --- M6: user-defined functions (real CALL/RET frames) ---

test("user function call with args + return (both codegens)", async () => {
  const src = `
    let hp: i32;
    let atk: i32;
    let def: i32;
    function dmg(a: i32, d: i32): i32 {
      let raw: i32 = a - d;
      return max(raw, 1);
    }
    export function tick(): void {
      hp = max(hp - dmg(atk, def), 0);
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("hp", 100).set("atk", 30).set("def", 12);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("hp"), 82, `100 - max(30-12,1)=82 (flatten=${flatten})`);
    // chip damage when defense exceeds attack
    m.set("def", 99);
    assert.equal(m.tick(), "ok");
    assert.equal(m.get("hp"), 81, `82 - max(30-99,1)=81 (flatten=${flatten})`);
  }
});

test("local variables are frame-scoped and don't collide across calls", async () => {
  // Two functions each use a local named `t`; nested calls must not clobber.
  const src = `
    let out: i32;
    function square(x: i32): i32 { let t: i32 = x * x; return t; }
    function sumsq(a: i32, b: i32): i32 {
      let t: i32 = square(a) + square(b);
      return t;
    }
    export function tick(): void { out = sumsq(3, 4); }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("out"), 25, `3*3 + 4*4 = 25 (flatten=${flatten})`);
  }
});

test("recursion runs in the real VM (factorial, both codegens)", async () => {
  const src = `
    let out: i32;
    function fact(n: i32): i32 {
      if (n <= 1) { return 1; }
      return n * fact(n - 1);
    }
    export function tick(): void { out = fact(6); }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("out"), 720, `6! = 720 (flatten=${flatten})`);
  }
});

test("for-loop desugars and runs (both codegens)", async () => {
  const src = `
    let total: i32;
    export function tick(): void {
      total = 0;
      for (let i: i32 = 0; i < 5; i = i + 1) {
        total = total + i;
      }
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("total"), 10, `0+1+2+3+4 = 10 (flatten=${flatten})`);
  }
});

test("mutual-ish forward reference: a function may call one declared later", async () => {
  const src = `
    let out: i32;
    function a(x: i32): i32 { return b(x) + 1; }
    function b(x: i32): i32 { return x * 2; }
    export function tick(): void { out = a(10); }
  `;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex);
  assert.equal(m.tick(), "ok");
  assert.equal(m.get("out"), 21, "b(10)=20, a=21");
});

test("tick() may use its own locals (both codegens)", async () => {
  const src = `
    let hp: i32;
    export function tick(): void {
      let before: i32 = hp;
      let step: i32 = 7;
      hp = before - step;
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("hp", 50);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("hp"), 43, `50-7 (flatten=${flatten})`);
  }
});

test("deep runaway recursion traps with call-overflow (not a host crash)", async () => {
  const src = `
    let out: i32;
    function loop(n: i32): i32 { return loop(n + 1); }
    export function tick(): void { out = loop(0); }
  `;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex);
  assert.equal(m.tick(), "call-overflow");
});

test("bitwise ops run in the real VM, matching JS semantics (both codegens)", async () => {
  // Covers & | ^ << >> >>> including the arithmetic/logical shift distinction
  // on a negative operand, which is the whole reason >> and >>> are separate.
  const src = `
    let a: i32;
    let rAnd: i32;
    let rOr: i32;
    let rXor: i32;
    let rShl: i32;
    let rShr: i32;
    let rUshr: i32;
    export function tick(): void {
      rAnd  = a & 0xFF;
      rOr   = a | 0x100;
      rXor  = a ^ 0x0F;
      rShl  = a << 3;
      rShr  = a >> 4;
      rUshr = a >>> 4;
    }
  `;
  const A = -1000003 | 0;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("a", A);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("rAnd"), A & 0xff, `& (flatten=${flatten})`);
    assert.equal(m.get("rOr"), A | 0x100 | 0, `| (flatten=${flatten})`);
    assert.equal(m.get("rXor"), (A ^ 0x0f) | 0, `^ (flatten=${flatten})`);
    assert.equal(m.get("rShl"), (A << 3) | 0, `<< (flatten=${flatten})`);
    assert.equal(m.get("rShr"), A >> 4, `>> arithmetic (flatten=${flatten})`);
    assert.equal(m.get("rUshr"), (A >>> 4) | 0, `>>> logical (flatten=${flatten})`);
  }
});

test("const folding: a const expression inlines, uses no slot (both codegens)", async () => {
  const src = `
    const W: i32 = 320;
    const MASK: i32 = 0xFF;
    const PACKED: i32 = (1 << 4) | (W >>> 6);  // 16 | 5 = 21
    let out: i32;
    let masked: i32;
    let src: i32;
    export function tick(): void {
      out = PACKED;
      masked = src & MASK;
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex, globals } = compile(src, { flatten });
    // Consts take no runtime slot: only the three `let`s are globals.
    assert.deepEqual(globals, ["out", "masked", "src"], `no const slots (flatten=${flatten})`);
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("src", 0x1234);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("out"), (1 << 4) | (320 >>> 6), `folded const (flatten=${flatten})`);
    assert.equal(m.get("masked"), 0x1234 & 0xff, `const used at runtime (flatten=${flatten})`);
  }
});

test("void function called as a statement runs in the real VM (both codegens)", async () => {
  const src = `
    let a: i32;
    let b: i32;
    function bump(): void {
      a = a + 10;
      b = b + 1;
    }
    export function tick(): void {
      bump();
      bump();
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("a", 0).set("b", 0);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("a"), 20, `two void calls accumulate (flatten=${flatten})`);
    assert.equal(m.get("b"), 2, `stack stays balanced via DROP (flatten=${flatten})`);
  }
});

test("ternary ?: evaluates the chosen arm in the real VM (both codegens)", async () => {
  const src = `
    let a: i32;
    let b: i32;
    let mx: i32;
    let ab: i32;
    export function tick(): void {
      mx = a > b ? a : b;        // max
      ab = a < 0 ? 0 - a : a;    // abs
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    for (const [av, bv] of [
      [5, 3],
      [3, 5],
      [-7, 0],
    ]) {
      m.set("a", av).set("b", bv);
      assert.equal(m.tick(), "ok", `flatten=${flatten}`);
      assert.equal(m.get("mx"), Math.max(av, bv), `max(${av},${bv}) flatten=${flatten}`);
      assert.equal(m.get("ab"), Math.abs(av), `abs(${av}) flatten=${flatten}`);
    }
  }
});

test("switch/case dispatches with default, in the real VM (both codegens)", async () => {
  const src = `
    let x: i32;
    let out: i32;
    export function tick(): void {
      switch (x) {
        case 0: out = 100; break;
        case 1: out = 200; break;
        case 2: out = 300; break;
        default: out = 999;
      }
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    for (const [xv, want] of [
      [0, 100],
      [1, 200],
      [2, 300],
      [7, 999],
      [-1, 999],
    ]) {
      m.set("x", xv);
      assert.equal(m.tick(), "ok", `flatten=${flatten}`);
      assert.equal(m.get("out"), want, `switch(${xv}) flatten=${flatten}`);
    }
  }
});

test("switch whose cases end in `return` runs correctly in the real VM (both codegens)", async () => {
  // A case may terminate with `return` instead of `break`; the function returns
  // from the chosen arm. (Regression: a returning case was previously rejected
  // at compile time.)
  const src = `
    let x: i32;
    let out: i32;
    function pick(k: i32): i32 {
      switch (k) {
        case 0: return 11;
        case 1: return 22;
        case 2: return 33;
        default: return -1;
      }
    }
    export function tick(): void { out = pick(x); }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    for (const [xv, want] of [
      [0, 11],
      [1, 22],
      [2, 33],
      [5, -1],
      [-9, -1],
    ]) {
      m.set("x", xv);
      assert.equal(m.tick(), "ok", `flatten=${flatten}`);
      assert.equal(m.get("out"), want, `pick(${xv}) flatten=${flatten}`);
    }
  }
});

test("break and continue control the loop, in the real VM (both codegens)", async () => {
  // Sum the even i in [0,20) but stop before any i >= 14:
  //   0 + 2 + 4 + 6 + 8 + 10 + 12 = 42
  const src = `
    let sum: i32;
    export function tick(): void {
      sum = 0;
      for (let i: i32 = 0; i < 20; i = i + 1) {
        if (i % 2 != 0) { continue; }  // continue must still run the update
        if (i >= 14) { break; }
        sum = sum + i;
      }
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("sum"), 42, `break/continue (flatten=${flatten})`);
  }
});

test("while + continue does not skip the loop's own update, in the real VM", async () => {
  // A while whose body does its own increment before `continue`: proves the
  // while `continue` target (re-test cond) is correct and doesn't dead-loop.
  const src = `
    let count: i32;
    export function tick(): void {
      count = 0;
      let i: i32 = 0;
      while (i < 10) {
        i = i + 1;
        if (i % 2 == 0) { continue; }  // count only odds
        count = count + 1;
      }
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("count"), 5, `odds in 1..10 (flatten=${flatten})`);
  }
});

test("2-D array row-major indexing runs in the real VM (both codegens)", async () => {
  const src = `
    let grid: i32[3][4];
    let sum: i32;
    let corner: i32;
    export function tick(): void {
      for (let r: i32 = 0; r < 3; r = r + 1) {
        for (let c: i32 = 0; c < 4; c = c + 1) {
          grid[r][c] = r * 10 + c;
        }
      }
      sum = 0;
      for (let r2: i32 = 0; r2 < 3; r2 = r2 + 1) {
        for (let c2: i32 = 0; c2 < 4; c2 = c2 + 1) {
          sum = sum + grid[r2][c2];
        }
      }
      corner = grid[2][3];
    }
  `;
  let want = 0;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) want += r * 10 + c;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex, globals } = compile(src, { flatten });
    assert.equal(globals.length, 14, `12 cells + 2 scalars (flatten=${flatten})`);
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("sum"), want, `sum (flatten=${flatten})`);
    assert.equal(m.get("corner"), 23, `grid[2][3] (flatten=${flatten})`);
    // Row-major: grid[1][2] is flat index 1*4+2 = 6.
    assert.equal(m.get("grid[6]"), 12, `grid[1][2]==grid[6] (flatten=${flatten})`);
  }
});

// --- M13: inc/dec, do-while, ~ (bitwise NOT), char literals, enum groups ----

test("increment/decrement statements run in the real VM (both codegens)", async () => {
  const src = `
    let n: i32;
    let a: i32[3];
    export function tick(): void {
      n++;        // n += 1
      ++n;        // n += 1
      n--;        // n -= 1
      a[0]++;     // array element inc
      a[1]--;     // array element dec
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("n", 10);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("n"), 11, `n: +1 +1 -1 (flatten=${flatten})`);
    assert.equal(m.get("a[0]"), 1, `a[0]++ (flatten=${flatten})`);
    assert.equal(m.get("a[1]"), -1, `a[1]-- (flatten=${flatten})`);
  }
});

test("do-while runs the body once even when the guard is false (both codegens)", async () => {
  const src = `
    let count: i32;
    let iters: i32;
    export function tick(): void {
      iters = 0;
      // Guard is immediately false, but a do-while still runs the body once.
      do {
        count = count + 1;
        iters = iters + 1;
      } while (iters < 0);
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("count"), 1, `body ran exactly once (flatten=${flatten})`);
  }
});

test("do-while loops with break/continue, in the real VM (both codegens)", async () => {
  // Sum i for i in 1..=10 but skip multiples of 3 and stop once sum would pass 30.
  const src = `
    let sum: i32;
    export function tick(): void {
      let i: i32 = 0;
      sum = 0;
      do {
        i = i + 1;
        if (i % 3 == 0) { continue; }  // skip 3,6,9
        if (sum + i > 30) { break; }
        sum = sum + i;
      } while (i < 10);
    }
  `;
  // 1+2+4+5+7+8 = 27; next non-skipped is 10 -> 27+10=37 > 30 -> break. sum=27.
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("sum"), 27, `do-while break/continue (flatten=${flatten})`);
  }
});

test("bitwise NOT ~x matches JS semantics in the real VM (both codegens)", async () => {
  const src = `
    let x: i32;
    let y: i32;
    export function tick(): void { y = ~x; }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    for (const xv of [0, 1, -1, 255, -256, 0x7fffffff, -2147483648]) {
      m.set("x", xv);
      assert.equal(m.tick(), "ok", `flatten=${flatten}`);
      assert.equal(m.get("y"), ~xv | 0, `~${xv} (flatten=${flatten})`);
    }
  }
});

test("char literals and enum members fold to their i32 values in the VM (both codegens)", async () => {
  const src = `
    enum Tile { Empty, Wall = 10, Goal }   // 0, 10, 11
    let kind: i32;
    let glyph: i32;
    let goal: i32;
    export function tick(): void {
      kind = Tile.Wall;      // 10
      glyph = 'A';           // 65
      goal = Tile.Goal;      // 11 (auto-increment after 10)
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("kind"), 10, `Tile.Wall (flatten=${flatten})`);
    assert.equal(m.get("glyph"), 65, `'A' (flatten=${flatten})`);
    assert.equal(m.get("goal"), 11, `Tile.Goal auto-inc (flatten=${flatten})`);
  }
});

// --- M14: for-of, labeled break/continue, switch fall-through, local const,
//          type-assertion erasure, abs/sign/clamp built-ins -------------------

test("for-of iterates an array's elements in order, in the real VM (both codegens)", async () => {
  const src = `
    let board: i32[5];
    let sum: i32;
    let last: i32;
    export function tick(): void {
      sum = 0;
      for (const x of board) {
        sum = sum + x;
        last = x;
      }
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    // board = [3, 1, 4, 1, 5]; sum=14, last=5.
    m.set("board[0]", 3)
      .set("board[1]", 1)
      .set("board[2]", 4)
      .set("board[3]", 1)
      .set("board[4]", 5);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("sum"), 14, `for-of sum (flatten=${flatten})`);
    assert.equal(m.get("last"), 5, `for-of visits last element (flatten=${flatten})`);
  }
});

test("for-of element is a by-value copy (writing it does not change the array)", async () => {
  const src = `
    let board: i32[3];
    export function tick(): void {
      for (let x of board) {
        x = x + 100;   // local copy, must not touch board
      }
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("board[0]", 1).set("board[1]", 2).set("board[2]", 3);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("board[0]"), 1, `unchanged (flatten=${flatten})`);
    assert.equal(m.get("board[2]"), 3, `unchanged (flatten=${flatten})`);
  }
});

test("labeled break escapes the OUTER loop, in the real VM (both codegens)", async () => {
  // Find the first cell equal to 7 in a 3x3 grid; break out of BOTH loops.
  // Record how many cells were visited (proving the outer loop stopped early).
  const src = `
    let grid: i32[9];
    let found: i32;
    let visited: i32;
    export function tick(): void {
      found = -1;
      visited = 0;
      outer: for (let r: i32 = 0; r < 3; r++) {
        for (let c: i32 = 0; c < 3; c++) {
          visited = visited + 1;
          if (grid[r * 3 + c] == 7) { found = r * 3 + c; break outer; }
        }
      }
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    // Put a 7 at flat index 4 (r=1,c=1). Should visit 5 cells then stop.
    m.set("grid[4]", 7);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("found"), 4, `found index (flatten=${flatten})`);
    assert.equal(m.get("visited"), 5, `outer loop stopped early (flatten=${flatten})`);
  }
});

test("labeled continue skips to the OUTER loop's next iteration (both codegens)", async () => {
  // For each row, count only cells before the first negative, then continue to
  // the next row. `continue outer` must jump to the outer for's update.
  const src = `
    let grid: i32[9];
    let count: i32;
    export function tick(): void {
      count = 0;
      outer: for (let r: i32 = 0; r < 3; r++) {
        for (let c: i32 = 0; c < 3; c++) {
          if (grid[r * 3 + c] < 0) { continue outer; }
          count = count + 1;
        }
      }
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    // Row 0: [1,1,1] -> +3. Row 1: [1,-1,1] -> +1 then continue. Row 2: [-1,..] -> +0.
    m.set("grid[0]", 1).set("grid[1]", 1).set("grid[2]", 1);
    m.set("grid[3]", 1).set("grid[4]", -1).set("grid[5]", 1);
    m.set("grid[6]", -1).set("grid[7]", 1).set("grid[8]", 1);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("count"), 4, `3 + 1 + 0 (flatten=${flatten})`);
  }
});

test("switch empty-case fall-through selects the shared body (both codegens)", async () => {
  const src = `
    let s: i32;
    let out: i32;
    export function tick(): void {
      switch (s) {
        case 0:
        case 1: out = 100; break;
        case 2: out = 200; break;
        default: out = -1;
      }
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const check = async (sVal, want) => {
      const vm = await freshVm();
      const m = VaultModule.create(vm, module, seed, globalIndex);
      m.set("s", sVal);
      assert.equal(m.tick(), "ok", `flatten=${flatten} s=${sVal}`);
      assert.equal(m.get("out"), want, `s=${sVal} (flatten=${flatten})`);
    };
    await check(0, 100); // case 0 falls through into case 1's body
    await check(1, 100);
    await check(2, 200);
    await check(9, -1); // default
  }
});

test("local const holds its value in the real VM (both codegens)", async () => {
  const src = `
    let x: i32;
    export function tick(): void {
      const step: i32 = 7;
      x = x + step;
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("x", 10);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("x"), 17, `x + const step (flatten=${flatten})`);
  }
});

test("abs/sign/clamp compute correctly in the real VM (both codegens)", async () => {
  const src = `
    let a: i32;
    let s: i32;
    let c: i32;
    export function tick(): void {
      a = abs(a);
      s = sign(s);
      c = clamp(c, 0, 10);
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const run = async (av, sv, cv, wantA, wantS, wantC) => {
      const vm = await freshVm();
      const m = VaultModule.create(vm, module, seed, globalIndex);
      m.set("a", av).set("s", sv).set("c", cv);
      assert.equal(m.tick(), "ok", `flatten=${flatten}`);
      assert.equal(m.get("a"), wantA, `abs(${av}) (flatten=${flatten})`);
      assert.equal(m.get("s"), wantS, `sign(${sv}) (flatten=${flatten})`);
      assert.equal(m.get("c"), wantC, `clamp(${cv}) (flatten=${flatten})`);
    };
    await run(-5, -3, 99, 5, -1, 10);
    await run(8, 0, -4, 8, 0, 0);
    await run(0, 42, 5, 0, 1, 5);
  }
});

test("type assertions `as`/`satisfies`/`!` are erased at runtime (both codegens)", async () => {
  const src = `
    let x: i32;
    export function tick(): void {
      x = ((x & 0xFF) as i32) + ((x >> 8) satisfies i32);
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("x", 0x1234);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    // (0x1234 & 0xFF) + (0x1234 >> 8) = 0x34 + 0x12 = 70.
    assert.equal(m.get("x"), 0x34 + 0x12, `assertions erased (flatten=${flatten})`);
  }
});

// --- M15: ** (const fold), min3/max3, literal coverage ---------------------

test("`**` folds to a constant and runs in the real VM (both codegens)", async () => {
  const src = `
    const K2: i32 = 2 ** 10;   // 1024, folded at compile time (no runtime op)
    const K3: i32 = 3 ** 4;    // 81
    let a: i32;
    let b: i32;
    export function tick(): void {
      a = K2;
      b = K3;
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex, globals } = compile(src, { flatten });
    // K2/K3 are consts -> no runtime slot; only a and b are globals.
    assert.deepEqual(globals, ["a", "b"], `consts use no slot (flatten=${flatten})`);
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("a"), 1024, `2**10 (flatten=${flatten})`);
    assert.equal(m.get("b"), 81, `3**4 (flatten=${flatten})`);
  }
});

test("min3/max3 compute the 3-way min/max in the real VM (both codegens)", async () => {
  const src = `
    let lo: i32;
    let hi: i32;
    let a: i32;
    let b: i32;
    let c: i32;
    export function tick(): void {
      lo = min3(a, b, c);
      hi = max3(a, b, c);
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const run = async (a, b, c, wantLo, wantHi) => {
      const vm = await freshVm();
      const m = VaultModule.create(vm, module, seed, globalIndex);
      m.set("a", a).set("b", b).set("c", c);
      assert.equal(m.tick(), "ok", `flatten=${flatten}`);
      assert.equal(m.get("lo"), wantLo, `min3(${a},${b},${c}) (flatten=${flatten})`);
      assert.equal(m.get("hi"), wantHi, `max3(${a},${b},${c}) (flatten=${flatten})`);
    };
    await run(3, 1, 2, 1, 3);
    await run(-5, 10, 0, -5, 10);
    await run(7, 7, 7, 7, 7);
  }
});

test("binary/octal/hex literals and separators evaluate correctly in the VM", async () => {
  const src = `
    const BIN: i32 = 0b1010_0101;   // 165
    const OCT: i32 = 0o177;         // 127
    const HEX: i32 = 0xFF_FF;       // 65535
    const DEC: i32 = 1_000;         // 1000
    let out: i32;
    export function tick(): void {
      out = BIN + OCT + HEX + DEC;
    }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `flatten=${flatten}`);
    assert.equal(m.get("out"), 165 + 127 + 65535 + 1000, `literal sum (flatten=${flatten})`);
  }
});

// --- M16: semantic correctness (short-circuit, lazy ?:, bounds, eval order) --

// Compile once per codegen, then run each case on a fresh VM instance.
async function eachCodegen(src, fn, compileOpts = {}) {
  // `compileOpts` is merged into every compile() here; `flatten` is still varied.
  // A step-budget-sensitive boundary test (e.g. the DRAW_CAP cap) can pass
  // { weave: false, layoutSeed: <pin> } so its per-tick step count is not at the
  // mercy of a random seed's obfuscation overhead (weave/MBA inflate steps).
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { ...compileOpts, flatten });
    const fresh = async (init = {}) => {
      const vm = await freshVm();
      const m = VaultModule.create(vm, module, seed, globalIndex);
      for (const [k, v] of Object.entries(init)) m.set(k, v);
      return m;
    };
    await fn(fresh, `flatten=${flatten}`);
  }
}

test("M16: && / || short-circuit a trapping right operand (both codegens)", async () => {
  const src = `
    let board: i32[5];
    let x: i32;
    let i: i32;
    let divHit: i32;
    let idxHit: i32;
    let orHit: i32;
    export function tick(): void {
      divHit = 0; idxHit = 0; orHit = 0;
      if (x != 0 && 100 / x > 2) { divHit = 1; }
      if (i < 5 && board[i] == 7) { idxHit = 1; }
      if (x == 0 || 100 / x < 50) { orHit = 1; }
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    // x = 0 and i = 5: the right operands would divide by zero / read past the
    // array — TS never evaluates them, and neither may the VM.
    let m = await fresh({ x: 0, i: 5 });
    assert.equal(m.tick(), "ok", `no trap when short-circuited (${tag})`);
    assert.equal(m.get("divHit"), 0, tag);
    assert.equal(m.get("idxHit"), 0, tag);
    assert.equal(m.get("orHit"), 1, `|| decided by the left (${tag})`);
    // Left operands true / false: the right operands now run and decide.
    m = await fresh({ x: 10, i: 2, "board[2]": 7 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("divHit"), 1, `100/10 > 2 (${tag})`);
    assert.equal(m.get("idxHit"), 1, `board[2] == 7 (${tag})`);
    assert.equal(m.get("orHit"), 1, `100/10 < 50 (${tag})`);
    m = await fresh({ x: 1, i: 2 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("orHit"), 0, `100/1 < 50 is false (${tag})`);
  });
});

test("M16: && / || skip a side-effecting call (both codegens)", async () => {
  const src = `
    let calls: i32;
    let ok: i32;
    let a: i32;
    let o: i32;
    function bump(): i32 { calls = calls + 1; return 1; }
    export function tick(): void {
      calls = 0;
      a = ok == 1 && bump() == 1;
      o = ok == 1 || bump() == 1;
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    // ok = 0: && skips bump(), || runs it  -> 1 call.
    let m = await fresh({ ok: 0 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("calls"), 1, `ok=0 (${tag})`);
    assert.equal(m.get("a"), 0, tag);
    assert.equal(m.get("o"), 1, tag);
    // ok = 1: && runs bump(), || skips it  -> 1 call.
    m = await fresh({ ok: 1 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("calls"), 1, `ok=1 (${tag})`);
    assert.equal(m.get("a"), 1, tag);
    assert.equal(m.get("o"), 1, tag);
  });
});

test("M16: ?: evaluates only the selected arm (both codegens)", async () => {
  const src = `
    let x: i32;
    let q: i32;
    let log: i32;
    let r: i32;
    function left(): i32 { log = log * 10 + 1; return 11; }
    function right(): i32 { log = log * 10 + 2; return 22; }
    export function tick(): void {
      q = x != 0 ? 100 / x : -1;
      log = 0;
      r = x > 0 ? left() : right();
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    let m = await fresh({ x: 0 });
    assert.equal(m.tick(), "ok", `no div-by-zero in the unselected arm (${tag})`);
    assert.equal(m.get("q"), -1, tag);
    assert.equal(m.get("r"), 22, tag);
    assert.equal(m.get("log"), 2, `only right() ran (${tag})`);
    m = await fresh({ x: 4 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("q"), 25, tag);
    assert.equal(m.get("r"), 11, tag);
    assert.equal(m.get("log"), 1, `only left() ran (${tag})`);
  });
});

test("M16: a dynamic out-of-range subscript traps instead of reaching the next slot", async () => {
  const src = `
    let board: i32[5];
    let secret: i32;
    let g: i32[2][3];
    let i: i32;
    let r: i32;
    let c: i32;
    let v: i32;
    let mode: i32;
    export function tick(): void {
      if (mode == 0) { v = board[i]; }
      if (mode == 1) { board[i] = 99; }
      if (mode == 2) { g[r][c] = 42; }
      if (mode == 3) { v = g[r][c]; }
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    // board[5] is exactly where `secret` lives: it must trap, not alias it.
    let m = await fresh({ mode: 0, i: 5, secret: 777 });
    assert.equal(m.tick(), "bad-global", `read board[5] (${tag})`);
    m = await fresh({ mode: 1, i: 5, secret: 777 });
    assert.equal(m.tick(), "bad-global", `write board[5] (${tag})`);
    assert.equal(m.get("secret"), 777, `secret untouched (${tag})`);
    m = await fresh({ mode: 1, i: -1 });
    assert.equal(m.tick(), "bad-global", `negative index (${tag})`);
    // g[0][3]: flat offset 3 is inside the array, but column 3 is not.
    m = await fresh({ mode: 2, r: 0, c: 3 });
    assert.equal(m.tick(), "bad-global", `column overflow (${tag})`);
    assert.equal(m.get("g[3]"), 0, `row 1 untouched (${tag})`);
    m = await fresh({ mode: 3, r: 2, c: 0 });
    assert.equal(m.tick(), "bad-global", `row overflow (${tag})`);
    // In range still works, at both ends of each dimension.
    m = await fresh({ mode: 2, r: 1, c: 2 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("g[5]"), 42, `g[1][2] is flat 5 (${tag})`);
    m = await fresh({ mode: 0, i: 4, "board[4]": 8 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("v"), 8, tag);
  });
});

test("M16: a short-circuit guard in a loop condition stops at the array end", async () => {
  // The classic scan: without short-circuiting, the final test reads board[5].
  const src = `
    let board: i32[5];
    let n: i32;
    export function tick(): void {
      n = 0;
      while (n < 5 && board[n] != 0) { n++; }
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    const full = Object.fromEntries([0, 1, 2, 3, 4].map((k) => [`board[${k}]`, 1]));
    let m = await fresh(full);
    assert.equal(m.tick(), "ok", `full board: no trap (${tag})`);
    assert.equal(m.get("n"), 5, tag);
    m = await fresh({ ...full, "board[3]": 0 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("n"), 3, `stops at the first 0 (${tag})`);
  });
});

test("M16: an element store evaluates its subscript first and exactly once", async () => {
  const src = `
    let board: i32[5];
    let log: i32;
    let calls: i32;
    let i: i32;
    let k: i32;
    function f(): i32 { log = log * 10 + 1; calls = calls + 1; return 2; }
    function g(): i32 { log = log * 10 + 2; return 7; }
    function moveI(): i32 { i = 4; return 5; }
    export function tick(): void {
      log = 0; calls = 0;
      board[f()] = g();                 // f before g, as in TS
      board[f()] += 1;                  // f once
      board[f()]++;                     // f once
      i = 1;
      board[i] = moveI();               // i is read before moveI() changes it
      for (k = 0; k < 2; board[f()] += 10) { k++; }   // index temp in a for update
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    const m = await fresh();
    assert.equal(m.tick(), "ok", tag);
    // log: f g (store) f (+=) f (++) f f (for update, 2 iterations).
    assert.equal(m.get("log"), 121111, `evaluation order (${tag})`);
    assert.equal(m.get("calls"), 5, `f() runs once per store (${tag})`);
    assert.equal(m.get("board[2]"), 7 + 1 + 1 + 20, tag);
    assert.equal(m.get("board[1]"), 5, `stored at the old i (${tag})`);
    assert.equal(m.get("board[4]"), 0, tag);
  });
});

// --- M17/M18: differential fuzzing (reference interpreter vs real VM) -------

import { Reference } from "../../compiler/fuzz/reference.js";
import { generate as genProgram, tsParseRejects } from "../../compiler/fuzz/generate.js";
import { differential } from "../../compiler/fuzz/differential.js";

// A small, DETERMINISTIC slice of the fuzzer runs in CI: fixed seeds, so it is
// fast and reproducible. The full sweep (thousands of seeds) is run by hand via
// `node packages/compiler/fuzz/run.mjs`. Each seed is a random in-subset
// program — scoping, user functions, switch shapes, risky && / || / ?: and
// element stores; we assert the plain-reading reference interpreter and the
// real bytecode VM agree tick-by-tick on state, traps and draws, on BOTH
// codegens, recovering after each trap as the host does. This is what found
// the M16/M17 semantic bugs (short-circuit, lazy ?:, bounds, element-store
// order).
test("differential fuzz: reference interpreter == VM over fixed seeds (both codegens)", async () => {
  const SEEDS = 120;
  const TICKS = 60;
  let ran = 0;
  let ticks = 0;
  let traps = 0;
  for (let s = 1; s <= SEEDS; s++) {
    const src = genProgram(s);
    // Skip a program TS itself cannot parse (a TS grammar ambiguity the
    // generator can stumble into, not a compiler concern).
    if (tsParseRejects(src)) continue;
    try {
      new Reference(src);
    } catch {
      continue; // outside what the reference models
    }

    for (const flatten of [true, false]) {
      // flattenChunk varies per seed (M21): chain merging at every setting.
      // hashSeed varies per seed (M43-B) and is given to the reference too, so
      // the keyed hash() finalizer is fuzzed and both engines use the same key.
      const hashSeed = 0x51ed + s;
      let compiled;
      try {
        compiled = compile(src, {
          seed: 0x1234 + s,
          hashSeed,
          flatten,
          flattenChunk: 1 + (s % 6),
        });
      } catch (e) {
        // A generated program whose assembled code exceeds the u16 jump-target
        // limit (65535 bytes) is a HARD, documented constraint, not a miscompile
        // (assembler.js Pass 1) — the obfuscation passes, FUSE emit included, only
        // ADD bytes. Skip it like fuzz/run.mjs does; a real game is nowhere near.
        if (/code too large for u16 jump targets/.test(e.message)) continue;
        throw e;
      }
      const { module, seed, globalIndex } = compiled;
      const makeVm = () => freshVm().then((v) => VaultModule.create(v, module, seed, globalIndex));
      const r = await differential(src, makeVm, { ticks: TICKS, seed: s, hashSeed });
      assert.ok(r.ok, r.ok ? "" : `seed ${s} flatten=${flatten} tick ${r.tick}: ${r.msg}`);
      ran++;
      ticks += r.ticks;
      traps += r.traps;
    }
  }
  assert.ok(ran >= 2 * 100, `expected most of ${SEEDS} seeds to run, got ${ran / 2}`);
  // Recovery after a trap keeps each run going: nearly every tick is compared.
  assert.ok(ticks >= ran * TICKS * 0.9, `expected ~${ran * TICKS} ticks compared, got ${ticks}`);
  // Depth (M20): most compared ticks must complete ("ok"), so evolving state
  // and draw output are checked — not merely that both engines trapped at
  // tick entry. On this slice the pre-M20 generator completes 28.9% (so this
  // check fails on it); the safe/risky split completes ~77%.
  const okTicks = ticks - traps;
  assert.ok(
    okTicks >= ticks * 0.5,
    `expected most compared ticks to complete, got ${okTicks}/${ticks} ok`,
  );
});

// M31 shrink guard: the slice above proves the generator still produces runnable
// programs (the "ok" floor). This one proves it still produces programs that
// reach the ERROR paths — if a generator change quietly made every divisor
// `| 1` and every subscript in-range, the differential check would keep passing
// while silently covering nothing but the happy path. We require the two trap
// kinds the differential path actually compares (div-by-zero and bad-global;
// step-limit is "too long to compare", draw/call/stack overflows are covered by
// the targeted Rust + e2e trap tests) to each fire across the fixed window.
test("M31: the fuzz generator still exercises the trap paths (shrink guard)", async () => {
  const SEEDS = 120;
  const TICKS = 60;
  /** @type {Record<string, number>} */
  const trapTotals = Object.create(null);
  let ran = 0;
  for (let s = 1; s <= SEEDS; s++) {
    const src = genProgram(s);
    if (tsParseRejects(src)) continue;
    try {
      new Reference(src);
    } catch {
      continue;
    }
    for (const flatten of [true, false]) {
      const hashSeed = 0x51ed + s;
      let compiled;
      try {
        compiled = compile(src, {
          seed: 0x1234 + s,
          hashSeed,
          flatten,
          flattenChunk: 1 + (s % 6),
        });
      } catch (e) {
        // u16 jump-target limit (65535 bytes): a hard constraint, not a
        // miscompile — skip like fuzz/run.mjs and the differential slice above.
        if (/code too large for u16 jump targets/.test(e.message)) continue;
        throw e;
      }
      const { module, seed, globalIndex } = compiled;
      const makeVm = () => freshVm().then((v) => VaultModule.create(v, module, seed, globalIndex));
      const r = await differential(src, makeVm, { ticks: TICKS, seed: s, hashSeed });
      assert.ok(r.ok, r.ok ? "" : `seed ${s} flatten=${flatten} tick ${r.tick}: ${r.msg}`);
      for (const [name, n] of Object.entries(r.trapCounts)) {
        trapTotals[name] = (trapTotals[name] || 0) + n;
      }
      ran++;
    }
  }
  assert.ok(ran >= 2 * 100, `expected most of ${SEEDS} seeds to run, got ${ran / 2}`);
  // Each required trap kind must be hit a meaningful number of times, not just
  // once (so a single lucky seed can't mask a shrink). The real counts on this
  // window are in the thousands; 20 is a comfortable, stable floor.
  for (const kind of ["div-by-zero", "bad-global"]) {
    const n = trapTotals[kind] || 0;
    assert.ok(
      n >= 20,
      `generator must keep exercising ${kind} (got ${n}); trap tally: ${JSON.stringify(trapTotals)}`,
    );
  }
});

test("M17: an element store's subscript is checked before a trapping value (both codegens)", async () => {
  // Regression for the M17 fix: `g[1][e] = 50 / c` with e out of range and
  // c = 0 must report the SUBSCRIPT's trap (bad-global), because TS evaluates
  // the LHS subscript before the RHS. Before the fix the VM emitted the value
  // first and reported div-by-zero.
  const src = `
    let e: i32;
    let c: i32;
    let g: i32[2][3];
    export function tick(): void { g[1][e] = 50 / c; }
  `;
  for (const flatten of [true, false]) {
    const { module, seed, globalIndex } = compile(src, { flatten });
    const vm = await freshVm().then((v) => VaultModule.create(v, module, seed, globalIndex));
    vm.set("e", 9).set("c", 0);
    assert.equal(vm.tick(), "bad-global", `subscript trap wins (flatten=${flatten})`);
  }
});

// --- M18: TS block scoping + switch ergonomics (run, both codegens) ---------

test("M18: a block local shadows a global without touching it (both codegens)", async () => {
  // Pre-M18 a block's `let x` was a function-wide local, so `x` after the block
  // still read the local (8) instead of the global (1); a loop's `let i` leaked
  // the same way into a same-named outer local.
  const src = `
    let x: i32;
    let y: i32;
    let s: i32;
    let f: i32;
    export function tick(): void {
      { let x: i32 = 5; x = x + 2; y = x; }
      x = x + 1;
      let t: i32 = 10;
      { let t: i32 = 20; s = t; }
      s = s + t;
      let i: i32 = 100;
      for (let i: i32 = 0; i < 3; i++) { f += i; }
      f = f + i;
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    const m = await fresh();
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("y"), 7, `inner x (${tag})`);
    assert.equal(m.get("x"), 1, `global x untouched by the block (${tag})`);
    assert.equal(m.get("s"), 30, `inner t then outer t (${tag})`);
    assert.equal(m.get("f"), 103, `0+1+2, then the outer i (${tag})`);
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("x"), 2, tag);
    assert.equal(m.get("f"), 206, tag);
  });
});

test("M18: loop variables are reused by sibling loops and shadowed by nested ones (both codegens)", async () => {
  const src = `
    let s: i32;
    let o: i32;
    export function tick(): void {
      s = 0;
      for (let i: i32 = 0; i < 3; i++) { s += i; }
      for (let i: i32 = 0; i < 2; i++) {
        for (let i: i32 = 10; i < 12; i++) { s += i; }
        s += 100;
      }
      o = 0;
      for (let i: i32 = 0; i < 3; i++) { let k: i32 = i * 2; o = o * 10 + k; }
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    const m = await fresh();
    assert.equal(m.tick(), "ok", tag);
    // 0+1+2, then twice (10+11) + 100: the inner i never disturbs the outer one.
    assert.equal(m.get("s"), 3 + 2 * 21 + 200, tag);
    assert.equal(m.get("o"), 24, `k is fresh each iteration: 0, 2, 4 (${tag})`);
  });
});

test("M18: switch — case braces, continue ending a case, break from a nested if (both codegens)", async () => {
  const src = `
    let y: i32;
    let o: i32;
    export function tick(): void {
      o = 0;
      for (let i: i32 = 0; i < 5; i++) {
        switch (i) {
          case 0: { let t: i32 = 1; o += t; break; }
          case 1: if (y > 0) { break; } o += 10; break;
          case 2: o += 100; continue;
          case 3: { const t: i32 = 5; o += t * 10000; continue; }
          default: o += 7;
        }
        o += 1000;
      }
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    // continue skips the `o += 1000` for i = 2, 3; break only leaves the switch.
    let m = await fresh({ y: 0 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("o"), 1 + 10 + 100 + 50000 + 7 + 3000, tag);
    // y > 0: the nested break exits the switch (not the loop) and skips `o += 10`.
    m = await fresh({ y: 1 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("o"), 1 + 100 + 50000 + 7 + 3000, tag);
  });
});

test("M18: a param shadows a global; return from inside a switch inside a loop (both codegens)", async () => {
  const src = `
    let a: i32;
    let r: i32;
    let q: i32;
    function find(a: i32): i32 {
      for (let i: i32 = 0; i < 10; i++) {
        switch (i) {
          case 3: if (a == 3) { return i * 10; } break;
          default: if (i == a) { return i; }
        }
      }
      return -1;
    }
    export function tick(): void {
      r = find(a);
      q = find(3) + a;
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    for (const [a, r] of [
      [0, 0],
      [5, 5],
      [3, 30],
      [12, -1],
    ]) {
      const m = await fresh({ a });
      assert.equal(m.tick(), "ok", tag);
      assert.equal(m.get("r"), r, `find(${a}) (${tag})`);
      assert.equal(m.get("q"), 30 + a, `the param did not overwrite global a (${tag})`);
    }
  });
});

// --- M19: early return in tick(), comma updates, parenthesized targets -------

test("M19: `return;` in tick() ends the tick normally — no trap, earlier writes and draws kept (both codegens)", async () => {
  // Found by the M19 fuzzer: tick()'s `return;` compiled to RET, but the entry
  // has no call frame, so every early return trapped bad-frame (the whole tick
  // was lost). It now ends the tick exactly as falling off the end does.
  const src = `
    let a: i32;
    let b: i32;
    let c: i32;
    export function tick(): void {
      let t: i32 = a * 2;
      b = t;
      clear(7);
      for (let i: i32 = 0; i < 10; i++) {
        if (i == a) { return; }
        c += 1;
      }
      b = -1;
      rect(1, 2, 3, 4, 5);
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    let m = await fresh({ a: 3 });
    assert.equal(m.tick(), "ok", `early return is not a trap (${tag})`);
    assert.equal(m.get("b"), 6, `write before the return kept (${tag})`);
    assert.equal(m.get("c"), 3, `loop ran until the return (${tag})`);
    assert.deepEqual(
      Array.from(m.drawCommands()),
      [1, 7],
      `only the draw before the return (${tag})`,
    );
    m = await fresh({ a: 20 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("b"), -1, `no return: ran to the end (${tag})`);
    assert.equal(m.get("c"), 10, tag);
    assert.deepEqual(Array.from(m.drawCommands()), [1, 7, 2, 1, 2, 3, 4, 5], tag);
  });
});

test("M19: comma-separated for updates and parenthesized targets run in TS order (both codegens)", async () => {
  const src = `
    let n: i32;
    let s: i32;
    let arr: i32[4];
    export function tick(): void {
      n = 0; s = 0;
      for (let i: i32 = 0, j: i32 = 10; i < j; i++, j--) { n++; s += j - i; }
      (arr[n & 3]) = 7;
      (arr[1])++;
      (s) += 1000;
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    const m = await fresh();
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("n"), 5, `i and j meet after 5 steps (${tag})`);
    assert.equal(m.get("s"), 10 + 8 + 6 + 4 + 2 + 1000, tag);
    assert.equal(m.get("arr[1]"), 8, `arr[5 & 3] = 7, then ++ (${tag})`);
  });
});

test("M19: a call that writes state runs before pure parts that read it (both codegens)", async () => {
  // Found by the M19 fuzzer. Both shapes were lowered with a PURE part
  // evaluated before a call that precedes it in the source:
  //   - `arr[bump() & 3] = e`: the value `e` was read before the subscript's
  //     call ran `e++` (the index was only hoisted when the value could trap);
  //   - `bump() > 0 ? 7 : e`: branch-free `?:` read `e` before the condition.
  const src = `
    let e: i32;
    let arr: i32[4];
    let r: i32;
    let q: i32;
    function bump(): i32 { e = e + 1; return e; }
    export function tick(): void {
      arr[bump() & 3] = e;
      r = bump() > 100 ? 7 : e;
      q = bump() > 0 && e > 0;
    }
  `;
  await eachCodegen(src, async (fresh, tag) => {
    const m = await fresh({ e: 0 });
    assert.equal(m.tick(), "ok", tag);
    assert.equal(m.get("arr[1]"), 1, `subscript call first: arr[1] = new e (${tag})`);
    assert.equal(m.get("r"), 2, `condition call first: the arm reads new e (${tag})`);
    assert.equal(m.get("q"), 1, tag);
    assert.equal(m.get("e"), 3, tag);
  });
});

// --- M20: fuzzer depth — the per-tick draw cap, modelled exactly -------------

test("M20: a tick may emit exactly DRAW_CAP draw words; one more traps draw-overflow (VM and reference, both codegens)", async () => {
  // Found once the M20 fuzzer let programs survive long enough to draw a lot:
  // the VM caps one tick's draw buffer at 65536 words (vm.rs DRAW_CAP; each
  // command is its tag plus its arguments), which the reference did not model.
  // rect() is 6 words and clear() 2: 2730 x 4 + 2 rects + 2 clears =
  // 65532 + 4 = 65536 words exactly. Few, large commands in a small loop body
  // keep the flattened codegen (one dispatch per statement) under STEP_LIMIT.
  //
  // This test is about the DRAW_CAP boundary, which is orthogonal to the
  // obfuscation layers' per-tick STEP cost. Weaving (M33) and the MBA
  // substitutions (M28/29/32/34) are seeded, so on an unlucky random seed the
  // extra ops in this 2730-iteration loop body can push the tick over
  // STEP_LIMIT (observed as an intermittent CI failure). Pin weave off, the
  // layout seed, the split depth AND the FLATTEN SEED so the cap boundary is
  // fully deterministic — the flattener's dispatcher shape varies the per-tick
  // step count, and with flattenSeed left random an unlucky value (e.g. 42, 777)
  // overran STEP_LIMIT while most completed, so a random flattenSeed made this
  // test flaky run-to-run. flattenSeed:7 completes flatten=true at ~500k steps
  // (~half the 1M budget). The cap semantics under test are unaffected.
  const src = `
    let n: i32;
    export function tick(): void {
      for (let i: i32 = 0; i < 2730; i++) {
        rect(i, 1, 2, 3, 4); rect(i, 5, 6, 7, 8); rect(i, 9, 1, 2, 3); rect(i, 4, 5, 6, 7);
      }
      rect(0, 0, 0, 0, 0); rect(1, 1, 1, 1, 1); clear(1); clear(2);
      n += 1;
      if (n > 1) { clear(9); }
    }
  `;
  await eachCodegen(
    src,
    async (fresh, tag) => {
      const m = await fresh({ n: 0 });
      assert.equal(m.tick(), "ok", `exactly at the cap is fine (${tag})`);
      assert.equal(m.drawCommands().length, 65536, tag);
      assert.equal(m.get("n"), 1, tag);
      assert.equal(m.tick(), "draw-overflow", `one command past the cap traps (${tag})`);
      assert.equal(m.get("n"), 1, `a trapped tick commits nothing (${tag})`);
    },
    { weave: false, layoutSeed: 0x2730d4a7, splitDepth: 0, flattenSeed: 7 },
  );
  const ref = new Reference(src);
  assert.equal(ref.tick(), "ok", "reference: at the cap");
  assert.equal(ref.drawCommands().length, 65536);
  assert.equal(ref.tick(), "draw-overflow", "reference: past the cap");
  assert.deepEqual(ref.snapshot(), [1], "reference rolls back the trapped tick");
});

// --- M21: cheaper dispatcher (binary search + chain merging) -----------------

test("M21: a tick too long for the pre-M21 flattener now completes, same result (chain merging)", async () => {
  // The old flattener gave every statement its own block and tested arms in a
  // linear chain, so a long straight run cost ~O(n^2) steps. This tick is sized
  // so the one-statement-per-block shape (flattenChunk: 1) overruns STEP_LIMIT,
  // while the default (merged blocks + binary-search dispatch) finishes — and
  // the two agree wherever both finish.
  // Body width (30) sized so chunk-1 overruns STEP_LIMIT while the default
  // dispatcher finishes with margin. Weaving (M33) is pinned OFF and constant-
  // splitting is pinned to the single-level M30 shape (splitDepth: 0): both add
  // an orthogonal, seed-varying per-iteration cost that would make this step-
  // budget boundary flaky (multi-level splitting — M44-D — expands i++/bound
  // literals into deeper trees, which also shifts the whole per-build RNG
  // stream). The invariant under test (chunk-1 overruns vs. default completes) is
  // about the flattener, not the weave or the split depth; their own correctness
  // is covered elsewhere. A single-level split still runs so the dispatcher sees
  // realistic per-iteration work.
  const src = `
    let s: i32;
    export function tick(): void {
      for (let i: i32 = 0; i < 550; i++) {
        ${"s += i; ".repeat(30)}
      }
    }
  `;
  const mk = async (opts) => {
    const { module, seed, globalIndex } = compile(src, {
      seed: 1,
      layoutSeed: 1,
      flattenSeed: 5,
      weave: false,
      splitDepth: 0,
      ...opts,
    });
    const vm = await freshVm();
    return VaultModule.create(vm, module, seed, globalIndex);
  };
  const thin = await mk({ flattenChunk: 1 });
  assert.equal(thin.tick(), "step-limit", "one statement per block overruns the step budget");
  const def = await mk({});
  assert.equal(def.tick(), "ok", "the default flattener completes the same tick");
  // Same computation: sum over the loop of (30 * i) for i in [0,550).
  let expected = 0;
  for (let i = 0; i < 550; i++) expected = (expected + Math.imul(30, i)) | 0;
  assert.equal(def.get("s"), expected, "result matches the reference computation");
});

test("M21: every chunk setting computes the same result (branch- and loop-heavy, both codegens)", async () => {
  const src = `
    let a: i32;
    let b: i32;
    let acc: i32;
    export function tick(): void {
      a = 3; b = 0; acc = 0;
      for (let i: i32 = 0; i < 12; i++) {
        if (i > 6) { b += i; } else { b -= 1; }
        acc = acc + a * i - b;
        a = (a + i) & 255;
      }
      while (a > 0) { acc ^= a; a -= 1; }
    }
  `;
  // A straight-line build is the ground truth; flattening at any chunk matches.
  const ref = await (async () => {
    const { module, seed, globalIndex } = compile(src, { seed: 1, layoutSeed: 1, flatten: false });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok");
    return { acc: m.get("acc"), a: m.get("a"), b: m.get("b") };
  })();
  for (const flattenChunk of [1, 2, 3, 5, 8]) {
    const { module, seed, globalIndex } = compile(src, {
      seed: 1,
      layoutSeed: 1,
      flattenSeed: 9,
      flattenChunk,
    });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `chunk ${flattenChunk}`);
    assert.equal(m.get("acc"), ref.acc, `chunk ${flattenChunk}: acc`);
    assert.equal(m.get("a"), ref.a, `chunk ${flattenChunk}: a`);
    assert.equal(m.get("b"), ref.b, `chunk ${flattenChunk}: b`);
  }
});

// --- M22: peephole (constant folding + redundancy removal) ------------------

test("M22: a peephole-heavy tick computes the same result (both codegens, every chunk)", async () => {
  // Dense in exactly what the peephole targets: `~x` (NEG;SUB 1), branch-free
  // `&&`/`||`/`?:` (emitBool NOT;NOT over comparisons), and `+0`/`*1`/`&-1`
  // identities. The optimized stream must observably equal the unoptimized one.
  const src = `
    let a: i32; let b: i32; let c: i32; let acc: i32;
    export function tick(): void {
      acc = 0; a = 4; b = 7; c = 2;
      for (let i: i32 = 0; i < 16; i++) {
        acc += (a < b && b > c) ? ~i : (i & 7);
        acc += ((a <= b) && (c < b)) + ((a > c) || (b < c));
        acc = (acc + 0) * 1;
        acc ^= (i & -1) + ((a < b) && (b < 100) ? i : -i);
        a = (a + 1) & 63;
      }
    }
  `;
  // Straight-line is the ground truth; every flattened chunk must match it.
  const ref = await (async () => {
    const { module, seed, globalIndex } = compile(src, { seed: 2, layoutSeed: 2, flatten: false });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok");
    return m.get("acc");
  })();
  for (const flattenChunk of [1, 2, 3, 5, 8]) {
    const { module, seed, globalIndex } = compile(src, {
      seed: 2,
      layoutSeed: 2,
      flattenSeed: 11,
      flattenChunk,
    });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "ok", `chunk ${flattenChunk}`);
    assert.equal(m.get("acc"), ref, `chunk ${flattenChunk}: acc`);
  }
});

test("M22: a literal division by zero still traps (fold must not evaluate /0)", async () => {
  // `5 / 0` reaches the bytecode as PUSHI 5; PUSHI 0; DIV (the frontend does not
  // fold a statement-level /0). The peephole leaves it alone (b == 0), so the VM
  // traps div-by-zero exactly as before — the value is never silently folded.
  const src = `
    let out: i32;
    export function tick(): void {
      out = 5 / 0;
    }
  `;
  for (const flatten of [false, true]) {
    const { module, seed, globalIndex } = compile(src, { seed: 3, layoutSeed: 3, flatten });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    assert.equal(m.tick(), "div-by-zero", `flatten=${flatten}`);
  }
});

// --- M23: runtime robustness & observability --------------------------------

test("M23: every trap code has structured info and a sane recoverable flag", () => {
  // TRAP_INFO must cover exactly the TRAP map, and each record be well-formed.
  const infoNames = TRAP_INFO.map((t) => t.name).sort();
  const trapNames = Object.values(TRAP).sort();
  assert.deepEqual(infoNames, trapNames, "TRAP_INFO covers exactly the TRAP map");

  // Load/corruption traps can't be fixed by rebuilding the same module.
  for (const name of [
    "bad-magic",
    "bad-version",
    "truncated",
    "bad-const",
    "bad-digest",
    "bad-jump",
    "unknown-opcode",
    "bad-frame",
    "no-module",
  ]) {
    assert.equal(classifyTrap(name).recoverable, false, `${name} must be non-recoverable`);
  }
  // Per-tick logic overruns can: a fresh VM reseeded from a clean state can continue.
  for (const name of [
    "step-limit",
    "div-by-zero",
    "bad-global",
    "draw-overflow",
    "call-overflow",
    "stack-overflow",
    "stack-underflow",
  ]) {
    const info = classifyTrap(name);
    assert.equal(info.recoverable, true, `${name} must be recoverable`);
    assert.equal(info.kind, "logic", `${name} kind`);
    assert.ok(info.message.length > 0, `${name} has a message`);
  }
  assert.equal(classifyTrap("bad-magic").kind, "load");
  assert.equal(classifyTrap("no-module").kind, "host");
});

test("M23: classifyTrap handles an unknown/synthetic name without throwing", () => {
  const info = classifyTrap("trap-99");
  assert.equal(info.kind, "unknown");
  assert.equal(info.recoverable, false);
  assert.equal(info.code, null);
  assert.ok(info.message.includes("trap-99"));
});

test("M23: a runaway tick is classified recoverable and VaultModule counts ticks/traps", async () => {
  const src = `
    let n: i32;
    export function tick(): void {
      let i: i32 = 0;
      while (i >= 0) { i += 1; }   // never terminates -> STEP_LIMIT
      n = i;
    }
  `;
  const { module, seed, globalIndex } = compile(src, { seed: 7, flatten: false });
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex);
  assert.equal(m.ticks, 0);
  const r = m.tick();
  assert.equal(r, "step-limit");
  assert.equal(classifyTrap(r).recoverable, true, "step-limit is recoverable");
  assert.equal(m.ticks, 0, "a trapped tick does not count as a successful tick");
  assert.equal(m.trapCount, 1);
  assert.equal(m.lastTrap, "step-limit");
});

test("M23: a recoverable trap really recovers — a fresh instance from the same bytes ticks ok", async () => {
  // `out = 100 / z`: with z=0 it traps div-by-zero; a fresh VM reseeded with a
  // nonzero z computes cleanly. That is exactly what recover() does internally.
  const src = `
    let z: i32;
    let out: i32;
    export function tick(): void {
      out = 100 / z;
    }
  `;
  const { module, seed, globalIndex } = compile(src, { seed: 8, flatten: true });
  const vm = await freshVm();

  const bad = VaultModule.create(vm, module, seed, globalIndex);
  bad.set("z", 0);
  const r = bad.tick();
  assert.equal(r, "div-by-zero");
  assert.equal(classifyTrap(r).recoverable, true);

  // "recover": rebuild from the same bytes (reruns d(), zeroed state), reseed.
  const good = VaultModule.create(vm, module, seed, globalIndex);
  good.set("z", 5);
  assert.equal(good.tick(), "ok");
  assert.equal(good.get("out"), 20);
  assert.equal(good.ticks, 1);
  assert.equal(good.trapCount, 0);
});

// --- M36: runtime-trap source maps (pc -> {line, col}) --------------------
//
// The compiler emits a pc->source table (compile().srcMap). When it is handed
// to VaultModule.create(), a trap's faulting pc (read from the VM's `j()`
// export) resolves to the `.ts2` position that was executing. These assert the
// end-to-end path through the REAL wasm VM, plus the pure resolver semantics.

test("M36: a div-by-zero trap resolves to its .ts2 source line via j() + srcMap", async () => {
  // Division on line 5 (line 1 is the leading newline of the template).
  const src = `
    let a: i32;
    let b: i32;
    export function tick(): void {
      a = a / b;
    }
  `;
  const { module, seed, globalIndex, srcMap } = compile(src, { seed: 0x3131 });
  assert.ok(srcMap.length > 0, "compile() must emit a srcMap");

  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex, 0, srcMap);

  // Before any trap: nothing resolved.
  assert.equal(m.lastTrapPc, -1, "no faulting pc before a trap");
  assert.equal(m.lastTrapPos, null, "no position before a trap");
  assert.equal(m.lastTrapLine, -1, "no line before a trap");

  m.set("a", 10).set("b", 0);
  assert.equal(m.tick(), "div-by-zero", "b=0 traps");

  assert.ok(m.lastTrapPc >= 0, "the faulting pc was captured from j()");
  assert.ok(m.lastTrapPos, "the pc mapped to a source position");
  assert.equal(m.lastTrapLine, 5, "the division is on line 5");
  assert.ok(m.lastTrapPos.col >= 1, "column is 1-based");
});

test("M36: without a srcMap, a trap still captures the pc but resolves no position", async () => {
  const src = `
    let a: i32;
    let b: i32;
    export function tick(): void { a = a / b; }
  `;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();
  // No srcMap passed (legacy 5-arg call) — the pc is still read from j().
  const m = VaultModule.create(vm, module, seed, globalIndex);
  m.set("a", 1).set("b", 0);
  assert.equal(m.tick(), "div-by-zero");
  assert.ok(m.lastTrapPc >= 0, "pc captured even with no table");
  assert.equal(m.lastTrapPos, null, "no table => no position");
  assert.equal(m.lastTrapLine, -1, "no table => line -1");
});

test("M36: resolveSrc() is an upper-bound search over the pc table", async () => {
  // Build a module just to get a VaultModule instance; the resolver is pure and
  // uses the table handed to create(), not the VM.
  const src = `let x: i32;\nexport function tick(): void { x = x + 1; }`;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();
  const table = [
    { pc: 0, line: 2, col: 1 },
    { pc: 4, line: 3, col: 5 },
    { pc: 9, line: 7, col: 2 },
  ];
  const m = VaultModule.create(vm, module, seed, globalIndex, 0, table);

  assert.equal(m.resolveSrc(-1), null, "negative pc resolves to nothing");
  assert.deepEqual(m.resolveSrc(0), { line: 2, col: 1 }, "exact first entry");
  assert.deepEqual(m.resolveSrc(3), { line: 2, col: 1 }, "between entries takes the lower span");
  assert.deepEqual(m.resolveSrc(4), { line: 3, col: 5 }, "exact middle entry");
  assert.deepEqual(m.resolveSrc(8), { line: 3, col: 5 }, "just below the next entry");
  assert.deepEqual(m.resolveSrc(9), { line: 7, col: 2 }, "exact last entry");
  assert.deepEqual(m.resolveSrc(999), { line: 7, col: 2 }, "past the end takes the last span");
});

test("M36: an out-of-range array write (bad-global) maps to its source line", async () => {
  // A dynamic subscript past the array bounds traps bad-global; it should map to
  // the assignment's line. The store is on line 5.
  const src = `
    let data: i32[4];
    let idx: i32;
    export function tick(): void {
      data[idx] = 7;
    }
  `;
  const { module, seed, globalIndex, srcMap } = compile(src, { seed: 0x42, flatten: false });
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex, 0, srcMap);
  m.set("idx", 99); // way out of [0,4)
  assert.equal(m.tick(), "bad-global", "out-of-range subscript traps");
  assert.ok(m.lastTrapPos, "bad-global resolved a position");
  assert.equal(m.lastTrapLine, 5, "the store is on line 5");
});

// --- M37: trap source frames (dev-only source text + formatTrapFrame) -------
//
// M36 resolves a trap to {line, col}. M37 lets the DEV build attach the source
// LINE TEXT (the Vite plugin does this; the runtime never fabricates it), and
// adds formatTrapFrame() to render a header + `at file:line:col` + a code frame
// (line + caret), the runtime analogue of the M35 compile-error overlay. A
// production position has no `text`, so no frame and no source is ever shown.

test("M37: formatTrapFrame renders a header, an at-line, and a code frame when text is present", () => {
  // No position: header only.
  assert.equal(formatTrapFrame("div-by-zero", null), "[ts2vault] runtime trap: div-by-zero");

  // Position with no text (a production position): header + at-line, no frame.
  assert.equal(
    formatTrapFrame("div-by-zero", { line: 5, col: 14 }, { file: "game.ts2" }),
    "[ts2vault] runtime trap: div-by-zero\n  at game.ts2:5:14",
  );

  // Position WITH text (a dev position): full frame with a caret under col 14.
  const frame = formatTrapFrame(
    "div-by-zero",
    { line: 5, col: 14, text: "  return speed / divisor;" },
    { file: "game.ts2" },
  );
  const expected = [
    "[ts2vault] runtime trap: div-by-zero",
    "  at game.ts2:5:14",
    "",
    "  5 |   return speed / divisor;",
    "    |              ^",
  ].join("\n");
  assert.equal(frame, expected);
  // The caret sits col-1 spaces into the source area (under the 14th column).
  const caretRow = frame.split("\n")[4];
  assert.equal(caretRow.indexOf("^"), "  5 | ".length + (14 - 1), "caret aligns to column 14");

  // Default file placeholder when none is given.
  assert.match(formatTrapFrame("step-limit", { line: 1, col: 1 }), /at <ts2>:1:1/);
});

test("M37: resolveSrc passes through the dev source text; create() handles a table with text", async () => {
  const src = `let x: i32;\nexport function tick(): void { x = x + 1; }`;
  const { module, seed, globalIndex } = compile(src);
  const vm = await freshVm();
  // A dev-style table: entries carry `text` (as the plugin attaches in dev).
  const table = [
    { pc: 0, line: 2, col: 1, text: "line two source" },
    { pc: 4, line: 3, col: 5, text: "    line three source" },
  ];
  const m = VaultModule.create(vm, module, seed, globalIndex, 0, table);
  assert.deepEqual(
    m.resolveSrc(0),
    { line: 2, col: 1, text: "line two source" },
    "resolveSrc includes text when the entry has it",
  );
  assert.deepEqual(
    m.resolveSrc(7),
    { line: 3, col: 5, text: "    line three source" },
    "upper-bound search still works and carries text",
  );
  // An entry without text resolves to {line, col} only (no text key).
  const table2 = [{ pc: 0, line: 9, col: 2 }];
  const m2 = VaultModule.create(await freshVm(), module, seed, globalIndex, 0, table2);
  assert.deepEqual(m2.resolveSrc(5), { line: 9, col: 2 }, "no text key when the entry lacks text");
});

test("M37: a real div-by-zero trap frames to its .ts2 source line when the dev table carries text", async () => {
  // Division on line 5. Compile, then simulate the dev plugin by attaching each
  // srcMap entry's source line — exactly what @ts2vault/vite does in serve mode.
  const src = `
    let a: i32;
    let b: i32;
    export function tick(): void {
      a = a / b;
    }
  `;
  const { module, seed, globalIndex, srcMap } = compile(src, { seed: 0x3131 });
  const lines = src.split("\n");
  const devSrcMap = srcMap.map((e) => ({ ...e, text: lines[e.line - 1] }));

  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex, 0, devSrcMap);
  m.set("a", 10).set("b", 0);
  assert.equal(m.tick(), "div-by-zero");

  const pos = m.lastTrapPos;
  assert.ok(pos, "a position resolved");
  assert.equal(pos.line, 5, "division is on line 5");
  assert.equal(typeof pos.text, "string", "the dev table's text came through resolveSrc");
  assert.match(pos.text, /a \/ b/, "the framed line is the division statement");

  const frame = formatTrapFrame(m.lastTrap, pos, { file: "game.ts2" });
  assert.match(frame, /^\[ts2vault\] runtime trap: div-by-zero/, "frame header");
  assert.match(frame, /at game\.ts2:5:\d+/, "frame at-line");
  assert.ok(frame.includes(pos.text), "frame includes the source line");
  assert.ok(frame.includes("^"), "frame has a caret");
});

// --- M38: per-tick step count + loop-body weave suppression ------------------
//
// The VM exposes the number of interpreter steps the last tick ran via the
// optional `k()` export; VaultModule surfaces it as `lastTickSteps`. M38 also
// weaves loop bodies more sparsely, so a hot loop's step cost no longer carries
// the full per-iteration weave tax. These assert both through the REAL wasm VM.

test("M38: lastTickSteps reports the VM's per-tick step count", async () => {
  // A fixed-trip loop: the step count is deterministic for a given build, > the
  // trip count (each iteration is several ops), and 0 before the first tick.
  const src = `
    let acc: i32;
    let n: i32;
    export function tick(): void {
      acc = 0;
      for (let i = 0; i < n; i = i + 1) { acc = acc + i; }
    }
  `;
  const { module, seed, globalIndex } = compile(src, { seed: 0x5151 });
  const vm = await freshVm();
  const m = VaultModule.create(vm, module, seed, globalIndex);
  assert.equal(m.lastTickSteps, 0, "no steps before the first tick");
  m.set("n", 20);
  assert.equal(m.tick(), "ok");
  assert.ok(m.lastTickSteps > 20, `a 20-trip loop runs many ops: ${m.lastTickSteps}`);
  // Deterministic: the same build + inputs runs the same number of steps.
  const steps1 = m.lastTickSteps;
  const vm2 = await freshVm();
  const m2 = VaultModule.create(vm2, module, seed, globalIndex);
  m2.set("n", 20);
  m2.tick();
  assert.equal(m2.lastTickSteps, steps1, "step count is deterministic for a build");
});

test("M38: weaving a hot loop costs far fewer steps than a uniform weave rate would", async () => {
  // Compare, on the REAL VM, the per-tick step count of a hot loop built with
  // weaving ON vs OFF. Because M38 weaves loop bodies at rate/8, the ON build's
  // overhead over the OFF build must be SMALL relative to the loop's own cost —
  // nothing like the ~50-80% inflation a uniform rate produced in the bench.
  const src = `
    let acc: i32;
    let n: i32;
    export function tick(): void {
      acc = 0;
      for (let i = 0; i < n; i = i + 1) { acc = acc + i * 2 - 1; }
    }
  `;
  // Average over a few seeds so per-seed weave randomness doesn't swing it.
  let onTotal = 0;
  let offTotal = 0;
  for (let s = 0; s < 6; s++) {
    const seed = 0x3000 + s;
    const common = { seed, layoutSeed: seed ^ 0x9e3779b9, flattenSeed: seed ^ 0x85ebca6b };
    const on = compile(src, { ...common, weave: true });
    const off = compile(src, { ...common, weave: false });
    const vmOn = await freshVm();
    const mOn = VaultModule.create(vmOn, on.module, on.seed, on.globalIndex);
    mOn.set("n", 60);
    assert.equal(mOn.tick(), "ok");
    const vmOff = await freshVm();
    const mOff = VaultModule.create(vmOff, off.module, off.seed, off.globalIndex);
    mOff.set("n", 60);
    assert.equal(mOff.tick(), "ok");
    onTotal += mOn.lastTickSteps;
    offTotal += mOff.lastTickSteps;
  }
  const overhead = (onTotal - offTotal) / offTotal;
  // With loop-body weaving divided by 8, the hot-loop overhead stays modest.
  // (Measured ~5-10%; assert < 25% for slack against seed variation.)
  assert.ok(
    overhead < 0.25,
    `loop-body weave overhead should be small, got ${(overhead * 100).toFixed(1)}% ` +
      `(on=${onTotal} off=${offTotal})`,
  );
});

// --- Recipes: the non-game examples/recipes/ must keep working in the real VM.
// These read the SHIPPED .ts2 files (not copies), so a break in a recipe fails
// CI. The recipe READMEs document these exact numbers.

const RECIPE_DIR = resolve(here, "../../../examples/recipes");

test("recipe license-check: valid accepted, expired/forged/over-tier denied", async () => {
  const src = await readFile(resolve(RECIPE_DIR, "license-check/license.ts2"), "utf8");
  const { module, seed, globalIndex, nonce } = compile(src, { seed: 7 });
  const vm = await freshVm();
  const check = (inputs) => {
    const m = VaultModule.create(vm, module, seed, globalIndex, nonce);
    for (const [k, v] of Object.entries(inputs)) m.set(k, v);
    assert.equal(m.tick(), "ok");
    return { ok: m.get("ok"), tier: m.get("tier"), allowed: m.get("allowed") };
  };
  // Reproduce license.ts2's mix() to forge a valid key (i32-wrapping math).
  const mix = (a, b, c) => {
    let h = 0x5bd1e995 | 0;
    h = Math.imul(h ^ a, 0x9e3779b1 | 0);
    h = ((h << 13) | (h >>> 19)) ^ b;
    h = Math.imul(h, 0x85ebca77 | 0) ^ c;
    h = h ^ (h >>> 16);
    return h & 0xffff;
  };
  const key0 = (2 << 14) | 0x0001; // pro tier
  const key1 = 0;
  const key2 = 1000; // expiry day 1000
  const key3 = mix(key0, key1, key2);
  const pro = { key0, key1, key2, key3 };
  assert.deepEqual(check({ ...pro, today: 500, wantFeature: 1 << 2 }), {
    ok: 1,
    tier: 2,
    allowed: 1,
  });
  assert.deepEqual(check({ ...pro, today: 2000, wantFeature: 1 << 2 }), {
    ok: 0,
    tier: 0,
    allowed: 0,
  });
  assert.equal(
    check({ ...pro, key3: (key3 + 1) & 0xffff, today: 500, wantFeature: 1 }).ok,
    0,
    "a forged checksum is rejected",
  );
});

test("recipe quiz-grading: streak bonus, speed bonus, and misses score as documented", async () => {
  const src = await readFile(resolve(RECIPE_DIR, "quiz-grading/quiz.ts2"), "utf8");
  const { module, seed, globalIndex, nonce } = compile(src, { seed: 3 });
  const vm = await freshVm();
  const KEY = [2, 0, 3, 1, 1, 2, 0, 3];
  const grade = (answers, elapsed) => {
    const m = VaultModule.create(vm, module, seed, globalIndex, nonce);
    for (let i = 0; i < 8; i++) m.set(`answers[${i}]`, answers[i]);
    m.set("elapsed", elapsed);
    assert.equal(m.tick(), "ok");
    return { correct: m.get("correct"), score: m.get("score"), perfect: m.get("perfect") };
  };
  // 8*100 + streak (1+..+8)*10 = 360 + fast bonus 250.
  assert.deepEqual(grade(KEY, 20), { correct: 8, score: 800 + 360 + 250, perfect: 1 });
  // Perfect but slow: no speed bonus.
  assert.deepEqual(grade(KEY, 60), { correct: 8, score: 800 + 360, perfect: 1 });
  // One wrong at index 4: 7*100 + (100 + 60) = 860, not perfect.
  const miss = KEY.slice();
  miss[4] = (miss[4] + 1) % 4;
  assert.deepEqual(grade(miss, 20), { correct: 7, score: 700 + 160, perfect: 0 });
});

test("recipe secret-code: correct unlocks, wrong/short fail, lockout, plaintext absent", async () => {
  const src = await readFile(resolve(RECIPE_DIR, "secret-code/code.ts2"), "utf8");
  const { module, seed, globalIndex, nonce } = compile(src, { seed: 5 });
  const vm = await freshVm();
  const SECRET = "OPEN-SESAME";
  const attempt = (m, text) => {
    for (let i = 0; i < 16; i++) m.set(`buf[${i}]`, i < text.length ? text.charCodeAt(i) : 0);
    m.set("len", text.length).set("submit", 1);
    assert.equal(m.tick(), "ok");
    return { ok: m.get("ok"), tries: m.get("tries"), locked: m.get("locked") };
  };
  const fresh = () => VaultModule.create(vm, module, seed, globalIndex, nonce).set("tries", 3);

  assert.deepEqual(attempt(fresh(), SECRET), { ok: 1, tries: 3, locked: 0 }, "correct unlocks");
  assert.deepEqual(
    attempt(fresh(), "OPEN-SESAMX"),
    { ok: 0, tries: 2, locked: 0 },
    "wrong code burns a try",
  );
  assert.deepEqual(attempt(fresh(), "OPEN"), { ok: 0, tries: 2, locked: 0 }, "short cannot match");

  const m = fresh();
  attempt(m, "nope-nope-1");
  attempt(m, "nope-nope-2");
  assert.deepEqual(attempt(m, "nope-nope-3"), { ok: 0, tries: 0, locked: 1 }, "three misses lock");
  assert.deepEqual(attempt(m, SECRET), { ok: 0, tries: 0, locked: 1 }, "locked ignores correct");

  // The plaintext secret must not be in the shipped bytecode.
  assert.equal(
    Buffer.from(module).includes(Buffer.from(SECRET, "utf8")),
    false,
    "plaintext code absent from the bytecode (only its hash is embedded)",
  );
});

test("recipe rate-limit: capacity burst, refill, abuse detection, paced client clean", async () => {
  const src = await readFile(resolve(RECIPE_DIR, "rate-limit/rate_limit.ts2"), "utf8");
  const { module, seed, globalIndex, nonce } = compile(src, { seed: 5 });
  const vm = await freshVm();
  // The host sets nothing up: the capacity is hidden, so it must not need to know it.
  const newSession = () => VaultModule.create(vm, module, seed, globalIndex, nonce);
  const act = (m, now) => {
    m.set("now", now);
    assert.equal(m.tick(), "ok");
    return { allow: m.get("allow"), remaining: m.get("remaining"), abuse: m.get("abuse") };
  };
  // Full bucket allows its capacity, then throttles.
  const m = newSession();
  let allowed = 0;
  for (let i = 0; i < 10; i++) if (act(m, 0).allow === 1) allowed++;
  assert.equal(allowed, 10);
  assert.equal(act(m, 0).allow, 0, "throttles once empty");
  // Refills over time.
  assert.equal(act(m, 5).allow, 1, "allows again after a 5s refill");
  // Sustained bursting trips abuse; a paced client never does.
  const b = newSession();
  let abuse = 0;
  for (let w = 0; w < 3; w++) for (let i = 0; i < 6; i++) abuse = act(b, 0).abuse;
  assert.equal(abuse, 1, "three burst windows flag abuse");
  const paced = newSession();
  let ever = false;
  for (let t = 0; t < 30; t++) if (act(paced, t).abuse === 1) ever = true;
  assert.equal(ever, false, "one action per second is never abusive");
});

test("recipe fixed-point: Q8 compound interest, lerp, and a >i32 multiply (mulfp/divfp)", async () => {
  const src = await readFile(resolve(RECIPE_DIR, "fixed-point/fixed.ts2"), "utf8");
  const { module, seed, globalIndex, nonce } = compile(src, { seed: 7 });
  const vm = await freshVm();
  const FP = 8;
  const ONE = 1 << FP;
  const zero = {
    principalInt: 0,
    rate: 0,
    periods: 0,
    lerpA: 0,
    lerpB: 0,
    lerpT: 0,
    mulA: 0,
    mulB: 0,
  };
  const run = (inputs) => {
    const m = VaultModule.create(vm, module, seed, globalIndex, nonce);
    for (const [k, v] of Object.entries({ ...zero, ...inputs })) m.set(k, v);
    assert.equal(m.tick(), "ok");
    return {
      balance: m.get("balance"),
      balanceInt: m.get("balanceInt"),
      lerpOut: m.get("lerpOut"),
      mulOut: m.get("mulOut"),
    };
  };
  // Independent exact Q8 reference (BigInt 64-bit intermediate), matching the VM.
  const i32 = (x) => Number(BigInt.asIntN(32, x));
  const refMul = (a, b) => i32((BigInt(a) * BigInt(b)) >> BigInt(FP));
  const refRound = (x) => (x + (1 << (FP - 1))) >> FP;

  // Compound $1000 at Q8 rate 13 (~5.08%) for 10 periods. The intermediate
  // products exceed 2^31 — only the 64-bit mulfp keeps them exact.
  {
    const r = run({ principalInt: 1000, rate: 13, periods: 10 });
    let b = 1000 << FP;
    for (let i = 0; i < 10; i++) b = refMul(b, ONE + 13);
    assert.equal(r.balance, b, "compound balance exact vs 64-bit reference");
    assert.equal(r.balanceInt, refRound(b), "rounded to whole units");
    assert.equal(r.balanceInt, 1641, "documented result");
  }
  // lerp(10.0, 20.0, 0.25) == 12.5.
  {
    const r = run({ lerpA: 10 * ONE, lerpB: 20 * ONE, lerpT: ONE / 4 });
    assert.equal(r.lerpOut, 12.5 * ONE, "lerp(10,20,0.25) == 12.5");
  }
  // 300.0 * 200.0 == 60000.0 — a product needing 42 bits; plain i32 would wrap.
  {
    const a = 300 * ONE,
      b = 200 * ONE;
    const r = run({ mulA: a, mulB: b });
    assert.equal(r.mulOut, 60000 * ONE, "mulfp keeps the full 64-bit product");
    assert.notEqual(
      r.mulOut,
      (Math.imul(a, b) >> FP) | 0,
      "and it differs from the i32-wrapping result",
    );
  }
});

test("recipe pricing-rules: tiers, coupons, bulk discount, cap and tax are cents-exact", async () => {
  const src = await readFile(resolve(RECIPE_DIR, "pricing-rules/pricing.ts2"), "utf8");
  const pricer = async (source) => {
    const { module, seed, globalIndex, nonce } = compile(source, { seed: 9 });
    const m = VaultModule.create(await freshVm(), module, seed, globalIndex, nonce);
    return (subtotalCents, itemCount, coupon) => {
      m.set("subtotalCents", subtotalCents).set("itemCount", itemCount).set("coupon", coupon);
      assert.equal(m.tick(), "ok");
      return ["discountCents", "taxedCents", "totalCents", "appliedTier"].map((k) => m.get(k));
    };
  };

  // Worked out by hand from the documented rules (5/10/15% tiers, 8%/12% coupons, $5 off 10+
  // items, 8.8% tax), each percentage to the nearest cent and half a cent up.
  // [subtotal, items, coupon] -> [discount, tax, total, tier].
  const price = await pricer(src);
  const cases = [
    [[2500, 1, 0], [0, 220, 2720, 0], "below every tier"],
    [[4999, 1, 0], [0, 440, 5439, 0], "one cent under tier 1"],
    [[5000, 1, 0], [250, 418, 5168, 1], "exactly tier 1"],
    [[9999, 3, 0], [500, 836, 10335, 1], "one cent under tier 2"],
    [[10000, 2, 0], [1000, 792, 9792, 2], "exactly tier 2"],
    [[20000, 1, 0], [3000, 1496, 18496, 3], "exactly tier 3"],
    [[15000, 1, 1001], [2700, 1082, 13382, 2], "tier 2 stacked with the 8% coupon"],
    [[15000, 1, 9999], [1500, 1188, 14688, 2], "an unknown coupon adds nothing"],
    [[12345, 9, 0], [1235, 978, 12088, 2], "9 items: no bulk discount; 1234.5 rounds up"],
    [[12345, 10, 0], [1735, 934, 11544, 2], "10 items: $5 off"],
    [[30000, 12, 2002], [8600, 1883, 23283, 3], "tier 3, the 12% coupon and bulk together"],
    [[400, 10, 0], [400, 0, 0, 0], "a discount never exceeds the subtotal"],
    [[2147483647, 1, 0], [322122547, 160631777, 1985992877, 3], "the largest subtotal"],
    [[0, 5, 1001], [0, 0, 0, 0], "an empty cart"],
    [[-100, 1, 0], [0, 0, 0, 0], "a negative subtotal"],
  ];
  for (const [cart, want, label] of cases) assert.deepEqual(price(...cart), want, label);

  // A rounding error shows up in some amounts only, so compare many with exact arithmetic.
  const percent = (cents, tenths) => (2n * cents * tenths + 1000n) / 2000n;
  for (const [coupon, extra] of [
    [0, 0n],
    [1001, 80n],
    [2002, 120n],
  ]) {
    for (let subtotal = 1; subtotal <= 30000; subtotal += 7) {
      const tier = [5000, 10000, 20000].filter((min) => subtotal >= min).length;
      const discount = percent(BigInt(subtotal), BigInt(tier) * 50n + extra);
      const net = BigInt(subtotal) - discount;
      const tax = percent(net, 88n);
      const want = [Number(discount), Number(tax), Number(net + tax), tier];
      assert.deepEqual(price(subtotal, 1, coupon), want, `${subtotal} cents, coupon ${coupon}`);
    }
  }

  // The documented 50% cap cannot be reached with the shipped rates (15% + 12%), so raise
  // one coupon to 60% to exercise it: 15% + 60% must come out as 50%.
  const raised = src.replace("COUPON_VIP_BPS: i32 = 1200", "COUPON_VIP_BPS: i32 = 6000");
  assert.notEqual(raised, src, "the coupon constant was found and replaced");
  const capped = await pricer(raised);
  assert.equal(capped(20000, 1, 2002)[0], 10000, "stacked percentages stop at 50%");
});

test("recipe ab-bucketing: stable buckets, exact rollout and split boundaries", async () => {
  const src = await readFile(resolve(RECIPE_DIR, "ab-bucketing/ab.ts2"), "utf8");
  const assigner = async (seed) => {
    const built = compile(src, { seed });
    const vm = await freshVm();
    const m = VaultModule.create(vm, built.module, built.seed, built.globalIndex, built.nonce);
    return (userId, experiment) => {
      m.set("userId", userId).set("experiment", experiment);
      assert.equal(m.tick(), "ok");
      return { bucket: m.get("bucket"), variant: m.get("variant"), inRollout: m.get("inRollout") };
    };
  };
  const assign = await assigner(11);
  const otherBuild = await assigner(12);

  // Pinned values, computed with a separate i32 reimplementation of mix(). They are pinned
  // because the recipe promises that a user keeps their bucket: a compiler or VM change that
  // moved them would reshuffle a live experiment, even if the spread still looked right.
  const pinned = [
    [1, 1, 38],
    [1, 2, 8],
    [42, 1, 58],
    [42, 2, 99],
    [123456, 7, 69],
    [0, 0, 60],
    [-1, 1, 69],
    [2147483647, 1, 24],
    [-2147483648, 1, 16],
  ];
  for (const [user, experiment, bucket] of pinned) {
    assert.equal(assign(user, experiment).bucket, bucket, `user ${user}, experiment ${experiment}`);
    assert.equal(otherBuild(user, experiment).bucket, bucket, "independent of the build seed");
  }

  // 60% rollout, split 35 / 25: 0..34 -> A, 35..59 -> B, 60..99 -> control. 442 users are
  // enough to hit all 100 buckets of this experiment, so both boundaries are covered.
  const seen = new Set();
  for (let user = 0; user < 442; user++) {
    const { bucket, variant, inRollout } = assign(user, 3);
    seen.add(bucket);
    assert.equal(inRollout, bucket < 60 ? 1 : 0, `rollout flag of bucket ${bucket}`);
    assert.equal(variant, bucket < 35 ? 1 : bucket < 60 ? 2 : 0, `variant of bucket ${bucket}`);
  }
  assert.equal(seen.size, 100, "every bucket 0..99 occurs");

  // Over many users the share lands near the configured 60%, and a second experiment
  // buckets the same users independently.
  let inRollout = 0;
  for (let user = 0; user < 5000; user++) inRollout += assign(user, 9).inRollout;
  assert.ok(Math.abs(inRollout / 5000 - 0.6) < 0.04, `rollout share ${inRollout / 5000}`);
  let moved = 0;
  for (let user = 0; user < 500; user++)
    if (assign(user, 1).bucket !== assign(user, 2).bucket) moved++;
  assert.ok(moved > 400, `only ${moved} of 500 users changed bucket between experiments`);
});

test("M46: tofp/fromfp/lerp/avg lower to IR and compute exactly on the real VM", async () => {
  // The four fixed-point / integer helpers (M46) are compile-time macros over
  // existing ops (tofp=SHL, fromfp=(x+half)>>shift, lerp=a+mulfp(b-a,t,shift),
  // avg=(a&b)+((a^b)>>1)). Run each through the real VM and check against an
  // exact oracle, including the overflow-safe cases a naive formula would miss.
  const FP = 8;
  const ONE = 1 << FP;
  const src = `
    let xi: i32; let xq: i32; let la: i32; let lb: i32; let lt: i32; let p: i32; let q: i32;
    let up: i32; let down: i32; let mid: i32; let mean: i32;
    export function tick(): void {
      up = tofp(xi, 8);          // xi << 8
      down = fromfp(xq, 8);      // round(xq / 256)
      mid = lerp(la, lb, lt, 8); // la + (lb-la)*lt >> 8
      mean = avg(p, q);          // floor((p+q)/2), overflow-safe
    }
  `;
  const { module, seed, globalIndex, nonce } = compile(src, { seed: 7 });
  const vm = await freshVm();
  const run = (inputs) => {
    const m = VaultModule.create(vm, module, seed, globalIndex, nonce);
    for (const [k, v] of Object.entries(inputs)) m.set(k, v);
    assert.equal(m.tick(), "ok");
    return { up: m.get("up"), down: m.get("down"), mid: m.get("mid"), mean: m.get("mean") };
  };
  const i32 = (x) => Number(BigInt.asIntN(32, BigInt(x)));
  const refMid = (a, b, t) => (a + i32((BigInt((b - a) | 0) * BigInt(t)) >> BigInt(FP))) | 0;
  const refMean = (a, b) => Number((BigInt(a | 0) + BigInt(b | 0)) >> 1n);

  // tofp / fromfp round-trip and rounding.
  {
    const r = run({ xi: 37, xq: 0x180, la: 0, lb: 0, lt: 0, p: 0, q: 0 }); // 0x180 = 1.5 in Q8
    assert.equal(r.up, 37 * ONE, "tofp(37,8) == 37 << 8");
    assert.equal(r.down, 2, "fromfp(1.5 Q8) rounds to 2");
  }
  // lerp endpoints and midpoint.
  {
    assert.equal(run({ la: 10 * ONE, lb: 20 * ONE, lt: 0 }).mid, 10 * ONE, "lerp t=0 -> a");
    assert.equal(run({ la: 10 * ONE, lb: 20 * ONE, lt: ONE }).mid, 20 * ONE, "lerp t=1 -> b");
    assert.equal(
      run({ la: 10 * ONE, lb: 20 * ONE, lt: ONE / 4 }).mid,
      refMid(10 * ONE, 20 * ONE, ONE / 4),
    );
  }
  // avg is overflow-safe where (a+b)>>1 would wrap.
  {
    assert.equal(run({ p: 2, q: 5 }).mean, 3, "avg floors");
    assert.equal(
      run({ p: 0x7fffffff, q: 0x7fffffff }).mean,
      0x7fffffff,
      "avg of two INT_MAX stays INT_MAX",
    );
    assert.equal(run({ p: 0x7fffffff, q: 0x7fffffff }).mean, refMean(0x7fffffff, 0x7fffffff));
    const naive = ((0x7fffffff + 0x7fffffff) >> 1) | 0; // wraps to -1
    assert.notEqual(
      run({ p: 0x7fffffff, q: 0x7fffffff }).mean,
      naive,
      "and differs from the wrapping (a+b)>>1",
    );
  }
});

test("M47: isqrt lowers to the ISQRT opcode and computes exactly on the real VM", async () => {
  // isqrt (M47) is a dedicated opcode (the bit-by-bit method has no finite
  // expression-tree form). Drive a runtime isqrt through the real VM across the
  // whole domain — perfect squares and their neighbors, the i32 ceiling, and
  // negatives (which must clamp to 0, never trap) — and check an exact oracle.
  const src = `
    let x: i32;
    let r: i32;
    export function tick(): void { r = isqrt(x); }
  `;
  const { module, seed, globalIndex, nonce } = compile(src, { seed: 11 });
  const vm = await freshVm();
  const run = (x) => {
    const m = VaultModule.create(vm, module, seed, globalIndex, nonce);
    m.set("x", x);
    assert.equal(m.tick(), "ok");
    return m.get("r");
  };
  const oracle = (x) => {
    if (x < 0) return 0;
    let r = Math.floor(Math.sqrt(x));
    while ((r + 1) * (r + 1) <= x) r++;
    while (r * r > x) r--;
    return r | 0;
  };

  // Perfect squares, their neighbors, a few spot values, the ceiling, negatives.
  const xs = [
    0, 1, 2, 3, 4, 8, 9, 15, 16, 24, 25, 1000, 1024, 65535, 65536, 1000000, 2147395599, 2147395600,
    2147395601, 2147483646, 2147483647, -1, -2, -1000, -2147483648,
  ];
  for (const x of xs) {
    assert.equal(run(x), oracle(x), `isqrt(${x}) on the real VM`);
  }
  // The largest possible result and the sign contract, called out explicitly.
  assert.equal(run(2147483647), 46340, "isqrt(INT_MAX) == 46340");
  assert.equal(run(-2147483648), 0, "isqrt(INT_MIN) clamps to 0 (no trap)");
});

test('M43: hash(buf,N) on the real VM equals the JS reference, and matches a folded hash("literal")', async () => {
  // Decisive check: the runtime hash lowered to VM ops and the compile-time
  // folded hash("admin") agree bit-for-bit with the JS reference (hash.js).
  // The plaintext "admin" never enters the bytecode — only its i32 hash does.
  const src = `
    let buf: i32[5];
    let out: i32;
    let match: i32;
    export function tick(): void {
      out = hash(buf, 5);
      match = (hash(buf, 5) === hash("admin")) ? 1 : 0;
    }
  `;
  // hashSeed: 0 pins the UNKEYED finalizer so this bit-for-bit golden check
  // (out === the canonical hash("admin")) is stable. The per-build keying
  // (M43-B) is exercised separately below.
  const { module, seed, globalIndex, nonce } = compile(src, {
    seed: 0xabcdef,
    layoutSeed: 0x1357,
    hashSeed: 0,
  });
  const vm = await freshVm();
  const codes = [..."admin"].map((c) => c.charCodeAt(0));

  const m = VaultModule.create(vm, module, seed, globalIndex, nonce);
  codes.forEach((c, i) => m.set(`buf[${i}]`, c));
  assert.equal(m.tick(), "ok");
  assert.equal((m.get("out") | 0) >>> 0, 0xb0943ae2, "VM runtime hash == JS reference hash(admin)");
  assert.equal(m.get("match"), 1, 'hash(buf) === hash("admin") when buf holds "admin"');

  // A one-char-different input must not match (the key is not in the bundle).
  const m2 = VaultModule.create(vm, module, seed, globalIndex, nonce);
  [..."admix"].map((c) => c.charCodeAt(0)).forEach((c, i) => m2.set(`buf[${i}]`, c));
  assert.equal(m2.tick(), "ok");
  assert.equal(m2.get("match"), 0, 'a different input does not match hash("admin")');

  // The plaintext secret must not appear in the compiled module.
  const needle = Buffer.from("admin", "utf8");
  assert.equal(
    Buffer.from(module).includes(needle),
    false,
    'the plaintext "admin" is absent from the bytecode (only its hash is embedded)',
  );
});

test("M43-B: a keyed-finalizer build still matches in-build, differs per build, and hides the secret", async () => {
  // The per-build hash key (M43-B) must preserve the ONE invariant that makes
  // hash() useful — within a build, the runtime hash of the right input equals
  // the folded hash("literal") — while making the embedded constant DIFFER from
  // both the unkeyed golden and from another build's key (so analysis of one
  // bundle does not carry to another). It must NOT leak the plaintext.
  const src = `
    let buf: i32[5];
    let out: i32;
    let match: i32;
    export function tick(): void {
      out = hash(buf, 5);
      match = (hash(buf, 5) === hash("admin")) ? 1 : 0;
    }
  `;
  const vm = await freshVm();
  const codes = [..."admin"].map((c) => c.charCodeAt(0));
  const runOut = async (hashSeed) => {
    const { module, seed, globalIndex, nonce } = compile(src, {
      seed: 0xabcdef,
      layoutSeed: 0x1357,
      hashSeed,
    });
    const m = VaultModule.create(vm, module, seed, globalIndex, nonce);
    codes.forEach((c, i) => m.set(`buf[${i}]`, c));
    assert.equal(m.tick(), "ok");
    // Within THIS build the runtime hash equals the folded literal hash.
    assert.equal(m.get("match"), 1, `in-build match holds under key ${hashSeed >>> 0}`);
    const absent = !Buffer.from(module).includes(Buffer.from("admin", "utf8"));
    return { out: (m.get("out") | 0) >>> 0, absent };
  };

  const a = await runOut(0x12345678);
  const b = await runOut(0x9abcdef0);
  // Keyed builds differ from the unkeyed golden and from each other.
  assert.notEqual(a.out, 0xb0943ae2, "a keyed build's constant differs from the unkeyed golden");
  assert.notEqual(a.out, b.out, "two different keys give two different embedded constants");
  // The plaintext never appears under any key.
  assert.ok(a.absent && b.absent, 'the plaintext "admin" is absent under every key');
});
