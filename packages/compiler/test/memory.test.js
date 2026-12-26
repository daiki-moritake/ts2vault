// What is in the VM's memory, and when.
//
// docs/security.md says that the decrypted code is in linear memory only while a
// tick runs. That is a statement about all of the memory, not about the fields
// the VM knows of (freed blocks count too), so these tests search all of it, as
// someone with a memory dump would, for the plaintext of the module they loaded.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compile } from "../src/index.js";
import { xorInPlace, keySchedule3, DEFAULT_KEY_B } from "../src/crypto.js";
import { load, newVm, CODEGENS } from "../fuzz/vm.js";

const HEADER = 18;

// The module as the VM has it after decrypting.
function decrypt({ module, seed, keyB = DEFAULT_KEY_B, nonce = 0 }) {
  const plain = Uint8Array.from(module);
  xorInPlace(keySchedule3(seed, keyB, nonce), plain);
  return plain;
}

const codeOf = (plain) => plain.subarray(HEADER + 4 * (plain[8] | (plain[9] << 8)));

// Every aligned 16-byte window of `code` that is somewhere in the VM's memory. A
// remnant of 31 bytes or more, wherever it is, contains at least one.
const WINDOW = 16;
function findCode(vm, code) {
  const memory = Buffer.from(vm.memory.buffer);
  const found = [];
  for (let i = 0; i + WINDOW <= code.length; i += WINDOW) {
    if (memory.indexOf(code.subarray(i, i + WINDOW)) >= 0) found.push(i);
  }
  return found;
}

const PROGRAM = `
  const TABLE: i32[] = [3, 1, 4, 1, 5, 9, 2, 6];
  let n: i32; let x: i32; let d: i32;
  function mix(a: i32, b: i32): i32 { return a * 31 + (b ^ 0x5a5a5a5a); }
  export function tick(): void {
    n = n + 1;
    for (let i: i32 = 0; i < 8; i++) { x = mix(x, TABLE[i]); }
    rect(n, x, 1, 1, 0xff00ffff);
    x = x / d;
  }`;

test("memory: the search finds a planted copy, and nothing in a fresh VM", () => {
  const code = codeOf(decrypt(compile(PROGRAM, { seed: 7 })));
  assert.ok(code.length > 500, `${code.length} bytes of code`);
  const vm = newVm();
  assert.deepEqual(findCode(vm, code), []);
  const at = vm.exports.c(100) + 3; // at an odd address, and only a part
  new Uint8Array(vm.memory.buffer).set(code.subarray(37, 37 + 31), at);
  // The one whole window in it. About 1 build in 100 has the same 16 bytes elsewhere in
  // its code as well, and then finds that window too.
  assert.ok(findCode(vm, code).includes(48));
});

test("memory: no decrypted code after loading, between ticks or after a trap", () => {
  for (const [i, gen] of CODEGENS.entries()) {
    const compiled = compile(PROGRAM, { ...gen, seed: 100 + i, nonce: i });
    const code = codeOf(decrypt(compiled));
    const vm = newVm();
    const inPtr = vm.exports.c(compiled.module.length);
    new Uint8Array(vm.memory.buffer).set(compiled.module, inPtr);
    assert.notEqual(vm.exports.d(inPtr, compiled.module.length, compiled.seed, i), 0);
    assert.deepEqual(findCode(vm, code), [], "after loading");

    const setD = (v) => (new Int32Array(vm.memory.buffer, vm.exports.g(), 3)[2] = v);
    const tick = () => {
      vm.exports.g();
      return vm.exports.f();
    };
    setD(3);
    // The integrity check runs on the first tick and every 240th after it.
    for (let t = 1; t <= 500; t++) {
      assert.equal(tick(), 0);
      if (t < 4 || t % 60 === 1) assert.deepEqual(findCode(vm, code), [], `after tick ${t}`);
    }
    setD(0);
    assert.equal(tick(), 9, "div-by-zero");
    assert.deepEqual(findCode(vm, code), [], "after a trap");
  }
});

test("memory: no decrypted code after a refused load", () => {
  // Decrypts correctly and fails the digest: everything but one byte is there.
  const compiled = compile(PROGRAM, { seed: 21 });
  const code = codeOf(decrypt(compiled));
  const module = compiled.module.slice();
  module[module.length - 1] ^= 1;
  const vm = newVm();
  assert.throws(() => load({ ...compiled, module }, vm), /failed to load/);
  assert.deepEqual(findCode(vm, code), []);
});

test("memory: no decrypted code of a module that another one replaced", () => {
  const a = compile(PROGRAM, { seed: 31 });
  const vm = newVm();
  const first = load(a, vm);
  first.set("d", 1);
  assert.equal(first.tick(), "ok");
  const second = load(compile(PROGRAM, { seed: 32 }), vm);
  second.set("d", 1);
  assert.equal(second.tick(), "ok");
  assert.deepEqual(findCode(vm, codeOf(decrypt(a))), []);
});

test("memory: a constant the tick compared with is not left on the operand stack", () => {
  // The pool holds only masked, split constants. The value itself exists while
  // the comparison runs.
  const SECRET = 0x5ec2e7a1;
  const src = `let guess: i32; let ok: i32;
    function check(a: i32, b: i32): i32 { let key: i32 = ${SECRET}; return a == key ? b : 0; }
    export function tick(): void { ok = check(guess, 1); }`;
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(SECRET);
  for (const gen of CODEGENS) {
    for (let seed = 1; seed <= 10; seed++) {
      const vm = newVm();
      const opts = { seed, layoutSeed: seed, flattenSeed: seed };
      const m = load(compile(src, { ...gen, ...opts }), vm);
      for (const guess of [5, 6]) {
        m.set("guess", guess);
        assert.equal(m.tick(), "ok");
        assert.equal(m.get("ok"), 0);
        assert.equal(Buffer.from(vm.memory.buffer).indexOf(bytes), -1, `seed ${seed}`);
      }
      m.set("guess", SECRET);
      assert.equal(m.tick(), "ok");
      assert.equal(m.get("ok"), 1);
    }
  }
});
