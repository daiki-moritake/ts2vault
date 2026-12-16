// Differential fuzzer (M17, M18): generate random in-subset programs, run each
// on both the reference interpreter and the real wasm VM (both codegens), and
// assert they agree tick-by-tick on state, trap and draw commands.
//
//   node fuzz/run.mjs [count] [startSeed]
//
// A mismatch prints the seed, the codegen, the tick, and the diff, then exits
// non-zero. Re-run with that seed as startSeed and count 1 to reproduce.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { compile, CompileError } from "../src/index.js";
import { Reference } from "./reference.js";
import { generate, tsParseRejects } from "./generate.js";
import { differential } from "./differential.js";
import { VaultModule } from "../../runtime/src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const WASM = resolve(here, "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm");

const COUNT = Number(process.argv[2] || 400);
const START = Number(process.argv[3] || 1);
const TICKS = 150;

const wasmModule = await WebAssembly.compile(await readFile(WASM));

let ran = 0;
let skipped = 0;
let ticks = 0;
let traps = 0;
for (let s = START; s < START + COUNT; s++) {
  const src = generate(s);

  // Skip a seed whose source TypeScript itself cannot parse. The generator can
  // emit valid-intent code that hits a TS parser ambiguity (e.g. `<` or `<<`
  // followed by `(((... >`, read as a type-argument list). The compiler uses
  // the TS parser, so it would reject such a program — but that is a property
  // of TS's grammar, not a miscompile, and the reference would not model it
  // either. Only compare programs TS accepts.
  if (tsParseRejects(src)) {
    skipped++;
    continue;
  }

  // If a generated program steps outside what the reference models, skip the
  // seed (a generator limit, not a compiler bug).
  try {
    new Reference(src);
  } catch {
    skipped++;
    continue;
  }

  for (const flatten of [true, false]) {
    let compiled;
    try {
      // Vary the flattener's block-merge cap across seeds (M21) so chain
      // merging is checked at every setting, not only the default.
      compiled = compile(src, { seed: 0x1234 + s, flatten, flattenChunk: 1 + (s % 6) });
    } catch (e) {
      if (e instanceof CompileError) {
        // The reference accepted a program the compiler rejects: a real gap
        // between the two models worth seeing, but not a miscompile.
        console.error(`\n[seed ${s}] compiler rejected an in-subset program:\n${e.message}\n--- source ---\n${src}\n`);
        process.exit(2);
      }
      throw e;
    }
    const { module, seed, globalIndex } = compiled;
    const makeVm = () => {
      const inst = new WebAssembly.Instance(wasmModule, {});
      return VaultModule.create({ exports: inst.exports, memory: inst.exports.memory }, module, seed, globalIndex);
    };
    const r = await differential(src, makeVm, { ticks: TICKS, seed: s });
    if (!r.ok) {
      console.error(`\nMISMATCH seed=${s} flatten=${flatten} tick=${r.tick}\n  ${r.msg}\n--- source ---\n${src}\n`);
      process.exit(1);
    }
    ran++;
    ticks += r.ticks;
    traps += r.traps;
  }
}

console.log(
  `fuzz: ${ran} runs across ${COUNT} seeds agreed (ref == VM, both codegens); ` +
    `${ticks} ticks compared (${traps} trapped); ${skipped} seeds skipped.`,
);
