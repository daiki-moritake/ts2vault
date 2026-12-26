// The `ts2vault compile` CLI: it must emit a portable artifact that a non-Vite
// consumer can deserialize, load on the real VM wasm, and run to CORRECT results
// — proving the bundler-agnostic path produces the same compiled module as the
// in-process compiler, byte-for-byte. We shell out to the bin (like a real user)
// and reconstruct via the public artifact helpers + the runtime.
//
// Skips the run/round-trip assertions if the VM wasm hasn't been built
// (`npm run build:vm`), but still checks the artifact SHAPE, which needs no wasm.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deserializeArtifact, ARTIFACT_FORMAT } from "../src/index.js";
import { loadVm, VaultModule } from "../../runtime/src/index.js";

const PKG_ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN = join(PKG_ROOT, "bin", "ts2vault.js");
const WASM = join(
  PKG_ROOT,
  "..",
  "..",
  "crates",
  "ts2vault-vm",
  "target",
  "wasm32-unknown-unknown",
  "release",
  "ts2vault_vm.wasm",
);
const HAVE_WASM = existsSync(WASM);

const SRC = `let a: i32;
let b: i32;
let sum: i32;
let product: i32;
export function tick(): void {
  sum = a + b;
  product = a * b;
}
`;

// Run the bin (or an installed copy of it). Returns { stdout, stderr, status }.
function runBin(args, { bin = BIN, ...opts } = {}) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", ...opts });
}

async function withTmp(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-cli-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("compile emits a well-formed artifact with the expected state index", async () => {
  await withTmp(async (dir) => {
    const input = join(dir, "calc.ts2");
    const out = join(dir, "calc.vault.json");
    await writeFile(input, SRC);
    // Fixed seed + explicit key-b so there's no default-keyB warning noise.
    const r = runBin(["compile", input, "-o", out, "--seed", "0x1234", "--key-b", "0xabcdef01"]);
    assert.equal(r.status, 0, `bin failed: ${r.stderr}`);
    assert.ok(existsSync(out), "artifact not written");

    const a = JSON.parse(await readFile(out, "utf8"));
    assert.equal(a.format, ARTIFACT_FORMAT);
    assert.equal(a.seed, 0x1234);
    assert.equal(a.nonce, 0);
    assert.deepEqual(a.globals, ["a", "b", "sum", "product"]);
    assert.deepEqual(a.globalIndex, [
      ["a", 0],
      ["b", 1],
      ["sum", 2],
      ["product", 3],
    ]);
    assert.equal(typeof a.module, "string"); // base64
    assert.ok(a.module.length > 0);
    assert.equal(typeof a.bytecodeVersion, "number");
    // The secret split-key half must NEVER be serialized into the artifact.
    assert.equal(a.keyB, undefined, "keyB must not be written to the artifact");
  });
});

test("the artifact holds no source positions and no build seeds unless asked", async () => {
  await withTmp(async (dir) => {
    const input = join(dir, "calc.ts2");
    await writeFile(input, SRC);
    const artifact = async (...flags) => {
      const out = join(dir, "calc.vault.json");
      const r = runBin(["compile", input, "-o", out, "--key-b", "0x1", ...flags]);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(await readFile(out, "utf8"));
    };

    const plain = await artifact();
    assert.deepEqual(plain.srcMap, []);
    assert.equal(plain.build, undefined);
    assert.equal(plain.report, undefined);

    assert.ok((await artifact("--src-map")).srcMap.some((e) => e.line === 6));
    const { build } = await artifact("--diagnostics");
    assert.deepEqual(Object.keys(build), ["layoutSeed", "flattenSeed", "hashSeed"]);
  });
});

// --seed derives the other seeds from the one value the artifact must carry, so the
// public file is enough to compute them. The user has to be told; docs/security.md
// counts these seeds among what an analyst has to work out.
test("--seed warns that the artifact gives the other seeds away; a random build does not", async () => {
  await withTmp(async (dir) => {
    const input = join(dir, "calc.ts2");
    await writeFile(input, SRC);
    const out = join(dir, "calc.vault.json");
    const build = (...flags) => {
      const r = runBin(["compile", input, "-o", out, "--key-b", "0x1", ...flags]);
      assert.equal(r.status, 0, r.stderr);
      return { stderr: r.stderr, artifact: JSON.parse(readFileSync(out, "utf8")) };
    };
    // What anyone can do with a published artifact: feed its seed back to the CLI.
    const repeated = ({ seed }) => build("--seed", String(seed), "--diagnostics").artifact;

    const seeded = build("--seed", "1234");
    assert.equal(repeated(seeded.artifact).module, seeded.artifact.module);
    assert.match(seeded.stderr, /warning: --seed .*can be computed from it/);

    const random = build();
    assert.notEqual(repeated(random.artifact).module, random.artifact.module);
    assert.doesNotMatch(random.stderr, /warning/);
  });
});

test("the artifact round-trips: deserialize -> load -> run -> correct results", async (t) => {
  if (!HAVE_WASM) {
    t.skip("VM wasm not built (run `npm run build:vm`)");
    return;
  }
  await withTmp(async (dir) => {
    const input = join(dir, "calc.ts2");
    const out = join(dir, "calc.vault.json");
    await writeFile(input, SRC);
    // Use the DEFAULT keyB (no --key-b): it must match the keyB embedded in the
    // VM wasm, which is built with the default. A custom keyB here would produce
    // a module the default-built wasm cannot decrypt — that's the split-key design.
    const r = runBin(["compile", input, "-o", out, "--seed", "7"]);
    assert.equal(r.status, 0, `bin failed: ${r.stderr}`);

    const logic = deserializeArtifact(await readFile(out, "utf8"));
    assert.ok(logic.module instanceof Uint8Array);
    assert.ok(logic.globalIndex instanceof Map);

    const vm = await loadVm(readFileSync(WASM));
    const m = VaultModule.create(
      vm,
      logic.module,
      logic.seed,
      logic.globalIndex,
      logic.nonce,
      logic.srcMap,
    );
    m.set("a", 6);
    m.set("b", 7);
    const trap = m.tick();
    assert.equal(trap, "ok");
    assert.equal(m.get("sum"), 13);
    assert.equal(m.get("product"), 42);
  });
});

test("a fixed --seed is reproducible (identical module bytes across runs)", async () => {
  await withTmp(async (dir) => {
    const input = join(dir, "calc.ts2");
    await writeFile(input, SRC);
    const o1 = join(dir, "a.json");
    const o2 = join(dir, "b.json");
    const args = (o) => ["compile", input, "-o", o, "--seed", "0x99", "--key-b", "0x11223344"];
    assert.equal(runBin(args(o1)).status, 0);
    assert.equal(runBin(args(o2)).status, 0);
    const a = JSON.parse(await readFile(o1, "utf8"));
    const b = JSON.parse(await readFile(o2, "utf8"));
    assert.equal(a.module, b.module, "same seed must yield identical module bytes");
    assert.equal(a.seed, b.seed);
  });
});

test("--no-flatten disables control-flow flattening in the report", async () => {
  await withTmp(async (dir) => {
    const input = join(dir, "calc.ts2");
    await writeFile(input, SRC);
    const out = join(dir, "flat.json");
    const r = runBin([
      "compile",
      input,
      "-o",
      out,
      "--no-flatten",
      "--diagnostics",
      "--key-b",
      "0x1",
    ]);
    assert.equal(r.status, 0, r.stderr);
    const a = JSON.parse(await readFile(out, "utf8"));
    assert.equal(a.report.flattenEnabled, false);
  });
});

test("--fuse-rate and --weave-rate make a lighter module, and a bad rate is refused", async () => {
  await withTmp(async (dir) => {
    const input = join(dir, "calc.ts2");
    const lines = Array.from({ length: 30 }, (_, i) => `x = x * ${i + 3} + 1;`).join("\n");
    await writeFile(input, `let x: i32;\nexport function tick(): void {\n${lines}\n}\n`);
    const out = join(dir, "x.json");
    const run = (...rates) =>
      runBin(["compile", input, "-o", out, "--diagnostics", "--key-b", "0x1", ...rates]);
    const report = async (...rates) => {
      const r = run(...rates);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(await readFile(out, "utf8")).report;
    };
    const usual = await report();
    const light = await report("--fuse-rate", "0.01", "--weave-rate", "0.001");
    assert.ok(usual.fuseEmitted > 10 && usual.weaveSnippets > 5, JSON.stringify(usual));
    assert.ok(light.fuseEmitted < 10 && light.weaveSnippets < 5, JSON.stringify(light));

    for (const bad of ["1", "0", "often"]) {
      const r = run("--fuse-rate", bad);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /fuseRate must be in \(0, 1\)/);
    }
  });
});

