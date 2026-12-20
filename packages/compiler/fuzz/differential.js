// The differential check shared by the fuzz CLI (run.mjs) and the CI slice in
// the runtime e2e suite (M17, M18).
//
// Runs one program on the reference interpreter and on a real VM, tick by tick,
// and reports the first disagreement in trap, state or draw commands.
//
// A trap does not end the comparison. The host's answer to a trap is to rebuild
// the VM and reseed its slots (react.js `recover`); the check does the same — a
// fresh VM, seeded with the state both engines agree on, then nudged so the same
// trap does not simply repeat — and goes on. A program whose risky expressions
// trap often is still compared across all its ticks, not only up to the first
// trap.

import { Reference, BudgetExceeded } from "./reference.js";

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {string} src  the program
 * @param {() => object | Promise<object>} makeVm  a fresh VaultModule for it
 * @param {{ ticks: number, seed: number, hashSeed?: number }} opts  `seed`
 *   drives the slot nudges; `hashSeed` (M43-B) keys the reference's hash()
 *   finalizer to match the module under test (undefined => unkeyed).
 * @returns {Promise<{ ok: true, ticks: number, traps: number, trapCounts: Record<string, number> }
 *   | { ok: false, tick: number, msg: string, trapCounts: Record<string, number> }>}
 *   `ticks` is how many ticks were compared (fewer than asked when a tick ran
 *   too long to compare), `traps` how many of them trapped, and `trapCounts`
 *   is a per-trap-name tally (e.g. `{"div-by-zero": 3, "bad-global": 1}`) used
 *   by the fuzz CLI to report which trap paths the run actually exercised and
 *   by the CI shrink-guard to assert the generator still reaches them (M31).
 */
export async function differential(src, makeVm, { ticks, seed, hashSeed }) {
  const trapCounts = Object.create(null);
  // M43-B: the reference must key its hash() finalizer with the SAME per-build
  // seed the module was compiled with, or a program using hash() diverges.
  const ref = new Reference(src, { hashSeed });
  let vm = await makeVm();
  if (ref.numGlobals !== vm.numGlobals) {
    return {
      ok: false,
      tick: -1,
      msg: `slot count: ref ${ref.numGlobals} vs vm ${vm.numGlobals}`,
      trapCounts,
    };
  }
  const rand = mulberry(seed ^ 0x9e3779b9);
  // Mostly small values; sometimes an i32 edge, so state holds extremes
  // across ticks rather than only passing through expressions (M20).
  const EDGES = [-2147483648, 2147483647, -2147483647, -1, 1 << 30, 65535];
  const nudge = () => {
    for (let k = 0; k < vm.numGlobals; k++) {
      if (rand() < 0.3) {
        const v = rand() < 0.1 ? EDGES[(rand() * EDGES.length) | 0] : ((rand() * 20) | 0) - 8;
        vm.setSlot(k, v);
        ref.setSlot(k, v);
      }
    }
  };

  let traps = 0;
  for (let t = 0; t < ticks; t++) {
    if (t % 5 === 0) nudge();

    let rt;
    try {
      rt = ref.tick();
    } catch (e) {
      if (e instanceof BudgetExceeded) return { ok: true, ticks: t, traps, trapCounts }; // too long to compare
      throw e;
    }
    const vt = vm.tick();

    // The VM's step budget counts instructions; the reference's counts
    // statements, so the two cannot agree on exactly where a long tick runs
    // out. A tick the VM gives up on is too long to compare — not a bug.
    if (vt === "step-limit" && rt !== vt) return { ok: true, ticks: t, traps, trapCounts };
    if (rt !== vt)
      return { ok: false, tick: t, msg: `trap: ref "${rt}" vs vm "${vt}"`, trapCounts };

    // State is compared on every tick, a trapped one included: after a trap
    // both must show the slots exactly as they were at tick entry.
    const rs = ref.snapshot();
    const vs = vm.snapshot();
    for (let i = 0; i < rs.length; i++) {
      if (rs[i] !== vs[i])
        return {
          ok: false,
          tick: t,
          msg: `state slot ${i}: ref ${rs[i]} vs vm ${vs[i]}`,
          trapCounts,
        };
    }

    if (rt === "ok") {
      // Draw commands are only read by the host after an "ok" tick (react.js
      // renders drawCommands() only then); after a trap the half-filled buffer
      // is discarded, so it is not compared.
      const rd = ref.drawCommands();
      const vd = vm.drawCommands();
      let same = rd.length === vd.length;
      for (let i = 0; same && i < rd.length; i++) same = rd[i] === vd[i];
      if (!same)
        return {
          ok: false,
          tick: t,
          msg: `draw: ref [${rd}] vs vm [${Array.from(vd)}]`,
          trapCounts,
        };
    } else {
      // Recover as the host does: a fresh VM, reseeded with the agreed state,
      // then nudged (the same state would just trap the same way again).
      // Tally the trap name (both engines agree on it here) so the run can
      // report which error paths it covered (M31).
      traps++;
      trapCounts[rt] = (trapCounts[rt] || 0) + 1;
      vm = await makeVm();
      for (let i = 0; i < rs.length; i++) vm.setSlot(i, rs[i]);
      nudge();
    }
  }
  return { ok: true, ticks, traps, trapCounts };
}
