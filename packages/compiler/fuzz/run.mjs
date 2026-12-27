// Differential fuzzer (M17, M18, M31): generate random in-subset programs, run
// each on both the reference interpreter and the real wasm VM (both codegens),
// and assert they agree tick-by-tick on state, trap and draw commands. Each
// program is then broken in a few places, and the compiler must refuse every
// broken copy with an error that points at the break (corrupt.js).
//
//   node fuzz/run.mjs [count] [startSeed]
//
// Arguments may also come from the environment (CLI args win), so CI can rotate
// the seed window without editing the command:
//   FUZZ_COUNT   how many seeds to run        (default 400; CLI arg 1 wins)
//   FUZZ_START   first seed                   (default 1;   CLI arg 2 wins)
//   FUZZ_TICKS   ticks compared per program   (default 150)
//   FUZZ_JOBS    processes to split it over   (default 1); changes the time only,
//                never what is checked or reported
//   FUZZ_MIN_OK  if set, FAIL unless at least this many ticks compared "ok"
//                (a shrink guard: catches a generator that silently stops
//                 producing runnable programs). As a ratio when < 1.
//
// It also fails when many programs do not fit in a module. They are small, so
// that would mean some construct's code grows faster than its source.
//
// On agreement it prints a summary with a per-trap-name breakdown, so a run
// shows which error paths (div-by-zero, bad-global, step-limit, draw-overflow,
// call-overflow, stack-*) the generator actually exercised.
//
// A mismatch prints the seed, the codegen, the tick, and the diff, then exits
// non-zero. Every random choice of the build follows from the seed, so running
// that seed alone gives the same module and the same mismatch:
//   node fuzz/run.mjs 1 <seed>

import { seedChecker } from "./check-seed.js";
import { checkInProcesses } from "./pool.js";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    [
      "Differential fuzzer: reference interpreter vs real wasm VM, both codegens.",
      "",
      "  node fuzz/run.mjs [count] [startSeed]",
      "",
      "Env (CLI args win): FUZZ_COUNT, FUZZ_START, FUZZ_TICKS, FUZZ_JOBS, FUZZ_MIN_OK.",
      "Reproduce a mismatch: node fuzz/run.mjs 1 <seed>",
    ].join("\n"),
  );
  process.exit(0);
}

const COUNT = Number(process.argv[2] ?? process.env.FUZZ_COUNT ?? 400);
const START = Number(process.argv[3] ?? process.env.FUZZ_START ?? 1);
const TICKS = Number(process.env.FUZZ_TICKS ?? 150);
const JOBS = Number(process.env.FUZZ_JOBS ?? 1);
const MIN_OK = process.env.FUZZ_MIN_OK != null ? Number(process.env.FUZZ_MIN_OK) : null;

// A count that is not a number would check nothing and still report success.
for (const [name, value, least] of [
  ["count", COUNT, 1],
  ["start seed", START, 0],
  ["FUZZ_TICKS", TICKS, 1],
  ["FUZZ_JOBS", JOBS, 1],
]) {
  if (Number.isSafeInteger(value) && value >= least) continue;
  console.error(`fuzz: the ${name} must be a whole number of at least ${least}`);
  process.exit(3);
}
if (MIN_OK != null && !(MIN_OK >= 0)) {
  console.error("fuzz: FUZZ_MIN_OK must be a number of at least 0");
  process.exit(3);
}

// The most seeds that may be skipped because the code does not fit: this share
// of them, and always a few, so that a short run cannot fail by bad luck.
const MAX_TOO_LARGE = 0.01;
const MIN_TOO_LARGE = 5;

let ran = 0;
let refused = 0;
const skips = { parse: 0, model: 0, tooLarge: 0 };
let ticks = 0;
let traps = 0;
/** @type {Record<string, number>} */
const trapTotals = Object.create(null);

const add = (r) => {
  ran += r.ran;
  refused += r.refused;
  if (r.skipped) skips[r.skipped]++;
  ticks += r.ticks;
  traps += r.traps;
  for (const [name, n] of Object.entries(r.trapCounts)) {
    trapTotals[name] = (trapTotals[name] || 0) + n;
  }
};

let failure = null;
if (JOBS === 1) {
  const check = await seedChecker({ ticks: TICKS });
  for (let s = START; s < START + COUNT && !failure; s++) {
    const result = await check(s);
    failure = result.failure;
    add(result);
  }
} else {
  failure = await checkInProcesses({
    worker: new URL("./worker.mjs", import.meta.url),
    args: [String(TICKS)],
    start: START,
    count: COUNT,
    jobs: JOBS,
    onResult: add,
  });
}
if (failure) {
  console.error(failure.message);
  process.exit(failure.code);
}

const okTicks = ticks - traps;
const trapBreakdown = Object.keys(trapTotals).length
  ? Object.entries(trapTotals)
      // By name when equal: the seeds do not finish in the same order every time.
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([name, n]) => `${name}=${n}`)
      .join(", ")
  : "none";

console.log(
  `fuzz: ${ran} runs across ${COUNT} seeds agreed (ref == VM, both codegens); ` +
    `${ticks} ticks compared (${okTicks} ok, ${traps} trapped); ` +
    `${skips.parse + skips.model + skips.tooLarge} seeds skipped ` +
    `(${skips.parse} unparsable, ${skips.model} not modelled, ${skips.tooLarge} too large).`,
);
console.log(`fuzz: ${refused} broken copies refused, each at the break`);
console.log(`fuzz: traps exercised — ${trapBreakdown}`);

if (skips.tooLarge > Math.max(MIN_TOO_LARGE, COUNT * MAX_TOO_LARGE)) {
  console.error(
    `\nfuzz: ${skips.tooLarge} of ${COUNT} programs do not fit in a module; ` +
      `some construct's code may grow faster than its source.`,
  );
  process.exit(3);
}

// Optional shrink guard: a generator that quietly stops producing runnable
// programs (so almost every tick traps on entry, or nothing compiles) would
// still "agree" and pass silently. If FUZZ_MIN_OK is set, require at least that
// many ok ticks — an absolute count, or a ratio of compared ticks when < 1.
if (MIN_OK != null) {
  const floor = MIN_OK < 1 ? Math.ceil(ticks * MIN_OK) : MIN_OK;
  if (okTicks < floor) {
    console.error(
      `\nFUZZ_MIN_OK: only ${okTicks} ok ticks (needed ${floor}); the generator may have shrunk.`,
    );
    process.exit(3);
  }
}