test("--require-key-b fails closed on the public default keyB", async () => {
  await withTmp(async (dir) => {
    const input = join(dir, "calc.ts2");
    const out = join(dir, "x.json");
    await writeFile(input, SRC);
    // No --key-b and no env => default keyB => must fail closed.
    const r = runBin(["compile", input, "-o", out, "--require-key-b"], {
      env: { ...process.env, TS2VAULT_KEY_B: "" },
    });
    assert.notEqual(r.status, 0, "should have failed closed");
    assert.match(r.stderr, /keyB is the PUBLIC default/);
    assert.ok(!existsSync(out), "no artifact should be written on fail-closed");
  });
});

test("a compile error exits non-zero and writes nothing", async () => {
  await withTmp(async (dir) => {
    const input = join(dir, "bad.ts2");
    const out = join(dir, "bad.json");
    await writeFile(input, "let x: i32;\nexport function tick(): void { x = ; }");
    const r = runBin(["compile", input, "-o", out, "--key-b", "0x1"]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /compile error/);
    assert.ok(!existsSync(out));
  });
});

test("--copy-wasm copies the VM wasm next to the artifact", async (t) => {
  if (!HAVE_WASM) {
    t.skip("VM wasm not built (run `npm run build:vm`)");
    return;
  }
  await withTmp(async (dir) => {
    const input = join(dir, "calc.ts2");
    const out = join(dir, "calc.vault.json");
    await writeFile(input, SRC);
    const r = runBin([
      "compile",
      input,
      "-o",
      out,
      "--copy-wasm",
      "--wasm",
      WASM,
      "--key-b",
      "0x1",
    ]);
    assert.equal(r.status, 0, r.stderr);
    const a = JSON.parse(await readFile(out, "utf8"));
    assert.equal(a.wasm, "ts2vault_vm.wasm");
    assert.ok(existsSync(join(dir, "ts2vault_vm.wasm")), "wasm not copied next to artifact");
  });
});

test("--version prints the bytecode wire VERSION", () => {
  const r = runBin(["--version"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /bytecode VERSION \d+/);
});

test("compile --help and -h print the help", () => {
  for (const args of [
    ["compile", "--help"],
    ["compile", "-h"],
    ["compile", "x.ts2", "--help"],
  ]) {
    const r = runBin(args);
    assert.equal(r.status, 0, r.stderr);
    for (const option of ["--seed", "--src-map", "--diagnostics"]) {
      assert.ok(r.stdout.includes(option), option);
    }
  }
});
