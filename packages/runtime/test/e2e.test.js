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
    state hp, atk
    hp = max(hp - atk, 0)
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
    state hp, dead
    if (hp <= 0) { dead = 1 } else { dead = 0 }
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
  const src = "state x\nx = x + 1";
  const { module, seed, globalIndex } = compile(src, { seed: 1 });
  const vm = await freshVm();
  const wrongSeed = (seed ^ 0xffff) >>> 0;
  assert.throws(
    () => VaultModule.create(vm, module, wrongSeed, globalIndex),
    /failed to load/
  );
});

test("a multi-op tick computes correctly", async () => {
  // dmg = max(atk - def, 1); hp = max(hp - dmg, 0)
  const src = `
    state hp, atk, def, dmg
    dmg = max(atk - def, 1)
    hp = max(hp - dmg, 0)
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
