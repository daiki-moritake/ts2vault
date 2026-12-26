// The one place that starts Z3 for the tests, the bench CLIs and the recipes.
// Nothing else may call z3-solver's init() directly (test/z3-support.test.js checks
// that), because two things have to be in place around it.
//
// 1. NO FINALIZERS. z3-solver's high-level API ties every AST, solver and model to a
//    FinalizationRegistry whose callback calls Z3_*_dec_ref on the MAIN thread. But
//    solver.check() and simplify() run on a worker thread against the same Z3 context,
//    and a Z3 context is not thread-safe; the library's own mutex covers neither the
//    finalizers nor simplify(). So a garbage collection that lands while a call is in
//    flight lets two threads edit Z3's allocator at once. In a stress loop that drops many
//    terms and forces GC during each check, 6 of 6 runs failed, with "memory access out of
//    bounds" or a wrong "unknown"; with this helper 6 of 6 passed. In CI the symptom was
//    "Cannot enlarge memory arrays" in Z3's allocator and a promise that never settled.
//    That exact form was not reproduced, so its link to this race is an inference.
//
//    The library creates that registry inside init() (createApi() in high-level.js), so
//    replacing the global while init() runs, and only then, is enough. The price is that
//    Z3 terms are freed at process exit instead of at GC. The runs here are short, so
//    that is tens of megabytes. Do not use this helper in a long-lived process.
//
// 2. A DEADLINE ON EVERY CALL. When the worker dies, the promise of the call in flight
//    never settles, and the library keeps the process alive with a ten-minute no-op timer
//    per call. Without a deadline a dead worker therefore shows up as a ten-minute stall
//    followed by "cancelled" tests, with no hint of the cause.

import { init as z3SolverInit } from "z3-solver";

// The slowest single call in this repository takes under 0.1 s on a laptop, so this
// leaves a loaded CI machine a wide margin and still fails within seconds.
export const Z3_CALL_TIMEOUT_MS = 30_000;

class NoFinalizationRegistry {
  register() {}
  unregister() {
    return false;
  }
}

function withDeadline(promise, ms, onExpire) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(onExpire()), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// Every asynchronous Z3 call (check, simplify, ...) goes through em.async_call, so the
// deadline sits there and callers need no change.
function boundAsyncCalls(em, ms) {
  if (typeof em?.async_call !== "function") {
    throw new Error("z3-solver no longer exposes em.async_call; update test-support/z3.js");
  }
  const asyncCall = em.async_call;
  let dead = null;

  em.async_call = (fn, ...args) => {
    // The lost call still occupies the library's single call slot, so a later call could
    // only fail with a misleading "can't execute multiple async functions".
    if (dead) return Promise.reject(new Error(dead));

    // Collect the keep-alive timer the library arms synchronously in here, to be able to
    // release it. Otherwise the process would outlive the failure by ten minutes.
    const keepAlive = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (...timerArgs) => {
      const handle = realSetTimeout(...timerArgs);
      keepAlive.push(handle);
      return handle;
    };
    let pending;
    try {
      pending = asyncCall(fn, ...args);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }

    return withDeadline(pending, ms, () => {
      for (const handle of keepAlive) handle.unref();
      dead =
        `Z3 did not answer within ${ms / 1000} s: its worker thread died (look for an ` +
        `"Aborted(...)" line above) or the query is far too hard. ` +
        `This Z3 instance cannot be used any more.`;
      return new Error(dead);
    });
  };
}

async function start({ init = z3SolverInit, callTimeoutMs = Z3_CALL_TIMEOUT_MS } = {}) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "FinalizationRegistry");
  Object.defineProperty(globalThis, "FinalizationRegistry", {
    ...original,
    value: NoFinalizationRegistry,
  });
  let api;
  try {
    api = await withDeadline(
      init(),
      callTimeoutMs,
      () => new Error(`Z3 did not start within ${callTimeoutMs / 1000} s.`),
    );
  } finally {
    Object.defineProperty(globalThis, "FinalizationRegistry", original);
  }
  boundAsyncCalls(api.em, callTimeoutMs);
  return api;
}

let previousStart = Promise.resolve();

/**
 * Start Z3 (see the file header) and return what z3-solver's init() returns.
 * `init` and `callTimeoutMs` exist for the helper's own tests.
 *
 * Starts are queued: two overlapping ones would each save the global the other had
 * already replaced, and leave the no-op registry installed for good.
 */
export function initZ3(options) {
  const started = previousStart.then(() => start(options));
  previousStart = started.catch(() => {});
  return started;
}

/** Start Z3 and return a Context with the given name, the object the callers pass as `Z3`. */
export async function createZ3(name, options) {
  const { Context } = await initZ3(options);
  return Context(name);
}
