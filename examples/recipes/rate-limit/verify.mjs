// Runnable proof that the rate-limit recipe behaves as documented.
//
//   node examples/recipes/rate-limit/verify.mjs
//
// Unlike the other recipes this one is stateful: one VaultModule instance is
// one rate-limited session, and state carries across ticks. Build the VM wasm
// first: `npm run build:vm`.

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

const prog = compile(readFileSync(resolve(here, "rate_limit.ts2"), "utf8"), {
  seed: 5,
  srcMap: false,
});
const vm = await loadVm(readFileSync(WASM));

// A fresh session. Nothing to set up: the VM fills the bucket on the first call, so the
// host never has to know the capacity (10, checked below).
function newSession() {
  return VaultModule.create(vm, prog.module, prog.seed, prog.globalIndex, prog.nonce, null);
}
function act(m, now) {
  m.set("now", now);
  m.tick();
  return { allow: m.get("allow"), remaining: m.get("remaining"), abuse: m.get("abuse") };
}

// 1) A full bucket allows a burst up to its capacity, then throttles.
{
  const m = newSession();
  let allowed = 0;
  for (let i = 0; i < 10; i++) if (act(m, 0).allow === 1) allowed++;
  const next = act(m, 0); // 11th instant action: bucket empty
  assert.equal(allowed, 10, "a full bucket should allow its capacity of instant actions");
  assert.equal(next.allow, 0, "the bucket should throttle once empty");
}

// A session that starts late (the host passes the clock, not zero) is no different.
{
  const m = newSession();
  const start = 1_800_000_000;
  for (let i = 0; i < 10; i++) assert.equal(act(m, start).allow, 1, `action ${i + 1}`);
  assert.equal(act(m, start).allow, 0, "no extra tokens for the time before the session");
}

// 2) Waiting refills the bucket (1 token/sec).
{
  const m = newSession();
  for (let i = 0; i < 10; i++) act(m, 0); // drain
  assert.equal(act(m, 0).allow, 0, "empty right after draining");
  const after = act(m, 5); // 5 seconds later → ~5 tokens back
  assert.equal(after.allow, 1, "should allow again after a refill");
  assert.ok(after.remaining >= 3, "several tokens should have refilled");
}

// 3) Sustained bursting trips the abuse flag; a paced client never does.
{
  const m = newSession();
  let abuse = 0;
  for (let w = 0; w < 3; w++) for (let i = 0; i < 6; i++) abuse = act(m, 0).abuse; // 3 strikes
  assert.equal(abuse, 1, "three burst windows should flag abuse");

  const paced = newSession();
  let everAbuse = false;
  for (let t = 0; t < 30; t++) if (act(paced, t).abuse === 1) everAbuse = true;
  assert.equal(everAbuse, false, "a client doing one action per second is never abusive");
}

console.log("rate-limit: OK (capacity burst, refill, abuse detection, paced client clean)");
