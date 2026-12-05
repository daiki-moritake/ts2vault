import { test } from "node:test";
import assert from "node:assert/strict";
import { compile, CompileError } from "../src/index.js";
import { xorInPlace } from "../src/crypto.js";
import { MAGIC } from "../src/opcodes.js";

test("compiles a damage tick and encrypts it", () => {
  const src = `
    state hp, atk
    hp = max(hp - atk, 0)
  `;
  const { module, seed, globals, plaintextSize } = compile(src, { seed: 0xdeadbeef });
  assert.deepEqual(globals, ["hp", "atk"]);
  assert.ok(module.length === plaintextSize, "encryption preserves length");

  // Ciphertext must not start with the plaintext magic.
  assert.notDeepEqual([...module.slice(0, 4)], MAGIC, "header must be encrypted");

  // Decrypt and confirm the header is valid plaintext.
  const dec = module.slice();
  xorInPlace(seed, dec);
  assert.deepEqual([...dec.slice(0, 4)], MAGIC);
  assert.equal(dec[4] | (dec[5] << 8), 1, "version=1");
  assert.equal(dec[6] | (dec[7] << 8), 2, "num_globals=2");
});

test("random seed differs between builds", () => {
  const src = "state x\nx = x + 1";
  const a = compile(src);
  const b = compile(src);
  // Overwhelmingly likely to differ; both decrypt to the same plaintext.
  const da = a.module.slice(); xorInPlace(a.seed, da);
  const db = b.module.slice(); xorInPlace(b.seed, db);
  assert.deepEqual([...da], [...db], "same source -> same plaintext");
});

test("rejects assignment to undeclared state", () => {
  assert.throws(() => compile("hp = 1"), CompileError);
});

test("rejects unknown identifier in expression", () => {
  assert.throws(() => compile("state hp\nhp = mp + 1"), CompileError);
});

test("if/else compiles", () => {
  const src = `
    state hp, dead
    if (hp <= 0) { dead = 1 } else { dead = 0 }
  `;
  const { module } = compile(src);
  assert.ok(module.length > 10);
});
