// Everything the fuzzer checks on one seed (M17, M18, M31): the program of that seed on
// the reference interpreter against the real wasm VM, in both codegens, and then a few
// broken copies of it that the compiler must refuse.
//
// The result depends on the seed alone, never on what was checked before it. So run.mjs
// may split a run over several processes, and a failing seed fails again on its own.

import { readFile } from "node:fs/promises";
import { compile, CompileError } from "../src/index.js";
import { Reference } from "./reference.js";
import { generate, tsParseRejects } from "./generate.js";
import { corrupt, checkRefused } from "./corrupt.js";
import { differential } from "./differential.js";
import { VaultModule } from "../../runtime/src/index.js";

const WASM = new URL(
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
  import.meta.url,
);

// Broken copies checked per program.
const CORRUPT_PER_SEED = 4;

/**
 * What one seed gave. Plain data, so that it can be sent between processes.
 * @typedef {object} SeedResult
 * @property {number} seed
 * @property {number} ran  comparisons made (one per codegen)
 * @property {number} ticks  ticks compared
 * @property {number} traps  how many of them trapped
 * @property {Record<string, number>} trapCounts  the same, by trap name
 * @property {number} refused  broken copies the compiler refused at the break
 * @property {"parse" | "model" | "tooLarge" | null} skipped  why it was not compared
 * @property {{ code: number, message: string } | null} failure  the exit code and the text
 *   to end the run with
 */

/**
 * @param {{ ticks: number }} opts  ticks compared per program
 * @returns {Promise<(seed: number) => Promise<SeedResult>>}
 */
export async function seedChecker({ ticks }) {
  const wasmModule = await WebAssembly.compile(await readFile(WASM));

  return async (seed) => {
    /** @type {SeedResult} */
    const result = {
      seed,
      ran: 0,
      ticks: 0,
      traps: 0,
      trapCounts: {},
      refused: 0,
      skipped: null,
      failure: null,
    };
    try {
      await check(seed, { wasmModule, ticks, result });
    } catch (e) {
      // Not a finding but a crash of the check itself. Name the seed all the same.
      result.failure = { code: 1, message: `\nCRASHED seed=${seed}\n${e?.stack ?? e}\n` };
    }
    return result;
  };
}

async function check(s, { wasmModule, ticks, result }) {
  const src = generate(s);

  // Skip a seed whose source TypeScript itself cannot parse. The generator can
  // emit valid-intent code that hits a TS parser ambiguity (e.g. `<` or `<<`
  // followed by `(((... >`, read as a type-argument list). The compiler uses
  // the TS parser, so it would reject such a program — but that is a property
  // of TS's grammar, not a miscompile, and the reference would not model it
  // either. Only compare programs TS accepts.
  if (tsParseRejects(src)) {
    result.skipped = "parse";
    return;
  }

  // If a generated program steps outside what the reference models, skip the
  // seed (a generator limit, not a compiler bug).
  try {
    new Reference(src);
  } catch {
    result.skipped = "model";
    return;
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
      // apart, and too many of them fail the run (see the end of run.mjs).
      if (/code too large for u16 jump targets/.test(e.message)) {
        result.skipped = "tooLarge";
        return;
      }
      if (e instanceof CompileError) {
        // The reference accepted a program the compiler rejects: a real gap
        // between the two models worth seeing, but not a miscompile.
        result.failure = {
          code: 2,
          message: `\n[seed ${s}] compiler rejected an in-subset program:\n${e.message}\n--- source ---\n${src}\n`,
        };
        return;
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
    const r = await differential(src, makeVm, { ticks, seed: s, hashSeed: 0x51ed + s });
    if (!r.ok) {
      result.failure = {
        code: 1,
        message: `\nMISMATCH seed=${s} flatten=${flatten} fuse=${fuse} tick=${r.tick}\n  ${r.msg}\n--- source ---\n${src}\n`,
      };
      return;
    }
    result.ran++;
    result.ticks += r.ticks;
    result.traps += r.traps;
    for (const [name, n] of Object.entries(r.trapCounts)) {
      result.trapCounts[name] = (result.trapCounts[name] || 0) + n;
    }
  }

  for (let k = 0; k < CORRUPT_PER_SEED; k++) {
    const bad = corrupt(src, s * CORRUPT_PER_SEED + k);
    // Refusing is the frontend's work: the plain lowering is enough here.
    const wrong = checkRefused((text) => compile(text, { flatten: false }), CompileError, bad);
    if (wrong) {
      result.failure = {
        code: 1,
        message: `\nNOT REFUSED seed=${s}: an invalid fragment ${wrong}\n  fragment: ${bad.what}\n--- source ---\n${bad.src}\n`,
      };
      return;
    }
    result.refused++;
  }
}
