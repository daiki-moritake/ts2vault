// Runnable EQUIVALENCE CERTIFICATE for the quiz-grading recipe (M55/M57).
//
//   npm run build:vm                                   # once, builds the VM wasm
//   node examples/recipes/quiz-grading/certify.mjs     # needs Z3 (a devDependency)
//
// verify.mjs proves this recipe computes the documented scores on hand-picked
// inputs. This goes further: it runs the project's build-time equivalence
// certificate on THIS recipe's real .ts2 — "did all the obfuscation silently
// break the grading logic?" — over the same honest two halves the trilogy uses:
//   (1) DIFFERENTIAL: an independent AST reference interpreter vs the real VM,
//       compiled with the SHIPPING options, over N seeds × T ticks.
//   (2) SMT: Z3 proves the obfuscation layers preserve straight-line arithmetic
//       kernels over all inputs.
// It is EVIDENCE + a bounded proof, not a claim the whole program is proven
// equivalent — the printed honest-limit says exactly what it does and doesn't cover.
//
// Dev-only, like verify.mjs: nothing here ships (recipes are examples, and the
// certificate core lives under the compiler's bench/, excluded from the package).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { VaultModule } from "../../../packages/runtime/src/index.js";
import { certify } from "../../../packages/compiler/bench/equivalence-cert/certify.mjs";
import { createZ3 } from "../../../packages/compiler/test-support/z3.js";

const here = dirname(fileURLToPath(import.meta.url));
const WASM = resolve(
  here,
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
);

const source = readFileSync(resolve(here, "quiz.ts2"), "utf8");
const wasmModule = await WebAssembly.compile(readFileSync(WASM));

// A FRESH wasm instance per call: the differential harness rebuilds the VM after
// each trap and needs independent linear memory (sharing one loadVm() instance
// would leak state across rebuilds). Mirrors fuzz/run.mjs's factory.
const makeVm = (res) => {
  const inst = new WebAssembly.Instance(wasmModule, {});
  return VaultModule.create(
    { exports: inst.exports, memory: inst.exports.memory },
    res.module,
    res.seed,
    res.globalIndex,
  );
};

const Z3 = await createZ3("ts2vault-recipe-quiz-cert");

const cert = await certify(source, makeVm, Z3);

const mark = (ok) => (ok ? "PASS" : "FAIL");
console.log(`quiz-grading equivalence certificate — ${mark(cert.ok)}`);
console.log(
  `  differential: ${cert.differential.seedsOk}/${cert.differential.seedsRun} seeds agreed, ` +
    `${cert.differential.totalTicksCompared} ticks compared ` +
    `(${cert.differential.totalTraps} trapped & recovered)`,
);
console.log(
  `  sensitivity : ${mark(cert.differential.sensitivityCheck.plantedMiscompileCaught)} ` +
    `(a planted miscompile was caught by the same harness — the agreement is real)`,
);
console.log(
  `  SMT: ${cert.smt.proven}/${cert.smt.attempted} arithmetic kernels proven over all inputs ` +
    `(floor ${cert.smt.minProven}, skipped ${cert.smt.skipped})`,
);
console.log(`  --- honest limit ---\n  ${cert.limits}`);

process.exit(cert.ok ? 0 : 1);
