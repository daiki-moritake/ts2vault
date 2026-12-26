// M38: per-tick step-count benchmark.
//
// Measures the deterministic execution cost (interpreter steps per tick, read
// from the VM's `k()` export) of a few representative .ts2 programs under each
// obfuscation layer, so the cost of flattening / MBA / dummy-op weaving is a
// number instead of a guess. This is a DEV tool (like fuzz/): it is not shipped
// and runs the real wasm VM.
//
// Usage:
//   node packages/compiler/bench/steps.mjs            # default: a few seeds
//   node packages/compiler/bench/steps.mjs --seeds 8  # average over N seeds
//   node packages/compiler/bench/steps.mjs --json     # machine-readable output
//
// Each row reports mean steps/tick for a (program, config) pair. "config" turns
// one layer at a time off against the full build so each layer's marginal cost
// is visible. Obfuscation seeds vary per run; averaging over several seeds keeps
// the number stable despite per-seed randomness in MBA/weave/flatten.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { compile } from "../src/index.js";
import { loadVm, VaultModule } from "../../runtime/src/index.js";

const WASM_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
);

// Representative programs: a hot counter loop, a branch-heavy update, and some
// arithmetic the MBA passes rewrite. Each exposes `n` as a loop bound so we can
// drive a known amount of work per tick. FUSE and weaving go easy on loops, so the
// last one, a recipe without any, is where they are applied in full.
const PROGRAMS = {
  // A straight counting loop: the classic hot loop whose per-iteration cost the
  // obfuscation layers inflate.
  "counter-loop": {
    src: `
      let acc: i32;
      let n: i32;
      export function tick(): void {
        acc = 0;
        for (let i = 0; i < n; i = i + 1) {
          acc = acc + i * 2 - 1;
        }
      }
    `,
    inputs: { n: 50 },
  },
  // Branch- and bitwise-heavy: exercises compare/jump + the XOR/shift MBA.
  "branchy-bits": {
    src: `
      let out: i32;
      let n: i32;
      export function tick(): void {
        out = 0;
        for (let i = 0; i < n; i = i + 1) {
          if ((i & 1) === 0) { out = out ^ (i << 2); }
          else { out = out + (i >>> 1); }
        }
      }
    `,
    inputs: { n: 50 },
  },
  // Divide/modulo-heavy: exercises the DIV/MOD MBA (M34).
  divmod: {
    src: `
      let out: i32;
      let n: i32;
      export function tick(): void {
        out = 0;
        for (let i = 1; i <= n; i = i + 1) {
          out = out + (1000 / i) % 7;
        }
      }
    `,
    inputs: { n: 50 },
  },
  "pricing-rules": {
    src: await readFile(
      new URL("../../../examples/recipes/pricing-rules/pricing.ts2", import.meta.url),
      "utf8",
    ),
    inputs: { subtotalCents: 15000, itemCount: 12, coupon: 1001 },
  },
};

// Configs: the full build, then each layer turned off in isolation. Comparing a
// layer-off config to "full" gives that layer's marginal step cost. (MBA and
// const-split are seed-driven and have no public on/off flag; they are part of
// "full" and we isolate the flags the compiler exposes: flatten, weave, fuse.)
// `fuse` is ON by default (M45-E), so it is pinned explicitly here — "full"
// includes it and "no-fuse" turns only it off, keeping each layer's cost clean.
// "neither" is without FUSE and weaving, the two layers that only add instructions.
const CONFIGS = {
  full: { flatten: true, weave: true, fuse: true },
  "no-fuse": { flatten: true, weave: true, fuse: false },
  "no-weave": { flatten: true, weave: false, fuse: true },
  neither: { flatten: true, weave: false, fuse: false },
  "no-flatten": { flatten: false, weave: true, fuse: true },
  straight: { flatten: false, weave: false, fuse: false },
};

function parseArgs(argv) {
  const out = { seeds: 4, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--seeds") out.seeds = Math.max(1, parseInt(argv[++i], 10) || 1);
    else if (argv[i] === "--json") out.json = true;
    else if (argv[i] === "--help") out.help = true;
  }
  return out;
}

// Run one tick of (program, config, seed) through the real VM, returning the
// step count the VM reports for that tick.
async function measure(vm, program, config, seed) {
  const compiled = compile(program.src, {
    ...config,
    seed,
    layoutSeed: seed ^ 0x9e3779b9,
    flattenSeed: seed ^ 0x85ebca6b,
  });
  const m = VaultModule.create(
    vm,
    compiled.module,
    compiled.seed,
    compiled.globalIndex,
    compiled.nonce,
  );
  for (const [k, v] of Object.entries(program.inputs)) m.set(k, v);
  const r = m.tick();
  if (r !== "ok") throw new Error(`tick trapped (${r}) for ${JSON.stringify(config)} seed ${seed}`);
  return m.lastTickSteps;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: node packages/compiler/bench/steps.mjs [--seeds N] [--json]");
    return;
  }
  const bytes = await readFile(WASM_PATH);
  const rows = [];
  for (const [progName, program] of Object.entries(PROGRAMS)) {
    const perConfig = {};
    for (const [cfgName, config] of Object.entries(CONFIGS)) {
      let total = 0;
      for (let s = 0; s < args.seeds; s++) {
        // A fresh VM per measurement so one module's state never bleeds in.
        const vm = await loadVm(new Uint8Array(bytes));
        total += await measure(vm, program, config, 0x1000 + s);
      }
      perConfig[cfgName] = Math.round(total / args.seeds);
    }
    rows.push({ program: progName, ...perConfig });
  }

  if (args.json) {
    console.log(JSON.stringify({ seeds: args.seeds, rows }, null, 2));
    return;
  }

  // Pretty table: program, then each config's mean steps/tick, plus the two
  // layer costs as deltas vs. the straight build.
  const cfgNames = Object.keys(CONFIGS);
  const pad = (s, w) => String(s).padEnd(w);
  const padL = (s, w) => String(s).padStart(w);
  const PW = 16;
  // Widen each data column to the widest config header so nothing runs together.
  const CW = Math.max(12, ...cfgNames.map((c) => c.length + 2));
  console.log(`M38 step-count benchmark — mean steps/tick over ${args.seeds} seed(s)\n`);
  console.log(pad("program", PW) + cfgNames.map((c) => padL(c, CW)).join(""));
  console.log("-".repeat(PW + CW * cfgNames.length));
  for (const row of rows) {
    console.log(pad(row.program, PW) + cfgNames.map((c) => padL(row[c], CW)).join(""));
  }
  console.log("\nLayer marginal cost (steps/tick, vs. the config without it):");
  for (const row of rows) {
    const fuseCost = row.full - row["no-fuse"];
    const weaveCost = row.full - row["no-weave"];
    const flattenCost = row["no-weave"] - row.straight;
    console.log(
      `  ${pad(row.program, PW)} fuse +${padL(fuseCost, 6)}   weave +${padL(weaveCost, 6)}   flatten +${padL(flattenCost, 6)}`,
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
