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
  const { module, seed, layoutSeed, globals, plaintextSize } = compile(src, {
    seed: 0xdeadbeef,
    layoutSeed: 0x12345678,
  });
  assert.deepEqual(globals, ["hp", "atk"]);
  assert.ok(module.length === plaintextSize, "encryption preserves length");

  // Ciphertext must not start with the plaintext magic.
  assert.notDeepEqual([...module.slice(0, 4)], MAGIC, "header must be encrypted");

  // Decrypt and confirm the v2 header is valid plaintext.
  const dec = module.slice();
  xorInPlace(seed, dec);
  assert.deepEqual([...dec.slice(0, 4)], MAGIC);
  assert.equal(dec[4] | (dec[5] << 8), 2, "version=2");
  assert.equal(dec[6] | (dec[7] << 8), 2, "num_globals=2");
  // layout_seed at offset 10..14 (LE)
  const ls = (dec[10] | (dec[11] << 8) | (dec[12] << 16) | (dec[13] << 24)) >>> 0;
  assert.equal(ls, layoutSeed >>> 0, "layout_seed stored in header");
});

test("different layout seeds produce different opcode bytes", () => {
  const src = "state x\nx = x + 1";
  const a = compile(src, { seed: 1, layoutSeed: 100 });
  const b = compile(src, { seed: 1, layoutSeed: 200 });
  // Same crypto seed, different layout -> ciphertext differs because the
  // plaintext opcode bytes differ.
  assert.notDeepEqual([...a.module], [...b.module], "layout must change bytes");
});

test("random crypto seed differs, same plaintext for a fixed layout", () => {
  const src = "state x\nx = x + 1";
  // Pin the layout so only the at-rest encryption seed varies; the decrypted
  // plaintext (which includes opcode bytes) must then be identical.
  const a = compile(src, { layoutSeed: 7 });
  const b = compile(src, { layoutSeed: 7 });
  const da = a.module.slice(); xorInPlace(a.seed, da);
  const db = b.module.slice(); xorInPlace(b.seed, db);
  assert.deepEqual([...da], [...db], "same source + layout -> same plaintext");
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
