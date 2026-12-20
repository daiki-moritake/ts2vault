// Runnable proof that the secret-code recipe behaves as documented, and that
// the plaintext code never appears in the compiled bytecode.
//
//   node examples/recipes/secret-code/verify.mjs
//
// Build the VM wasm first: `npm run build:vm`.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { compile } from "../../../packages/compiler/src/index.js";
import { loadVm, VaultModule } from "../../../packages/runtime/src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const WASM = resolve(
  here,
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
);

// Fixed seeds make this proof reproducible; hashSeed keys the hash() finalizer
// per build (M43-B) — the check still works because both sides of the equality
// use the same build's key, and the plaintext stays out of the bundle either way.
const prog = compile(readFileSync(resolve(here, "code.ts2"), "utf8"), {
  seed: 5,
  hashSeed: 0x5ec0de,
  srcMap: false,
});
const vm = await loadVm(readFileSync(WASM));

// The secret is known to the test only to construct inputs; it is NOT in the VM.
const SECRET = "OPEN-SESAME";

function fresh() {
  const m = VaultModule.create(vm, prog.module, prog.seed, prog.globalIndex, prog.nonce, null);
  m.set("tries", 3);
  return m;
}
function attempt(m, text) {
  for (let i = 0; i < 16; i++) m.set(`buf[${i}]`, i < text.length ? text.charCodeAt(i) : 0);
  m.set("len", text.length);
  m.set("submit", 1);
  m.tick();
  return { ok: m.get("ok"), tries: m.get("tries"), locked: m.get("locked") };
}

// 1. The correct code unlocks on the first try, no attempts consumed.
{
  const m = fresh();
  const r = attempt(m, SECRET);
  assert.deepEqual(r, { ok: 1, tries: 3, locked: 0 }, "correct code unlocks immediately");
}

// 2. A wrong code of the right length burns a try and does not unlock.
{
  const m = fresh();
  const r = attempt(m, "OPEN-SESAMX"); // 11 chars, one off
  assert.deepEqual(r, { ok: 0, tries: 2, locked: 0 }, "wrong code consumes a try");
}

// 3. A wrong-length guess can never match (and still costs a try).
{
  const m = fresh();
  const r = attempt(m, "OPEN"); // too short
  assert.deepEqual(r, { ok: 0, tries: 2, locked: 0 }, "wrong length cannot match");
}

// 4. Three wrong guesses lock it out; further input is ignored.
{
  const m = fresh();
  attempt(m, "nope-nope-1");
  attempt(m, "nope-nope-2");
  const r3 = attempt(m, "nope-nope-3");
  assert.deepEqual(r3, { ok: 0, tries: 0, locked: 1 }, "three misses lock out");
  const r4 = attempt(m, SECRET); // correct, but too late
  assert.deepEqual(r4, { ok: 0, tries: 0, locked: 1 }, "locked out ignores the correct code");
}

// 5. The decisive property: the plaintext secret is NOT in the compiled module.
{
  const needle = Buffer.from(SECRET, "utf8");
  assert.equal(
    Buffer.from(prog.module).includes(needle),
    false,
    "the plaintext code must be absent from the bytecode (only its hash is embedded)",
  );
}

console.log(
  "secret-code: OK (correct unlocks, wrong/short guesses fail, lockout works, plaintext absent from the bundle)",
);
