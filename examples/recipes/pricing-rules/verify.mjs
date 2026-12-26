// Runnable proof that the pricing-rules recipe behaves as documented.
//
//   node examples/recipes/pricing-rules/verify.mjs
//
// Build the VM wasm first: `npm run build:vm`.
//
// The reference below recomputes the price in plain JS with BigInt for the
// fixed-point products (mirroring the VM's 64-bit mulfp intermediate), so the
// assertion proves the VM's cents-exact arithmetic — not just "it ran".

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

const source = readFileSync(resolve(here, "pricing.ts2"), "utf8");
const shipped = compile(source, { seed: 9, srcMap: false });
const vm = await loadVm(readFileSync(WASM));

// The pricing rules live inside the VM; the reference knows them only to predict
// the expected cents. These MUST match the secret consts in pricing.ts2.
const FP = 16;
const TIERS = [
  { min: 20000, rate: 9830 },
  { min: 10000, rate: 6554 },
  { min: 5000, rate: 3277 },
];
const COUPONS = { 1001: 5243, 2002: 7864 };
const CAP = 32768;
const BULK_MIN_ITEMS = 10;
const BULK_EXTRA = 500;
const TAX_RATE = 5767;

// mulfp(a, b, s) == (a * b) >> s with a 64-bit intermediate. Model it with
// BigInt and an arithmetic right shift (floor toward -inf), then narrow to i32.
function mulfp(a, b, s) {
  const prod = BigInt(a) * BigInt(b);
  return Number(prod >> BigInt(s)); // >> on BigInt is arithmetic (floors)
}
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function tierRate(cents) {
  for (const t of TIERS) if (cents >= t.min) return t.rate;
  return 0;
}
function tierIndex(cents) {
  if (cents >= 20000) return 3;
  if (cents >= 10000) return 2;
  if (cents >= 5000) return 1;
  return 0;
}

// The reference price for a cart — the single source of expected values.
function expected(subtotalCents, itemCount, coupon, coupons = COUPONS) {
  if (subtotalCents <= 0) {
    return { discountCents: 0, taxedCents: 0, totalCents: 0, appliedTier: 0 };
  }
  let rate = tierRate(subtotalCents) + (coupons[coupon] || 0);
  if (rate > CAP) rate = CAP;
  const pctCents = mulfp(subtotalCents, rate, FP);
  const bulk = itemCount >= BULK_MIN_ITEMS ? BULK_EXTRA : 0;
  const disc = clamp(pctCents + bulk, 0, subtotalCents);
  const net = subtotalCents - disc;
  const tax = mulfp(net, TAX_RATE, FP);
  return {
    discountCents: disc,
    taxedCents: tax,
    totalCents: net + tax,
    appliedTier: tierIndex(subtotalCents),
  };
}

function price(subtotalCents, itemCount, coupon, prog = shipped) {
  const m = VaultModule.create(vm, prog.module, prog.seed, prog.globalIndex, prog.nonce, null);
  m.set("subtotalCents", subtotalCents);
  m.set("itemCount", itemCount);
  m.set("coupon", coupon);
  const trap = m.tick();
  assert.equal(trap, "ok", `unexpected trap: ${trap}`);
  return {
    discountCents: m.get("discountCents"),
    taxedCents: m.get("taxedCents"),
    totalCents: m.get("totalCents"),
    appliedTier: m.get("appliedTier"),
  };
}

// A spread of carts: below any tier, each tier boundary, with/without coupons,
// bulk orders, and the empty-cart guard.
const CASES = [
  [2500, 1, 0], // $25, no tier, no coupon
  [5000, 1, 0], // exactly tier 1
  [9999, 3, 0], // tier 1, just under tier 2
  [10000, 2, 0], // tier 2
  [20000, 1, 0], // tier 3
  [15000, 1, 1001], // tier 2 + WELCOME coupon
  [30000, 12, 2002], // tier 3 + VIP + bulk, all stacked
  [50000, 50, 2002], // a big cart at the highest shipped rate, 15% + 12%
  [12345, 10, 0], // bulk only
  [0, 5, 1001], // empty cart guard
  [-100, 1, 0], // negative guard
];

for (const [sub, items, coupon] of CASES) {
  const got = price(sub, items, coupon);
  const want = expected(sub, items, coupon);
  assert.deepEqual(got, want, `cart sub=${sub} items=${items} coupon=${coupon}`);
  // Sanity: the total is never more than the subtotal plus its own tax, and a
  // discount never exceeds the subtotal.
  assert.ok(got.discountCents <= Math.max(0, sub), "discount exceeds subtotal");
}

// The 50% cap. The shipped rates cannot reach it, so raise the VIP coupon to 60% in a
// copy of the rules: 15% + 60% has to come out as exactly half.
const VIP_60 = 39322; // round(0.60 * 65536)
const raisedSource = source.replace(
  "COUPON_VIP_RATE: i32 = 7864",
  `COUPON_VIP_RATE: i32 = ${VIP_60}`,
);
assert.notEqual(raisedSource, source, "the VIP rate was found and raised");
const raised = compile(raisedSource, { seed: 9, srcMap: false });
const capped = price(20000, 1, 2002, raised);
assert.deepEqual(capped, expected(20000, 1, 2002, { ...COUPONS, 2002: VIP_60 }));
assert.equal(capped.discountCents, 10000, "stacked percentages stop at 50%");

// Determinism: the same cart always prices identically.
assert.deepEqual(price(15000, 1, 1001), price(15000, 1, 1001));

console.log("pricing-rules: OK (spend tiers, coupon stacking + cap, bulk, tax — all cents-exact)");
