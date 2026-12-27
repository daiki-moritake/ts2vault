// Loading a module into the VM: the reason a refused one gives, and what the
// module before it leaves behind.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compile } from "../src/index.js";
import { xorInPlace, keySchedule3, DEFAULT_KEY_B } from "../src/crypto.js";
import { load, newVm } from "../fuzz/vm.js";
import { VaultModule, classifyTrap } from "../../runtime/src/index.js";

const SRC = "let x: i32; export function tick(): void { x = x + 1; }";
const good = compile(SRC, { seed: 11 });

// The module with its plaintext changed by `edit`, encrypted again.
function rewritten(edit) {
  const key = keySchedule3(good.seed, DEFAULT_KEY_B, 0);
  const plain = Uint8Array.from(good.module);
  xorInPlace(key, plain);
  const next = edit(plain) ?? plain;
  xorInPlace(key, next);
  return next;
}

const REFUSED = {
  "wrong seed": ["bad-magic", good.module, good.seed + 1],
  "wrong nonce": ["bad-magic", good.module, good.seed, 5],
  "wrong keyB": ["bad-magic", compile(SRC, { seed: 11, keyB: 99 }).module, good.seed],
  "not a module": ["bad-magic", new Uint8Array(200).fill(7), good.seed],
  "another version": ["bad-version", rewritten((p) => void (p[4] = 8)), good.seed],
  "one byte changed": ["bad-digest", rewritten((p) => void (p[p.length - 1] ^= 1)), good.seed],
  "end cut off": ["bad-digest", good.module.slice(0, -1), good.seed],
  "header cut off": ["truncated", good.module.slice(0, 10), good.seed],
  empty: ["truncated", new Uint8Array(0), good.seed],
  "over the size limit": ["truncated", new Uint8Array(16 * 1024 * 1024 + 1).fill(7), good.seed],
};

const refusal = (vm, [, module, seed, nonce]) => {
  try {
    VaultModule.create(vm, module, seed, good.globalIndex, nonce);
  } catch (e) {
    return e;
  }
  assert.fail("the module loaded");
};

test("load: a refused module says why", () => {
  for (const [name, args] of Object.entries(REFUSED)) {
    const [trap] = args;
    const e = refusal(newVm(), args);
    assert.equal(e.trap, trap, `${name}: ${e.message}`);
    assert.equal(classifyTrap(e.trap).kind, "load", name);
    assert.ok(e.message.startsWith(`ts2vault: module failed to load: ${trap}: `), e.message);
    assert.ok(e.message.includes(classifyTrap(trap).message), e.message);
  }
});

test("load: causes the VM cannot tell apart are all named", () => {
  for (const name of ["wrong seed", "wrong nonce", "wrong keyB", "not a module"]) {
    const { message } = refusal(newVm(), REFUSED[name]);
    for (const cause of [/wrong seed/, /keyB/, /wrong nonce/, /not a module/]) {
      assert.match(message, cause, name);
    }
  }
  // The others are known for what they are.
  assert.doesNotMatch(refusal(newVm(), REFUSED["another version"]).message, /nonce/);
});

test("load: a module damaged after the build is not blamed on the key", () => {
  // The digest is checked once the module has decrypted to one, so the key is
  // right. What is wrong is the bytes.
  for (const name of ["one byte changed", "end cut off"]) {
    const { message } = refusal(newVm(), REFUSED[name]);
    assert.doesNotMatch(message, /key|seed|nonce/i, name);
    assert.match(message, /altered or cut off/, name);
  }
});

test("load: a VM without the export gives the general message", () => {
  for (const l of [undefined, () => 0, () => 99]) {
    const vm = newVm();
    const older = { exports: { ...vm.exports, l }, memory: vm.memory };
    const e = refusal(older, REFUSED["another version"]);
    assert.equal(e.message, "ts2vault: module failed to load (bad bytes or seed?)");
    assert.equal(e.trap, undefined);
    // It still loads what is good.
    assert.equal(load(good, older).tick(), "ok");
  }
});

test("load: a refused module leaves the one before it running", () => {
  const vm = newVm();
  const m = load(good, vm);
  assert.equal(vm.exports.l(), 0);
  assert.equal(m.tick(), "ok");
  for (const args of Object.values(REFUSED)) refusal(vm, args);
  assert.equal(m.tick(), "ok");
  assert.equal(m.get("x"), 2);
  // And the reason does not outlive the next good load.
  load(good, vm);
  assert.equal(vm.exports.l(), 0);
});

test("load: a module over the size limit is not written into the VM's memory", () => {
  // The VM has no room to offer for it. It must not end up at address 0, over the VM's own
  // data, when the memory is large enough to take it.
  const vm = newVm();
  const m = load(good, vm);
  vm.memory.grow(300);
  const before = new Uint8Array(vm.memory.buffer).slice();
  refusal(vm, REFUSED["over the size limit"]);
  const after = new Uint8Array(vm.memory.buffer);
  const changed = before.reduce((n, byte, i) => n + (byte !== after[i]), 0);
  assert.ok(changed < 64, `${changed} bytes changed`);
  assert.equal(m.tick(), "ok");
  assert.equal(load(good, vm).tick(), "ok");
});

const DRAWS = `let d: i32; let x: i32;
  export function tick(): void { rect(1, 2, 3, 4, 5); x = 10 / d; }`;

test("load: drawCommands() is what the last tick of this module drew", () => {
  const vm = newVm();
  const a = load(compile(DRAWS), vm);
  assert.deepEqual([...a.drawCommands()], [], "before the first tick");
  a.set("d", 1);
  assert.equal(a.tick(), "ok");
  assert.deepEqual([...a.drawCommands()], [2, 1, 2, 3, 4, 5]);

  // A tick that traps after drawing: neither its commands nor the last tick's.
  a.set("d", 0);
  assert.equal(a.tick(), "div-by-zero");
  assert.deepEqual([...a.drawCommands()], []);
  a.set("d", 1);
  assert.equal(a.tick(), "ok");
  assert.deepEqual([...a.drawCommands()], [2, 1, 2, 3, 4, 5]);

  const b = load(compile(SRC), vm);
  assert.deepEqual([...b.drawCommands()], [], "of the module loaded before");
  assert.equal(b.tick(), "ok");
  assert.deepEqual([...b.drawCommands()], []);
});
