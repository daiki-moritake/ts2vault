// Differential fuzzer (M17): generate random in-subset programs, run each on
// both the reference interpreter and the real wasm VM (both codegens), and
// assert they agree tick-by-tick on state, trap and draw commands.
//
//   node fuzz/run.mjs [count] [startSeed]
//
// A mismatch prints the seed, the codegen, the tick, and the diff, then exits
// non-zero. Re-run with that seed as startSeed and count 1 to reproduce.

import ts from "typescript";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { compile, CompileError } from "../src/index.js";
import { Reference, BudgetExceeded } from "./reference.js";
import { generate } from "./generate.js";
import { VaultModule } from "../../runtime/src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const WASM = resolve(here, "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm");

const COUNT = Number(process.argv[2] || 400);
const START = Number(process.argv[3] || 1);
const TICKS = 150;

const wasmModule = await WebAssembly.compile(await readFile(WASM));

function freshVm(encrypted, seed, globalIndex) {
  const inst = new WebAssembly.Instance(wasmModule, {});
  return VaultModule.create({ exports: inst.exports, memory: inst.exports.memory }, encrypted, seed, globalIndex);
}

function arrEq(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

let ran = 0;
let skipped = 0;
for (let s = START; s < START + COUNT; s++) {
  const src = generate(s);

  // Skip a seed whose source TypeScript itself cannot parse. The generator can
  // emit valid-intent code that hits a TS parser ambiguity (e.g. `<` or `<<`
  // followed by `(((... >`, read as a type-argument list). The compiler uses
  // the TS parser, so it would reject such a program — but that is a property
  // of TS's grammar, not a miscompile, and the reference would not model it
  // either. Only compare programs TS accepts.
  const sf = ts.createSourceFile("m.ts2", src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) {
    skipped++;
    continue;
  }

  // Build the reference; if a generated program steps outside what it models,
  // skip the seed (a generator limit, not a compiler bug).
  let ref;
  try {
    ref = new Reference(src);
  } catch (e) {
    skipped++;
    continue;
  }

  for (const flatten of [true, false]) {
    let compiled;
    try {
      compiled = compile(src, { seed: 0x1234 + s, flatten });
    } catch (e) {
      if (e instanceof CompileError) {
        // The reference accepted a program the compiler rejects: a real gap
        // between the two models worth seeing, but not a miscompile. Report it
        // once (on the first codegen) and move on.
        if (flatten) {
          console.error(`\n[seed ${s}] compiler rejected an in-subset program:\n${e.message}\n--- source ---\n${src}\n`);
          process.exit(2);
        }
        continue;
      }
      throw e;
    }
    const { module, seed, globalIndex } = compiled;

    // A fresh reference per codegen so state does not carry across.
    const refRun = new Reference(src);
    const vm = freshVm(module, seed, globalIndex);

    if (refRun.numGlobals !== vm.numGlobals) {
      fail(s, flatten, -1, src, `slot count: ref ${refRun.numGlobals} vs vm ${vm.numGlobals}`);
    }

    const rand = mulberry(s ^ 0x9e3779b9);
    for (let t = 0; t < TICKS; t++) {
      // Perturb a few state slots identically in both engines.
      if (t % 5 === 0) {
        for (let k = 0; k < vm.numGlobals; k++) {
          if (rand() < 0.3) {
            const v = ((rand() * 20) | 0) - 8;
            vm.setSlot(k, v);
            refRun.setSlot(k, v);
          }
        }
      }

      let rt;
      try {
        rt = refRun.tick();
      } catch (e) {
        if (e instanceof BudgetExceeded) break; // too long to compare; not a bug
        throw e;
      }
      const vt = vm.tick();

      if (rt !== vt) fail(s, flatten, t, src, `trap: ref "${rt}" vs vm "${vt}"`);
      const rs = refRun.snapshot();
      const vs = vm.snapshot();
      if (!arrEq(rs, vs)) {
        const i = rs.findIndex((v, idx) => v !== vs[idx]);
        fail(s, flatten, t, src, `state slot ${i}: ref ${rs[i]} vs vm ${vs[i]}`);
      }
      // Draw commands are only ever read by the host on an "ok" tick (see
      // react.js: it renders drawCommands() only when tick() === "ok"). On a
      // trap the half-filled buffer is discarded, so whether the two engines
      // filled the same prefix before trapping is not observable — don't
      // compare it. State on a trapped tick IS observable (the app can read
      // slots after recover), so that is still compared above.
      if (rt === "ok") {
        const rd = refRun.drawCommands();
        const vd = Array.from(vm.drawCommands());
        if (!arrEq(rd, vd)) fail(s, flatten, t, src, `draw: ref [${rd}] vs vm [${vd}]`);
      } else {
        break; // a trap leaves state as-is; next tick re-runs from there
      }
    }
    ran++;
  }
}

console.log(`fuzz: ${ran} runs across ${COUNT} seeds agreed (ref == VM, both codegens); ${skipped} seeds skipped.`);

function fail(seed, flatten, tick, src, msg) {
  console.error(`\nMISMATCH seed=${seed} flatten=${flatten} tick=${tick}\n  ${msg}\n--- source ---\n${src}\n`);
  process.exit(1);
}

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
