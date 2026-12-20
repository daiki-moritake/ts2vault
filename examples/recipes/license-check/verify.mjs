// Runnable proof that the license-check recipe behaves as documented.
//
//   node examples/recipes/license-check/verify.mjs
//
// It compiles license.ts2 with the real compiler, loads it into the real VM,
// forges a valid key (reproducing the VM's checksum in JS), and asserts the
// allow/deny decisions. Build the VM wasm first: `npm run build:vm`.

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

const prog = compile(readFileSync(resolve(here, "license.ts2"), "utf8"), {
  seed: 7,
  srcMap: false,
});
const vm = await loadVm(readFileSync(WASM));

function check(inputs) {
  const m = VaultModule.create(vm, prog.module, prog.seed, prog.globalIndex, prog.nonce, null);
  for (const [k, v] of Object.entries(inputs)) m.set(k, v);
  m.tick();
  return { ok: m.get("ok"), tier: m.get("tier"), allowed: m.get("allowed") };
}

// Reproduce mix() from license.ts2 in JS (i32-wrapping math) to forge a VALID
// key. In a real app the server mints keys; this is only so the test can prove
// that a correct key is accepted and a tampered one is rejected.
const PEPPER = 0x5bd1e995 | 0;
function mix(a, b, c) {
  let h = PEPPER;
  h = Math.imul(h ^ a, 0x9e3779b1 | 0);
  h = ((h << 13) | (h >>> 19)) ^ b;
  h = Math.imul(h, 0x85ebca77 | 0) ^ c;
  h = h ^ (h >>> 16);
  return h & 0xffff;
}

const FEAT_EXPORT = 1 << 0;
const FEAT_TEAMS = 1 << 1;
const FEAT_API = 1 << 2;

// A pro key (tier=2) that expires on day 1000.
const tier = 2;
const key0 = (tier << 14) | 0x0001;
const expiry = 1000;
const key1 = (expiry >>> 16) & 0xffff;
const key2 = expiry & 0xffff;
const key3 = mix(key0, key1, key2);
const validPro = { key0, key1, key2, key3 };

// A valid key, in date, asking for a pro-only feature → granted.
assert.deepEqual(check({ ...validPro, today: 500, wantFeature: FEAT_API }), {
  ok: 1,
  tier: 2,
  allowed: 1,
});

// Same key but expired → denied outright.
assert.deepEqual(check({ ...validPro, today: 2000, wantFeature: FEAT_API }), {
  ok: 0,
  tier: 0,
  allowed: 0,
});

// Tampered checksum (key3 off by one) → forgery rejected.
assert.deepEqual(
  check({ ...validPro, key3: (key3 + 1) & 0xffff, today: 500, wantFeature: FEAT_EXPORT }),
  { ok: 0, tier: 0, allowed: 0 },
);

// A basic key must NOT unlock a pro feature.
const bkey0 = (1 << 14) | 0x0002;
const bkey3 = mix(bkey0, key1, key2);
assert.equal(
  check({ key0: bkey0, key1, key2, key3: bkey3, today: 500, wantFeature: FEAT_TEAMS }).allowed,
  0,
);
// …but it does unlock the feature its tier includes.
assert.equal(
  check({ key0: bkey0, key1, key2, key3: bkey3, today: 500, wantFeature: FEAT_EXPORT }).allowed,
  1,
);

console.log("license-check: OK (valid accepted, expired/forged/over-tier denied)");
