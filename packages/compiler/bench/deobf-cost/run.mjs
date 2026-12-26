// De-obfuscation-cost report + baseline regenerator (M53).
//
//   node bench/deobf-cost/run.mjs            # print the report
//   node bench/deobf-cost/run.mjs --update   # rewrite baseline.json
//   node bench/deobf-cost/run.mjs --json     # machine-readable report to stdout
//   node bench/deobf-cost/run.mjs --fuse-rate 0.125 --weave-rate 0.015625
//                                            # what other rates would give
//
// The gate (test/deobf-cost.test.js) compares a fresh measurement with the committed
// baseline.json, and checks that the documents quote its headline. Regenerate the
// baseline ONLY when an intentional change moves the numbers, and review the diff: a
// DROP means there is less obfuscation in the modules people ship.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createZ3 } from "../../test-support/z3.js";
import { measureKernels, KERNEL_BUILDS, KERNEL_CONFIGS, KERNEL_OPS } from "./kernels.mjs";
import { mean, measurePrograms, PROGRAM_BUILDS } from "./programs.mjs";

const BASELINE_PATH = fileURLToPath(new URL("./baseline.json", import.meta.url));
const round = (n) => Math.round(n * 100) / 100;
const roundAll = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, round(v)]));
const mapValues = (o, f) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));

const args = process.argv.slice(2);
const x = (n) => `${n.toFixed(2)}x`;
const row = (cells, widths) => console.log(cells.map((c, i) => c.padEnd(widths[i])).join(""));
function printPrograms(programs) {
  const P = [18, 9, 18, 24];
  row(["program", "mean", "single builds", "module bytes (without)"], P);
  for (const [name, p] of Object.entries(programs)) {
    row([name, x(p.growth), `${x(p.p5)} - ${x(p.p95)}`, `${p.bytes} (${p.bytesWithout})`], P);
  }
  row(["all programs", x(mean(Object.values(programs).map((p) => p.growth)))], P);
}

const rates = {};
for (const [flag, option] of [
  ["--fuse-rate", "fuseRate"],
  ["--weave-rate", "weaveRate"],
]) {
  if (args.includes(flag)) rates[option] = Number(args[args.indexOf(flag) + 1]);
}
if (Object.keys(rates).length) {
  if (args.includes("--update")) throw new Error("the baseline is for the default rates");
  console.log(`NOT a default build: compile() with ${JSON.stringify(rates)}\n`);
  printPrograms(measurePrograms({ options: rates }));
  process.exit(0);
}

const programs = measurePrograms();
const kernels = await measureKernels(await createZ3("ts2vault-deobf-cost"));
const report = {
  defaultBuilds: {
    metric: "VM instructions, relative to the same build without FUSE and weaving",
    buildsPerProgram: PROGRAM_BUILDS,
    meanGrowth: round(mean(Object.values(programs).map((p) => p.growth))),
    programs: mapValues(programs, roundAll),
  },
  isolatedOperation: {
    metric: "values to compute for one `a OP b`, dead filler and FUSE key included",
    buildsPerOp: KERNEL_BUILDS,
    ...mapValues(kernels, (ops) => mapValues(ops, roundAll)),
  },
};

if (args.includes("--update")) {
  writeFileSync(BASELINE_PATH, JSON.stringify(report, null, 2) + "\n");
  console.error(`wrote ${BASELINE_PATH}`);
} else if (args.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log("What FUSE and weaving add to a default build (compile() with no options)");
  console.log("VM instructions, relative to the same build without the two layers;");
  console.log(
    `${PROGRAM_BUILDS} builds per program, "single builds" is the 5th to 95th percentile\n`,
  );
  printPrograms(programs);

  const { baseline } = report.isolatedOperation;
  console.log("\nOne operation on its own: values to compute to get back to `a OP b` (3 if bare)");
  console.log(
    `mean / median / max of ${KERNEL_BUILDS} builds, and the mean relative to "layers off"\n`,
  );
  const K = [6, 20, 28, 28];
  row(["op", "layers off", "in a loop", "outside loops"], K);
  for (const op of KERNEL_OPS) {
    const cell = (config) => {
      const s = report.isolatedOperation[config][op];
      const ratio = config === "baseline" ? "" : `  ${x(s.mean / baseline[op].mean)}`;
      return `${s.mean.toFixed(1)} / ${s.median} / ${s.max}${ratio}`;
    };
    row([op, ...Object.keys(KERNEL_CONFIGS).map(cell)], K);
  }
  console.log(
    "\nHONEST LIMIT: these are amounts of emitted code, not a time, a price or a measure\n" +
      "of difficulty. They do not cover flattening, the opcode permutation or encryption.\n" +
      "Whoever has the VM's semantics folds the added arithmetic away automatically, and\n" +
      "dynamic instruction-level tracing is not prevented (docs/security.md §7).",
  );
}
process.exit(0);
