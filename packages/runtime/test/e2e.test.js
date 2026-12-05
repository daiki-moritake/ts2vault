// End-to-end: JS compiler -> encrypted .b2v -> real wasm VM -> ticks.
// This is the decisive test that the JS and Rust crypto agree byte-for-byte
// and that the whole pipeline runs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { compile } from "../../compiler/src/index.js";
import { loadVm, VaultModule } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const WASM_PATH = resolve(
  here,
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm"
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

test("wrong seed fails to load (crypto is load-bearing)", async () => {
  const src = `let x: i32;\nexport function tick(): void { x = x + 1; }`;
  const { module, seed, globalIndex } = compile(src, { seed: 1 });
  const vm = await freshVm();
  const wrongSeed = (seed ^ 0xffff) >>> 0;
  assert.throws(
    () => VaultModule.create(vm, module, wrongSeed, globalIndex),
    /failed to load/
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
    export function tick(): void {
      c = (a + b) * 2 - a / 2 % 3;
      c = max(min(c, 100), 0);
      flag = c >= 50;
      if (flag != 0) { c = c - 1; } else { c = c + 1; }
    }
  `;
  for (const layoutSeed of [1, 2, 7, 255, 65537, 0x9e3779b9, 0xffffffff]) {
    const { module, seed, globalIndex } = compile(src, { layoutSeed });
    const vm = await freshVm();
    const m = VaultModule.create(vm, module, seed, globalIndex);
    m.set("a", 40).set("b", 30).set("c", 0).set("flag", 0);
    assert.equal(m.tick(), "ok", `layoutSeed=${layoutSeed} should run`);
    // reference computation
    let c = (40 + 30) * 2 - ((40 / 2) | 0) % 3; // 140 - 20%3(=2) = 138
    c = Math.max(Math.min(c, 100), 0); // 100
    const flag = c >= 50 ? 1 : 0; // 1
    c = flag !== 0 ? c - 1 : c + 1; // 99
    assert.equal(m.get("c"), c, `layoutSeed=${layoutSeed} wrong result`);
    assert.equal(m.get("flag"), flag);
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
    1, 0x101828ff | 0,
    2, 10, 10, 75, 8, 0x60a5fa_ff | 0,
    3, 10, 24, 75, 0xe2e8f0ff | 0,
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

  for (const [variant, built] of [["flat", flat], ["plain", plain]]) {
    const vm = await freshVm();
    const m = VaultModule.create(vm, built.module, built.seed, built.globalIndex);
    for (const [n, want] of [[-5, -1], [0, 0], [7, 1]]) {
      m.set("n", n);
      assert.equal(m.tick(), "ok");
      assert.equal(m.get("cls"), want, `${variant}: n=${n}`);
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
