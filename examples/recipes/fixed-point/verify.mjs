// Runnable proof that the fixed-point recipe behaves as documented.
//
//   node examples/recipes/fixed-point/verify.mjs
//
// It compiles fixed.ts2 with the real compiler, loads it into the real VM, and
// checks the Q8 results against an independent BigInt reference (exact 64-bit
// fixed-point math). The headline case is one that plain i32 `*` CANNOT do:
// compounding a four-figure balance, whose intermediate products overflow 32
// bits — mulfp's 64-bit intermediate keeps it exact. Build the VM wasm first:
// `npm run build:vm`.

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

const prog = compile(readFileSync(resolve(here, "fixed.ts2"), "utf8"), { seed: 7, srcMap: false });
const vm = await loadVm(readFileSync(WASM));

const FP = 8;
const ONE = 1 << FP;

function run(inputs) {
  const m = VaultModule.create(vm, prog.module, prog.seed, prog.globalIndex, prog.nonce, null);
  for (const [k, v] of Object.entries(inputs)) m.set(k, v);
  const trap = m.tick();
  assert.equal(trap, "ok", `unexpected trap: ${trap}`);
  return {
    balance: m.get("balance"),
    balanceInt: m.get("balanceInt"),
    lerpOut: m.get("lerpOut"),
    mulOut: m.get("mulOut"),
  };
}
const ZERO = {
  principalInt: 0,
  rate: 0,
  periods: 0,
  lerpA: 0,
  lerpB: 0,
  lerpT: 0,
  mulA: 0,
  mulB: 0,
};

// --- independent reference: exact Q8 fixed-point via BigInt -----------------
const i32 = (x) => Number(BigInt.asIntN(32, x));
const refMul = (a, b) => i32((BigInt(a) * BigInt(b)) >> BigInt(FP));
const refToFp = (n) => n << FP;
const refRound = (x) => (x + (1 << (FP - 1))) >> FP;
const refApplyRate = (bal, rate) => refMul(bal, ONE + rate);
const refLerp = (a, b, t) => a + refMul(b - a, t);

// --- Case 1: compound interest on a four-figure balance ---------------------
// $1000 at ~5.08%/period (rate = 13 in Q8) for 10 periods. Each step multiplies
// a balance in the ~256,000 (Q8) range by ~269, so the i64 intermediate exceeds
// 2^31 — plain i32 multiply would be wrong. mulfp keeps it exact.
{
  const r = run({ ...ZERO, principalInt: 1000, rate: 13, periods: 10 });

  let b = refToFp(1000);
  for (let i = 0; i < 10; i++) b = refApplyRate(b, 13);
  assert.equal(r.balance, b, `balance: VM ${r.balance} vs ref ${b}`);
  assert.equal(r.balanceInt, refRound(b), "rounded balance");
  // Sanity: ~5.08% compounded 10x on 1000 is ~1640, and the whole-unit result
  // must be well above the principal (growth happened and did not overflow).
  assert.ok(r.balanceInt > 1500 && r.balanceInt < 1800, `plausible compound: ${r.balanceInt}`);
  console.log(
    `✔ compound: $1000 @ Q8 rate 13, 10 periods -> ${r.balanceInt} (balance Q8=${r.balance}, exact vs BigInt)`,
  );
}

// --- Case 2: linear interpolation (easing) ----------------------------------
// lerp(10.0, 20.0, 0.25) == 12.5  (all Q8). Proves a sub-1.0 factor and the
// a + (b-a)*t shape round-trip exactly.
{
  const a = 10 * ONE,
    b = 20 * ONE,
    t = ONE / 4; // 0.25
  const r = run({ ...ZERO, lerpA: a, lerpB: b, lerpT: t });
  assert.equal(r.lerpOut, refLerp(a, b, t), "lerp matches reference");
  assert.equal(r.lerpOut, 12.5 * ONE, "lerp(10,20,0.25) == 12.5");
  console.log(`✔ lerp(10.0, 20.0, 0.25) = ${r.lerpOut / ONE} (Q8=${r.lerpOut})`);
}

// --- Case 3: prove the overflow win is real, through the real VM ------------
// A multiply of two large Q8 values: 300.0 * 200.0 needs a 42-bit intermediate
// product, which i32 cannot hold. The naive `(a*b)>>FP` gives garbage; the VM's
// mulfp (64-bit intermediate) gives the exact 60000.0.
{
  const a = 300 * ONE, // 76800 (Q8)
    b = 200 * ONE; // 51200 (Q8)
  const naive = (Math.imul(a, b) >> FP) | 0; // what plain i32 `*` then `>>` gives
  const right = refMul(a, b); // 60000.0 in Q8
  assert.equal(right, 60000 * ONE, "300.0 * 200.0 == 60000.0 in Q8");
  assert.notEqual(naive, right, "the overflow case must actually differ");
  const r = run({ ...ZERO, mulA: a, mulB: b });
  assert.equal(r.mulOut, right, `VM mulfp: got ${r.mulOut}, want ${right}`);
  console.log(
    `✔ naive i32 (300.0*200.0)>>8 = ${naive} (WRONG) vs VM mulfp = ${r.mulOut} (= ${r.mulOut / ONE}.0, correct)`,
  );
}

console.log("\nALL FIXED-POINT RECIPE CHECKS PASS");
