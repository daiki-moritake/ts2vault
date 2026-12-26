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

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { compile, CompileError } from "../src/index.js";
import { Reference } from "./reference.js";
import { generate, tsParseRejects } from "./generate.js";
import { corrupt, checkRefused } from "./corrupt.js";
import { differential } from "./differential.js";
import { VaultModule } from "../../runtime/src/index.js";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    [
      "Differential fuzzer: reference interpreter vs real wasm VM, both codegens.",
      "",
      "  node fuzz/run.mjs [count] [startSeed]",
      "",
      "Env (CLI args win): FUZZ_COUNT, FUZZ_START, FUZZ_TICKS, FUZZ_MIN_OK.",
      "Reproduce a mismatch: node fuzz/run.mjs 1 <seed>",
    ].join("\n"),
  );
  process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));
const WASM = resolve(
  here,
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
);

const COUNT = Number(process.argv[2] ?? process.env.FUZZ_COUNT ?? 400);
const START = Number(process.argv[3] ?? process.env.FUZZ_START ?? 1);
const TICKS = Number(process.env.FUZZ_TICKS ?? 150);
const MIN_OK = process.env.FUZZ_MIN_OK != null ? Number(process.env.FUZZ_MIN_OK) : null;

// A count that is not a number would check nothing and still report success.
for (const [name, value, least] of [
  ["count", COUNT, 1],
  ["start seed", START, 0],
  ["FUZZ_TICKS", TICKS, 1],
]) {
  if (Number.isSafeInteger(value) && value >= least) continue;
  console.error(`fuzz: the ${name} must be a whole number of at least ${least}`);
  process.exit(3);
}
if (MIN_OK != null && !(MIN_OK >= 0)) {
  console.error("fuzz: FUZZ_MIN_OK must be a number of at least 0");
  process.exit(3);
}

const wasmModule = await WebAssembly.compile(await readFile(WASM));

// Broken copies checked per program.
const CORRUPT_PER_SEED = 4;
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

seedLoop: for (let s = START; s < START + COUNT; s++) {
  const src = generate(s);

  // Skip a seed whose source TypeScript itself cannot parse. The generator can
  // emit valid-intent code that hits a TS parser ambiguity (e.g. `<` or `<<`
  // followed by `(((... >`, read as a type-argument list). The compiler uses
  // the TS parser, so it would reject such a program — but that is a property
  // of TS's grammar, not a miscompile, and the reference would not model it
  // either. Only compare programs TS accepts.
  if (tsParseRejects(src)) {
    skips.parse++;
    continue;
  }

  // If a generated program steps outside what the reference models, skip the
  // seed (a generator limit, not a compiler bug).
  try {
    new Reference(src);
  } catch {
    skips.model++;
    continue;
  }

  for (const flatten of [true, false]) {
    // M45-C/E: exercise the FUSE emit pass (handler semantic merging). FUSE is now
    // ON by default, but the fuzzer pins `fuse` explicitly per seed so BOTH shapes
    // stay covered — alternating with `flatten` checks the h_fuse + opaque-key path
    // (fuse-on) and the fuse-off path over the whole corpus without doubling runs.
    // The reference models `.ts2` source, not bytecode, so FUSE needs no ref-side
    // change — it must simply agree.
    const fuse = flatten;
    let compiled;
    try {
      // Vary the flattener's block-merge cap across seeds (M21) so chain
      // merging is checked at every setting, not only the default. A per-seed
      // hashSeed (M43-B) exercises the keyed hash() finalizer — the reference
      // must use the SAME key, so it is threaded into differential() below.
      compiled = compile(src, {
        seed: 0x1234 + s,
        hashSeed: 0x51ed + s,
        layoutSeed: Math.imul(s, 0x2c1b3c6d),
        flattenSeed: Math.imul(s, 0x297a2d39),
        flatten,
        flattenChunk: 1 + (s % 6),
        fuse,
      });
    } catch (e) {
      // The generator can emit a program so large its assembled code exceeds the
      // u16 jump-target limit (65535 bytes). That is a HARD, documented compiler
      // constraint (assembler.js Pass 1), not a miscompile — a real game's logic
      // is nowhere near it, and the obfuscation passes only add to an already
      // over-limit baseline. Treat it like the tsParseRejects / Reference skips
      // above: skip this seed rather than crash the whole run. They are counted
      // apart, and too many of them fail the run (see the end).
      if (/code too large for u16 jump targets/.test(e.message)) {
        skips.tooLarge++;
        continue seedLoop;
      }
      if (e instanceof CompileError) {
        // The reference accepted a program the compiler rejects: a real gap
        // between the two models worth seeing, but not a miscompile.
        console.error(
          `\n[seed ${s}] compiler rejected an in-subset program:\n${e.message}\n--- source ---\n${src}\n`,
        );
        process.exit(2);
      }
      throw e;
    }
    const { module, seed, globalIndex } = compiled;
    const makeVm = () => {
      const inst = new WebAssembly.Instance(wasmModule, {});
      return VaultModule.create(
        { exports: inst.exports, memory: inst.exports.memory },
        module,
        seed,
        globalIndex,
      );
    };
    const r = await differential(src, makeVm, { ticks: TICKS, seed: s, hashSeed: 0x51ed + s });
    if (!r.ok) {
      console.error(
        `\nMISMATCH seed=${s} flatten=${flatten} fuse=${fuse} tick=${r.tick}\n  ${r.msg}\n--- source ---\n${src}\n`,
      );
      process.exit(1);
    }
    ran++;
    ticks += r.ticks;
    traps += r.traps;
    for (const [name, n] of Object.entries(r.trapCounts)) {
      trapTotals[name] = (trapTotals[name] || 0) + n;
    }
  }

  for (let k = 0; k < CORRUPT_PER_SEED; k++) {
    const bad = corrupt(src, s * CORRUPT_PER_SEED + k);
    // Refusing is the frontend's work: the plain lowering is enough here.
    const wrong = checkRefused((text) => compile(text, { flatten: false }), CompileError, bad);
    if (wrong) {
      console.error(
        `\nNOT REFUSED seed=${s}: an invalid fragment ${wrong}\n  fragment: ${bad.what}\n--- source ---\n${bad.src}\n`,
      );
      process.exit(1);
    }
    refused++;
  }
}

const okTicks = ticks - traps;
const trapBreakdown = Object.keys(trapTotals).length
  ? Object.entries(trapTotals)
      .sort((a, b) => b[1] - a[1])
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
