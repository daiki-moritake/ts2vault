// Splits the seeds of a fuzz run over several processes (FUZZ_JOBS).
//
// Whoever is free gets the next seed. Programs differ a lot in how long they take, so equal
// shares handed out in advance would leave processes idle at the end.

import { fork } from "node:child_process";

/**
 * Check the seeds `start` .. `start + count - 1` in `jobs` processes.
 *
 * The outcome does not depend on how fast each process is: of several failures it is always
 * the one with the lowest seed that counts, the one a single process would have stopped at.
 * A process that ends early fails the run, or its seed would go missing without a word.
 *
 * @param {object} opts
 * @param {string | URL} opts.worker  script that sends "ready", then a result per seed it gets
 * @param {string[]} [opts.args]  its arguments
 * @param {number} opts.start
 * @param {number} opts.count
 * @param {number} opts.jobs
 * @param {(result: import("./check-seed.js").SeedResult) => void} opts.onResult  called for
 *   every seed that did not fail, in any order
 * @returns {Promise<{ code: number, message: string } | null>}  the failure, if any
 */
export function checkInProcesses({ worker, args = [], start, count, jobs, onResult }) {
  return new Promise((resolve) => {
    let next = start;
    let end = start + count; // moves down to the lowest seed that failed
    let failure = null;
    let settled = false;
    /** @type {Map<import("node:child_process").ChildProcess, number | null>} */
    const seedOf = new Map(); // null: the process has no seed (yet)

    const fail = (seed, why) => {
      if (seed >= end) return;
      end = seed;
      failure = why;
    };

    // Seeds go out in order, so once `next` has reached `end` only the seeds below `end`
    // that are still being checked can change the outcome.
    const settle = () => {
      if (next < end || [...seedOf.values()].some((seed) => seed != null && seed < end)) return;
      settled = true;
      for (const child of seedOf.keys()) child.kill();
      resolve(failure);
    };

    const lost = (child, how) => {
      if (settled || !seedOf.has(child)) return;
      const seed = seedOf.get(child);
      seedOf.delete(child);
      const message =
        seed == null
          ? `\nfuzz: a process ended without a seed to check (${how})\n`
          : `\nCRASHED seed=${seed}: the process checking it ended (${how})\n`;
      fail(seed ?? -Infinity, { code: 1, message });
      settle();
    };

    for (let i = 0; i < Math.min(jobs, count); i++) {
      const child = fork(worker, args);
      seedOf.set(child, null);
      child.on("error", (error) => lost(child, error.message));
      child.on("exit", (code, signal) => lost(child, signal ?? `exit code ${code}`));
      child.on("message", (message) => {
        if (settled) return;
        if (message !== "ready") {
          if (message.failure) fail(message.seed, message.failure);
          else onResult(message);
        }
        seedOf.set(child, next < end ? next++ : null);
        if (seedOf.get(child) != null) child.send(seedOf.get(child));
        settle();
      });
    }
  });
}
