// The Z3 start-up helper (test-support/z3.js) removes a race that made this suite fail at
// random: z3-solver frees its objects from FinalizationRegistry callbacks on the main
// thread while its worker thread uses the same Z3 context. A garbage-collection race cannot
// be asserted directly without being flaky itself, so these tests pin the mechanism instead:
// no finalizer gets registered, the global comes back, every caller goes through the helper,
// and a dead worker is reported instead of stalling the run.

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { init } from "z3-solver";
import { initZ3, createZ3 } from "../test-support/z3.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));

// Run `fn` with a FinalizationRegistry that counts registrations, then put the real one back.
// It only counts and never registers anything, so no finalizer can run during these tests,
// not even for the control below that starts the library without the helper.
async function withCountingRegistry(fn) {
  const Real = globalThis.FinalizationRegistry;
  let registered = 0;
  class Counting {
    register() {
      registered += 1;
    }
    unregister() {
      return false;
    }
  }
  globalThis.FinalizationRegistry = Counting;
  try {
    await fn();
    assert.equal(globalThis.FinalizationRegistry, Counting, "the global must be restored");
  } finally {
    globalThis.FinalizationRegistry = Real;
  }
  return registered;
}

// Create constants, terms and a solver. All of it runs on the main thread.
function buildTerms({ Context }) {
  const Z3 = Context("ts2vault-z3-support-test");
  const a = Z3.BitVec.const("a", 32);
  const b = Z3.BitVec.const("b", 32);
  const sum = a.add(b);
  const solver = new Z3.Solver();
  solver.add(sum.eq(Z3.BitVec.val(7, 32)));
  return { Z3, a, sum, solver };
}

test("Z3 started through the helper registers no finalizer", async () => {
  const viaHelper = await withCountingRegistry(async () => {
    const { Z3, a, sum, solver } = buildTerms(await initZ3());
    assert.equal(await solver.check(), "sat");
    solver.model().eval(a);
    await Z3.simplify(sum);
  });
  assert.equal(viaHelper, 0, "a finalizer could free Z3 objects while a call is in flight");

  // Positive control: started directly, the library does register them. If this ever
  // drops to zero, z3-solver changed and the helper may no longer be needed. It makes no
  // call to the worker thread, because this instance does not have the helper's deadline.
  const direct = await withCountingRegistry(async () => buildTerms(await init()));
  assert.ok(direct > 0, "z3-solver no longer registers finalizers; revisit test-support/z3.js");
});

test("the global FinalizationRegistry is restored when Z3 fails to start", async () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, "FinalizationRegistry");
  let during;
  await assert.rejects(
    initZ3({
      init: async () => {
        during = globalThis.FinalizationRegistry;
        throw new Error("boom");
      },
    }),
    /boom/,
  );
  assert.notEqual(during, before.value, "init() must run with the registry replaced");
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, "FinalizationRegistry"), before);
});

test("overlapping starts still restore the global", async () => {
  const before = globalThis.FinalizationRegistry;
  const slowInit = async () => {
    await new Promise((r) => setTimeout(r, 5));
    return { em: { async_call: async () => {} } };
  };
  await Promise.all([initZ3({ init: slowInit }), initZ3({ init: slowInit })]);
  assert.equal(globalThis.FinalizationRegistry, before);
});

test("a Z3 worker that never answers fails quickly, with a clear message", async () => {
  // Mimic the library: arm a ten-minute keep-alive timer, then return a promise that the
  // dead worker never settles.
  let keepAlive;
  let calls = 0;
  const { em } = await initZ3({
    callTimeoutMs: 20,
    init: async () => ({
      em: {
        async_call: () => {
          calls += 1;
          keepAlive = setTimeout(() => {}, 600_000);
          return new Promise(() => {});
        },
      },
    }),
  });
  const realSetTimeout = globalThis.setTimeout;

  await assert.rejects(em.async_call(), /Z3 did not answer within 0\.02 s.*worker thread/s);
  assert.equal(keepAlive.hasRef(), false, "the keep-alive timer must not hold the process open");
  assert.equal(globalThis.setTimeout, realSetTimeout);

  // Later calls must report the same cause at once, not wait for another deadline.
  await assert.rejects(em.async_call(), /cannot be used any more/);
  assert.equal(calls, 1, "a dead instance is not called again");
  clearTimeout(keepAlive);
});

test("the deadline applies to the real library's calls", async () => {
  const api = await initZ3();
  const Z3 = api.Context("ts2vault-z3-deadline-test");
  let seen = 0;
  const bounded = api.em.async_call;
  api.em.async_call = (...args) => {
    seen += 1;
    return bounded(...args);
  };
  await new Z3.Solver().check();
  await Z3.simplify(Z3.BitVec.val(1, 32));
  assert.equal(seen, 2, "check() and simplify() must both go through em.async_call");
});

test("createZ3 returns a usable context", async () => {
  const Z3 = await createZ3("ts2vault-z3-create-test");
  assert.equal(await new Z3.Solver().check(), "sat");
});

test("no other file starts Z3 directly", () => {
  const allowed = new Set([
    "packages/compiler/test-support/z3.js",
    "packages/compiler/test/z3-support.test.js", // the positive control above
  ]);
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", "dist", "target"].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(js|mjs)$/.test(entry.name)) {
        const rel = relative(REPO, path).replaceAll("\\", "/");
        if (allowed.has(rel)) continue;
        if (/(from|import|require)\s*\(?\s*["']z3-solver["']/.test(readFileSync(path, "utf8")))
          offenders.push(rel);
      }
    }
  };
  for (const dir of ["packages", "examples", "scripts"]) walk(join(REPO, dir));
  assert.deepEqual(offenders, [], "start Z3 with createZ3() from test-support/z3.js");
});
