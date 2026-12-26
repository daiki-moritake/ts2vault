// hash("literal") and hash(buf, N) agree for every string, not only ASCII.
//
// A host fills `buf` with charCodeAt(), so the literal is hashed as the same
// UTF-16 code units, and each element is mixed whole. The literal used to be
// UTF-8 encoded and the elements cut to 8 bits: "合言葉" never matched itself,
// and U+0157 passed for "W".

import { test } from "node:test";
import assert from "node:assert/strict";
import { compile } from "../src/index.js";
import { hashBytes, hashString, codeUnits, finalizerKey } from "../src/hash.js";
import { load, CODEGENS } from "../fuzz/vm.js";

const STRINGS = {
  ascii: "OPEN-SESAME",
  empty: "",
  nul: "a\0b",
  latin1: "caf\u00e9 \u00ff\u0080",
  japanese: "合言葉はサクラ",
  "surrogate pair": "鍵🔑",
  "lone surrogate": "\ud83d!",
  "last unit": "\uffff\ufffe",
};

// Runs `hash(buf, N)` on the VM over `units`, next to the literal.
function onVm(text, units, opts) {
  const n = Math.max(1, units.length);
  const m = load(
    compile(
      `let buf: i32[${n}]; let run: i32; let lit: i32;
       export function tick(): void {
         run = hash(buf, ${units.length});
         lit = hash(${JSON.stringify(text)});
       }`,
      opts,
    ),
  );
  units.forEach((u, i) => m.set(`buf[${i}]`, u));
  assert.equal(m.tick(), "ok");
  return { run: m.get("run"), lit: m.get("lit") };
}

test("hash: the runtime form over charCodeAt() values equals the literal form", () => {
  for (const [name, text] of Object.entries(STRINGS)) {
    const units = Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
    for (const hashSeed of [0, 1, 0xdeadbeef]) {
      const key = hashSeed ? finalizerKey(hashSeed) : undefined;
      for (const gen of CODEGENS) {
        const { run, lit } = onVm(text, units, { ...gen, hashSeed });
        assert.equal(run, lit, `${name}: hash(buf, N) vs hash("...")`);
        // The host-side helpers compute the same number.
        assert.equal(hashString(text, key), run, `${name}: hashString`);
        assert.equal(hashBytes(units, key), run, `${name}: hashBytes`);
      }
    }
    assert.deepEqual(codeUnits(text), units);
  }
});

test("hash: values below 256 hash as they always did", () => {
  // Constants of the byte-wise implementation this replaced.
  const all = Array.from({ length: 256 }, (_, i) => i);
  assert.equal(hashBytes(all), 900471084);
  assert.equal(hashBytes(all, finalizerKey(7)), -1682918083);
  assert.equal(hashBytes([0xe9]), -159733882);
  assert.equal(hashBytes([]), -2111212409);
  assert.equal(onVm("x", all, { hashSeed: 7 }).run, -1682918083);
  assert.equal(onVm("x", all.slice(0, 0), { hashSeed: 0 }).run, -2111212409);
});

test("hash: an element is never cut to its low bits", () => {
  const lit = hashString("W");
  for (const unit of [0x157, 0x5757, 0xff57, 0x10057, 0x57 - 256, 0x57 | 0x80000000]) {
    for (const gen of CODEGENS) {
      const { run } = onVm("W", [unit], { ...gen, hashSeed: 0 });
      assert.notEqual(run, lit, `element ${unit} must not match "W"`);
      assert.equal(run, hashBytes([unit]));
    }
  }
  // One element: distinct values give distinct hashes, since every step is a
  // bijection.
  const seen = new Set();
  for (let u = 0; u < 65536; u++) seen.add(hashBytes([u]));
  assert.equal(seen.size, 65536);
});
