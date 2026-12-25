// Protection-report CLI (M54 feature, M57 standalone runner).
//
//   node bench/protection-report/run.mjs             # report for a demo program
//   node bench/protection-report/run.mjs --file x.ts2
//   node bench/protection-report/run.mjs --json [--out report.json]
//
// Completes the measurement trilogy's one-command entry points (alongside
// `certify` and `deobf-cost`): prints WHAT obfuscation a compile applied. M54
// shipped this as a Vite-plugin option (`report: true`) with an exported
// formatReport; this runner reuses that SAME exported function so the terminal,
// the plugin build log and the playground pane never disagree on wording.
//
// Unlike certify/deobf-cost this needs NEITHER the VM wasm NOR Z3 — the report is
// a pure compiler side channel (compile() returns `result.report`), so emitted
// bytes are unchanged and nothing here ships (bench/ is excluded from `files`).

import { readFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile } from "../../src/index.js";
// Reuse the plugin's exported formatter: single source of truth for the wording
// (labels, the "plaintext immediates surviving" line, the honest-limit caveat).
import { formatReport } from "../../../vite-plugin/src/index.js";

// A representative program when no --file is given: state, a branch, arithmetic
// the obfuscation inflates, and a draw — so the report has non-trivial counts.
const DEMO_SRC = `
  let x: i32;
  let y: i32;
  let frame: i32;
  export function tick(): void {
    frame = frame + 1;
    x = (x + frame) * 3 ^ (y & 0x5f5f);
    if (x > 1000) {
      y = y + 1;
      x = x - 1000;
    } else {
      y = y ^ (x | frame);
    }
    clear(frame & 63);
    rect(x & 255, y & 255, 8, 8, (x ^ y) & 15);
  }
`;

async function main() {
  const args = process.argv.slice(2);
  const fileArg = args.indexOf("--file");
  const outArg = args.indexOf("--out");
  const asJson = args.includes("--json");

  const file = fileArg >= 0 ? resolve(process.cwd(), args[fileArg + 1]) : "demo.ts2";
  const source = fileArg >= 0 ? await readFile(file, "utf8") : DEMO_SRC;

  // Pinned seeds keep the output stable run-to-run (the report is deterministic
  // for fixed seeds). keyB stays the public default — we are showing WHAT was
  // applied, not protecting a release; compile() does not fail-closed (that guard
  // is in the plugin, M39).
  const result = compile(source, {
    seed: 1,
    layoutSeed: 2,
    flattenSeed: 3,
    hashSeed: 0,
    keyB: 123,
  });

  if (outArg >= 0) {
    const out = resolve(process.cwd(), args[outArg + 1]);
    writeFileSync(out, JSON.stringify({ source: file, ...result.report }, null, 2) + "\n");
    console.error(`wrote ${out}`);
  }

  if (asJson) {
    console.log(JSON.stringify({ source: file, ...result.report }, null, 2));
  } else {
    console.log(formatReport(file, result.report));
  }
  process.exit(0);
}

main();
