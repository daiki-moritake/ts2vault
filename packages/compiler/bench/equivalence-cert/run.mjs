// Equivalence-certificate CLI (M55).
//
//   node bench/equivalence-cert/run.mjs             # human-readable certificate
//   node bench/equivalence-cert/run.mjs --json      # machine-readable JSON
//   node bench/equivalence-cert/run.mjs --file x.ts2 [--out cert.json]
//
// Produces a build-time EQUIVALENCE CERTIFICATE for a .ts2 source: evidence that
// the obfuscated module still computes the same function as the source. Two
// honestly-labelled halves (see certify.mjs): a whole-program DIFFERENTIAL check
// (independent AST reference vs the real wasm VM, shipping options, N seeds) and
// an exhaustive SMT proof that the arithmetic-obfuscation LAYERS preserve value
// on straight-line kernels. It does NOT claim the program is proven equivalent,
// and it does not alter the emitted module.
//
// Dev-only: bench/ is excluded from the shipped package, z3-solver is a
// devDependency, and the wasm artifact must be built (npm run build:vm).

import { readFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { VaultModule } from "../../../runtime/src/index.js";
import { createZ3 } from "../../test-support/z3.js";
import { certify } from "./certify.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const WASM = resolve(
  here,
  "../../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
);

// A representative demo program when no --file is given: globals as state, a
// branch, arithmetic the obfuscation inflates, and a draw — enough that the
// differential half exercises control flow, state across ticks and draw commands.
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
    number(0, 0, frame, 7);
  }
`;

async function main() {
  const args = process.argv.slice(2);
  const fileArg = args.indexOf("--file");
  const outArg = args.indexOf("--out");
  const asJson = args.includes("--json");

  const source =
    fileArg >= 0 ? await readFile(resolve(process.cwd(), args[fileArg + 1]), "utf8") : DEMO_SRC;

  const wasmModule = await WebAssembly.compile(await readFile(WASM));
  // The VM factory differential() calls repeatedly: a FRESH instance each time
  // (it rebuilds the VM after every trap), built from the compile() result.
  const makeVm = (res) => {
    const inst = new WebAssembly.Instance(wasmModule, {});
    return VaultModule.create(
      { exports: inst.exports, memory: inst.exports.memory },
      res.module,
      res.seed,
      res.globalIndex,
    );
  };

  const Z3 = await createZ3("ts2vault-equivalence-cert");

  const cert = await certify(source, makeVm, Z3);

  if (outArg >= 0) {
    const out = resolve(process.cwd(), args[outArg + 1]);
    writeFileSync(out, JSON.stringify(cert, null, 2) + "\n");
    console.error(`wrote ${out}`);
  }

  if (asJson) {
    console.log(JSON.stringify(cert, null, 2));
  } else {
    printHuman(cert);
  }
  process.exit(cert.ok ? 0 : 1);
}

function printHuman(cert) {
  const d = cert.differential;
  const s = cert.smt;
  const mark = (ok) => (ok ? "PASS" : "FAIL");
  console.log(`ts2vault equivalence certificate — ${mark(cert.ok)}\n`);

  console.log(`[1] DIFFERENTIAL (independent oracle vs shipped VM) — ${mark(d.ok)}`);
  console.log(`      oracle           : ${d.oracle}`);
  console.log(`      config           : ${d.config}`);
  console.log(`      seeds agreed     : ${d.seedsOk} / ${d.seedsRun}`);
  console.log(
    `      ticks compared   : ${d.totalTicksCompared} (${d.totalTraps} trapped & recovered)`,
  );
  console.log(
    `      traps exercised  : ${d.trapsExercised.length ? d.trapsExercised.join(", ") : "none"}`,
  );
  console.log(
    `      coverage floor   : ${d.minOkTicks} ok ticks/seed (low-coverage seeds: ${d.lowCoverageSeeds.length ? d.lowCoverageSeeds.join(", ") : "none"})`,
  );
  const sc = d.sensitivityCheck;
  if (sc) {
    console.log(
      `      sensitivity      : ${sc.plantedMiscompileCaught ? "PASS" : "FAIL"} — planted-miscompile VM ${sc.plantedMiscompileCaught ? `caught at tick ${sc.caughtAtTick}` : "WENT UNDETECTED (comparison is vacuous)"}`,
    );
  }
  if (d.failures.length) {
    for (const f of d.failures)
      console.log(`      MISMATCH seed ${f.seed} tick ${f.tick}: ${f.msg}`);
  }

  console.log(`\n[2] SMT (arithmetic-obfuscation layers preserve value) — ${mark(s.ok)}`);
  console.log(`      domain           : ${s.domain}`);
  console.log(
    `      kernels proven   : ${s.proven} / ${s.attempted} (floor: ${s.minProven}, skipped: ${s.skipped})`,
  );
  console.log(`      kernels tried    : ${s.kernelsAttempted.join(", ")}`);
  if (s.failures.length) {
    for (const f of s.failures)
      console.log(`      ${f.op} seed ${f.seed}: ${f.status} ${f.model || f.reason || ""}`);
  }
  for (const k of s.skippedKernels)
    console.log(`      ${k.op} seed ${k.seed}: skipped, ${k.reason}`);

  console.log(`\n--- honest limit ---`);
  console.log(cert.limits);
}

main();
