// One of the processes run.mjs splits a run over (FUZZ_JOBS). It gets one seed at a time
// from pool.js and answers with the result.
//
//   node fuzz/worker.mjs <ticks>      (only as a child process, with an IPC channel)

import { seedChecker } from "./check-seed.js";

const check = await seedChecker({ ticks: Number(process.argv[2]) });

// Without its parent nobody waits for an answer, so stop quietly.
const send = (message) => process.send(message, (error) => error && process.exit(1));
process.on("disconnect", () => process.exit());
process.on("message", async (seed) => send(await check(seed)));
send("ready");
