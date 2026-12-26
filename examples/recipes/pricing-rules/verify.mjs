// Runnable proof that the pricing-rules recipe behaves as documented.
//
//   node examples/recipes/pricing-rules/verify.mjs
//
// Build the VM wasm first: `npm run build:vm`.
//
// The reference below works out the price from the percentages, in BigInt and in one
// step, so it shares neither the numbers nor the formula of pricing.ts2. Agreeing with
// it to the cent, over many carts, is what "exact" means here.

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

// The pricing rules live inside the VM; the reference knows them only to predict the
// expected cents. Percentages are in tenths of a percent here: 8.8% is 88n.
const TIERS = [
  { tier: 3, min: 20000, off: 150n },
  { tier: 2, min: 10000, off: 100n },
  { tier: 1, min: 5000, off: 50n },
  { tier: 0, min: 1, off: 0n },
];
const COUPONS = { 1001: 80n, 2002: 120n };
const CAP = 500n;
const TAX = 88n;

// cents * tenths / 1000 to the nearest cent, half a cent up: floor(x + 1/2).
const percent = (cents, tenths) => (2n * cents * tenths + 1000n) / 2000n;

// The reference price for a cart — the single source of expected values.
function expected(subtotalCents, itemCount, coupon, coupons = COUPONS) {
  if (subtotalCents <= 0) {
    return { discountCents: 0, taxedCents: 0, totalCents: 0, appliedTier: 0 };
  }
  const subtotal = BigInt(subtotalCents);
  const { tier, off } = TIERS.find(({ min }) => subtotalCents >= min);
  const stacked = off + (coupons[coupon] ?? 0n);
  const bulk = itemCount >= 10 ? 500n : 0n;
  const wanted = percent(subtotal, stacked > CAP ? CAP : stacked) + bulk;
  const discount = wanted > subtotal ? subtotal : wanted;
  const tax = percent(subtotal - discount, TAX);
  return {
    discountCents: Number(discount),
    taxedCents: Number(tax),
    totalCents: Number(subtotal - discount + tax),
    appliedTier: tier,
  };
}

const moduleOf = ({ module, seed, globalIndex, nonce }) =>
  VaultModule.create(vm, module, seed, globalIndex, nonce, null);

function price(m, subtotalCents, itemCount, coupon) {
  m.set("subtotalCents", subtotalCents).set("itemCount", itemCount).set("coupon", coupon);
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
  [12345, 10, 0], // tier 2 + bulk
  [400, 10, 0], // the bulk discount is worth more than the cart
  [2147483647, 10, 2002], // the largest subtotal an i32 holds
  [0, 5, 1001], // empty cart guard
  [-100, 1, 0], // negative guard
];

const rules = moduleOf(shipped);
for (const [sub, items, coupon] of CASES) {
  const got = price(rules, sub, items, coupon);
  const want = expected(sub, items, coupon);
  assert.deepEqual(got, want, `cart sub=${sub} items=${items} coupon=${coupon}`);
}

// A rounding error shows up in some amounts and not in others, so a few examples prove
// little. Every subtotal up to $300, with every coupon, and all four outputs: a wrong
// discount and a wrong tax can cancel out in the total.
let carts = CASES.length;
for (const coupon of [0, 1001, 2002]) {
  for (let sub = 1; sub <= 30000; sub++, carts++) {
    const got = price(rules, sub, 1, coupon);
    assert.deepEqual(got, expected(sub, 1, coupon), `cart sub=${sub} coupon=${coupon}`);
  }
}

// The 50% cap. The shipped rates cannot reach it, so raise the VIP coupon to 60% in a
// copy of the rules: 15% + 60% has to come out as exactly half.
const raisedSource = source.replace("COUPON_VIP_BPS: i32 = 1200", "COUPON_VIP_BPS: i32 = 6000");
assert.notEqual(raisedSource, source, "the VIP rate was found and raised");
const raised = moduleOf(compile(raisedSource, { seed: 9, srcMap: false }));
const capped = price(raised, 20000, 1, 2002);
assert.deepEqual(capped, expected(20000, 1, 2002, { ...COUPONS, 2002: 600n }));
assert.equal(capped.discountCents, 10000, "stacked percentages stop at 50%");

console.log(`pricing-rules: OK (${carts} carts exact to the cent; tiers, coupons, cap, bulk, tax)`);
