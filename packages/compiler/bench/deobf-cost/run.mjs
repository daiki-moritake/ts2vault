// De-obfuscation-cost report + baseline regenerator (M53).
//
//   node bench/deobf-cost/run.mjs            # print the report
//   node bench/deobf-cost/run.mjs --update   # rewrite baseline.json
//   node bench/deobf-cost/run.mjs --json     # machine-readable report to stdout
//
// The committed baseline.json is the reference the CI regression gate
// (test/deobf-cost.test.js) checks against: if the obfuscated node-count ever
// falls toward the baseline, the obfuscation got easier to strip and the gate
// fails. Regenerate the baseline ONLY when an intentional obfuscation change
// moves the numbers, and review the diff — a DROP is a red flag.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { init } from "z3-solver";
import { measureAll, KERNEL_OPS, SEEDS } from "./kernels.mjs";

const BASELINE_PATH = fileURLToPath(new URL("./baseline.json", import.meta.url));

function round(n) {
  return Math.round(n * 10) / 10;
}

// Reduce the full measurement to the committed shape: per op, the baseline and
// obfuscated mean/min node-counts, and the ratio (obfuscated / baseline).
function toBaseline(all) {
  const ops = {};
  for (const op of KERNEL_OPS) {
    const base = all.baseline[op];
    const obf = all.obfuscated[op];
    ops[op] = {
      baselineMean: round(base.meanNodes),
      baselineMin: base.minNodes,
      obfuscatedMean: round(obf.meanNodes),
      obfuscatedMin: obf.minNodes,
      obfuscatedMax: obf.maxNodes,
      ratioMean: round(obf.meanNodes / base.meanNodes),
    };
  }
  return { seeds: SEEDS, metric: "symbolic-expression-node-count", ops };
}

const { Context } = await init();
const Z3 = Context("ts2vault-deobf-cost");
const all = await measureAll(Z3);
const report = toBaseline(all);

const args = process.argv.slice(2);
if (args.includes("--update")) {
  writeFileSync(BASELINE_PATH, JSON.stringify(report, null, 2) + "\n");
  console.error(`wrote ${BASELINE_PATH}`);
} else if (args.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log("De-obfuscation cost — symbolic expression-tree node count");
  console.log(`(mean over seeds ${SEEDS.join(", ")}; higher obfuscated = harder to strip)\n`);
  console.log("op    baseline  obfuscated(mean/max)  ratio");
  for (const op of KERNEL_OPS) {
    const o = report.ops[op];
    console.log(
      `${op.padEnd(5)} ${String(o.baselineMean).padStart(8)}  ` +
        `${String(o.obfuscatedMean).padStart(10)}/${String(o.obfuscatedMax).padEnd(4)}  ` +
        `${o.ratioMean}x`,
    );
  }
  console.log(
    "\nHONEST LIMIT: this measures the STATIC cost to reduce the lifted arithmetic\n" +
      "to a bare `a OP b` (opcode-set recovery, layout permutation, FUSE pool, opaque-\n" +
      "key folding). A full symbolic executor + SMT solver that already has the VM\n" +
      "semantics strips the lifted term in ~ms; dynamic instruction-level tracing is\n" +
      "not addressed (see docs/security.md §7).",
  );
}
process.exit(0);
