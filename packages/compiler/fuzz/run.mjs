// Differential fuzzer (M17, M18, M31): generate random in-subset programs, run
// each on both the reference interpreter and the real wasm VM (both codegens),
// and assert they agree tick-by-tick on state, trap and draw commands.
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
// On agreement it prints a summary with a per-trap-name breakdown, so a run
// shows which error paths (div-by-zero, bad-global, step-limit, draw-overflow,
// call-overflow, stack-*) the generator actually exercised.
//
// A mismatch prints the seed, the codegen, the tick, and the diff, then exits
// non-zero. Re-run with that seed as startSeed and count 1 to reproduce:
//   node fuzz/run.mjs 1 <seed>

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { compile, CompileError } from "../src/index.js";
import { Reference } from "./reference.js";
import { generate, tsParseRejects } from "./generate.js";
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

const wasmModule = await WebAssembly.compile(await readFile(WASM));

let ran = 0;
let skipped = 0;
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
    // M45-C: exercise the FUSE emit pass (handler semantic merging) on one of the
    // two codegens per seed, so the VM's h_fuse + opaque-key path is checked
    // against the reference interpreter over the whole generated corpus. The
    // reference models `.ts2` source, not bytecode, so FUSE needs no ref-side
    // change — it must simply agree. Alternating by `flatten` keeps both the
    // fuse-on and fuse-off byte shapes covered without doubling the run count.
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
      // above: skip this seed rather than crash the whole run. (The rotating
      // seed window means which seeds hit this varies run to run.)
      if (/code too large for u16 jump targets/.test(e.message)) {
        skipped++;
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
    `${ticks} ticks compared (${okTicks} ok, ${traps} trapped); ${skipped} seeds skipped.`,
);
console.log(`fuzz: traps exercised — ${trapBreakdown}`);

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
