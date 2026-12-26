// Runnable proof that the ab-bucketing recipe behaves as documented.
//
//   node examples/recipes/ab-bucketing/verify.mjs
//
// Build the VM wasm first: `npm run build:vm`.
//
// The reference reimplements the VM's avalanche mix in plain JS with i32
// semantics (Math.imul for the 32-bit multiplies, `| 0` / `>>>` for the shifts),
// so the assertion proves the VM's bucket is exactly the documented function of
// (userId, experiment) — then checks determinism, the rollout/split boundaries,
// and a roughly-even spread.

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

const prog = compile(readFileSync(resolve(here, "ab.ts2"), "utf8"), {
  seed: 11,
  srcMap: false,
});
const vm = await loadVm(readFileSync(WASM));

// These MUST match the secret consts in ab.ts2.
const SALT = 0x9e3b7a15 | 0;
const BUCKETS = 100;
const ROLLOUT_PCT = 60;
const SPLIT_A = 35;

// The VM's mix(), reimplemented with i32 semantics. `*` on i32 wraps mod 2^32,
// which is exactly Math.imul; `| 0` keeps every step a signed 32-bit int.
function mix(x, salt) {
  let h = salt | 0;
  h = Math.imul(h ^ x, 0x9e3779b1) | 0;
  h = (((h << 13) | (h >>> 19)) ^ Math.imul(x, 0x85ebca77)) | 0;
  h = (Math.imul(h, 0xc2b2ae35) ^ (h >>> 16)) | 0;
  h = (h ^ (h >>> 13)) | 0;
  return h;
}

function expected(userId, experiment) {
  const h = mix(userId, (SALT ^ experiment) | 0);
  const positive = h & 0x7fffffff;
  const b = positive % BUCKETS;
  const inRollout = b < ROLLOUT_PCT ? 1 : 0;
  let variant = 0;
  if (inRollout === 1) variant = b < SPLIT_A ? 1 : 2;
  return { bucket: b, variant, inRollout };
}

function assign(userId, experiment) {
  const m = VaultModule.create(vm, prog.module, prog.seed, prog.globalIndex, prog.nonce, null);
  m.set("userId", userId);
  m.set("experiment", experiment);
  const trap = m.tick();
  assert.equal(trap, "ok", `unexpected trap: ${trap}`);
  return { bucket: m.get("bucket"), variant: m.get("variant"), inRollout: m.get("inRollout") };
}

// 1) The VM matches the reference bucket/variant for a wide spread of ids,
//    including negatives and large values (the sign-bit clear must hold).
const IDS = [0, 1, 2, 7, 42, 99, 1000, 123456, 2147483647, -1, -1000, -2147483648];
for (const id of IDS) {
  for (const exp of [0, 1, 7]) {
    const got = assign(id, exp);
    assert.deepEqual(got, expected(id, exp), `id=${id} exp=${exp}`);
    assert.ok(got.bucket >= 0 && got.bucket < BUCKETS, `bucket out of range for id=${id}`);
  }
}

// 2) Determinism: the same (user, experiment) always buckets identically.
for (const id of [5, 55, 555]) {
  assert.deepEqual(assign(id, 1), assign(id, 1), `non-deterministic for id=${id}`);
}

// 3) The same user buckets INDEPENDENTLY per experiment (the salt works): over
//    many users the assignment differs between two experiments at least sometimes.
let differsAcrossExperiments = 0;
for (let id = 0; id < 500; id++) {
  if (assign(id, 1).bucket !== assign(id, 2).bucket) differsAcrossExperiments++;
}
assert.ok(
  differsAcrossExperiments > 400,
  `experiments not independent (${differsAcrossExperiments}/500)`,
);

// 4) Rollout/variant boundaries hold by construction: in-rollout iff bucket<60,
//    and within the rollout variant A iff bucket<35 else B; control otherwise.
for (let id = 0; id < 2000; id++) {
  const r = assign(id, 3);
  if (r.bucket < ROLLOUT_PCT) {
    assert.equal(r.inRollout, 1);
    assert.equal(r.variant, r.bucket < SPLIT_A ? 1 : 2);
  } else {
    assert.equal(r.inRollout, 0);
    assert.equal(r.variant, 0);
  }
}

// 5) Spread: across many ids the buckets are roughly uniform, so the rollout
//    share lands near the configured 60% (avalanche mix => no clustering).
let inRollout = 0;
const N = 5000;
for (let id = 0; id < N; id++) if (assign(id, 9).inRollout === 1) inRollout++;
const pct = (inRollout / N) * 100;
assert.ok(
  Math.abs(pct - ROLLOUT_PCT) < 4,
  `rollout share ${pct.toFixed(1)}% far from ${ROLLOUT_PCT}%`,
);

console.log(
  `ab-bucketing: OK (deterministic, salted per experiment, boundaries exact, ` +
    `rollout ~${pct.toFixed(1)}% of ${N})`,
);
