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
import { cp, mkdir, mkdtemp, writeFile, rm, readFile, symlink } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

// A mistake of the user must end in one short message, not in a stack trace.
function assertCleanFailure(r, message) {
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, message);
  assert.doesNotMatch(r.stderr, /^\s+at |node:/m, "no stack trace");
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
    // The file is served to the public: nothing beyond what loading it takes. In
    // particular not keyB, and not the seeds that undo the scrambling.
    assert.deepEqual(Object.keys(a), [
      "format",
      "module",
      "seed",
      "nonce",
      "globals",
      "globalIndex",
      "srcMap",
      "bytecodeVersion",
    ]);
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
    const own = ["plaintextSize", "build", "report"];
    for (const field of own) assert.ok(!(field in plain), field);

    assert.ok((await artifact("--src-map")).srcMap.some((e) => e.line === 6));
    const full = await artifact("--diagnostics");
    for (const field of own) assert.ok(field in full, field);
    assert.deepEqual(Object.keys(full.build), ["layoutSeed", "flattenSeed", "hashSeed"]);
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

test("--no-flatten turns control-flow flattening off", async () => {
  await withTmp(async (dir) => {
    const input = join(dir, "calc.ts2");
    await writeFile(input, SRC);
    const build = (...flags) => {
      const out = join(dir, "out.json");
      const r = runBin(["compile", input, "-o", out, "--seed", "5", "--key-b", "0x1", ...flags]);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(readFileSync(out, "utf8"));
    };
    const [flat, straight] = [build("--diagnostics"), build("--diagnostics", "--no-flatten")];
    assert.equal(flat.report.flattenEnabled, true);
    assert.equal(straight.report.flattenEnabled, false);
    const [a, b] = [flat, straight].map((x) => deserializeArtifact(x).module.length);
    assert.ok(a > 1.5 * b, `${a} bytes flattened, ${b} without`);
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

const needsWasm = { skip: HAVE_WASM ? false : "VM wasm not built (run `npm run build:vm`)" };

test("--copy-wasm creates the output folder and puts the VM in it", needsWasm, async () => {
  await withTmp(async (dir) => {
    await writeFile(join(dir, "calc.ts2"), SRC);
    const args = ["compile", "calc.ts2", "-o", "public/deep/calc.vault.json", "--copy-wasm"];
    const r = runBin([...args, "--wasm", WASM], { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    const out = join(dir, "public/deep");
    const a = JSON.parse(await readFile(join(out, "calc.vault.json"), "utf8"));
    assert.equal(a.wasm, "ts2vault_vm.wasm");
    assert.deepEqual(await readFile(join(out, a.wasm)), await readFile(WASM));
  });
});

test("--copy-wasm refuses a VM that cannot open the module", needsWasm, async () => {
  await withTmp(async (dir) => {
    await writeFile(join(dir, "calc.ts2"), SRC);
    await writeFile(join(dir, "other.wasm"), "not wasm");
    const args = ["compile", "calc.ts2", "-o", "public/calc.vault.json", "--copy-wasm"];
    for (const wrong of [
      ["--key-b", "0x1", "--wasm", WASM], // the crate build has the default key
      ["--wasm", "other.wasm"],
    ]) {
      const r = runBin([...args, ...wrong], { cwd: dir });
      assertCleanFailure(r, /cannot open this module/);
      assert.ok(!existsSync(join(dir, "public")), "nothing was written");
    }
  });
});

test("without --copy-wasm the artifact names the VM only if it can be fetched", async () => {
  await withTmp(async (dir) => {
    await writeFile(join(dir, "calc.ts2"), SRC);
    await mkdir(join(dir, "public/vm"), { recursive: true });
    await writeFile(join(dir, "elsewhere.wasm"), "");
    await writeFile(join(dir, "public/vm/mine.wasm"), "");
    const artifact = (...flags) => {
      const args = ["compile", "calc.ts2", "-o", "public/calc.vault.json", "--key-b", "0x1"];
      const r = runBin([...args, ...flags], { cwd: dir });
      assert.equal(r.status, 0, r.stderr);
      const text = readFileSync(join(dir, "public/calc.vault.json"), "utf8");
      return { r, a: JSON.parse(text) };
    };
    for (const flags of [[], ["--wasm", "elsewhere.wasm"]]) {
      const { r, a } = artifact(...flags);
      assert.ok(!("wasm" in a), `${flags}: ${a.wasm}`);
      assert.match(r.stderr, /note: the artifact does not say where the VM wasm is/);
    }
    const inside = artifact("--wasm", "public/vm/mine.wasm");
    assert.equal(inside.a.wasm, "vm/mine.wasm");
    assert.doesNotMatch(inside.r.stderr, /note:/);
  });
});

// Real copies, not links: Node resolves a link to its target, and from there the CLI
// would find the crate build of this checkout instead of the installed plugin.
async function install(name, nodeModules) {
  const to = join(nodeModules, "@ts2vault", name === "vite-plugin" ? "vite" : name);
  const from = join(PKG_ROOT, "..", name);
  const files = name === "compiler" ? ["bin", "src", "package.json"] : ["src", "package.json"];
  for (const f of files) await cp(join(from, f), join(to, f), { recursive: true });
  return to;
}

test("--copy-wasm finds the VM of an installed @ts2vault/vite", needsWasm, async () => {
  const typescript = dirname(createRequire(import.meta.url).resolve("typescript/package.json"));
  for (const [layout, store] of [
    ["flat (npm)", "node_modules"],
    ["strict (pnpm): the compiler cannot see the plugin", "store/node_modules"],
  ]) {
    await withTmp(async (dir) => {
      const compiler = await install("compiler", join(dir, store));
      await symlink(typescript, join(dir, store, "typescript"));
      const vite = await install("vite-plugin", join(dir, "node_modules"));
      await mkdir(join(vite, "wasm"));
      await cp(WASM, join(vite, "wasm/ts2vault_vm.wasm"));

      await writeFile(join(dir, "calc.ts2"), SRC);
      const args = ["compile", "calc.ts2", "-o", "public/calc.vault.json", "--copy-wasm"];
      const r = runBin(args, { cwd: dir, bin: join(compiler, "bin/ts2vault.js") });
      assert.equal(r.status, 0, `${layout}: ${r.stderr}`);
      assert.ok(existsSync(join(dir, "public/ts2vault_vm.wasm")), layout);
    });
  }
});

test("--copy-wasm names the package versions if the installed VM does not fit", async () => {
  const typescript = dirname(createRequire(import.meta.url).resolve("typescript/package.json"));
  await withTmp(async (dir) => {
    const compiler = await install("compiler", join(dir, "node_modules"));
    await symlink(typescript, join(dir, "node_modules/typescript"));
    const vite = await install("vite-plugin", join(dir, "node_modules"));
    await mkdir(join(vite, "wasm"));
    await writeFile(join(vite, "wasm/ts2vault_vm.wasm"), "a VM of another version");
    await writeFile(join(dir, "calc.ts2"), SRC);
    const run = (...flags) =>
      runBin(["compile", "calc.ts2", "--copy-wasm", ...flags], {
        cwd: dir,
        bin: join(compiler, "bin/ts2vault.js"),
        env: { ...process.env, TS2VAULT_KEY_B: "" },
      });
    const versions =
      /If you installed the packages: [^]*npm ls @ts2vault\/compiler @ts2vault\/vite/;
    const installed = run();
    assertCleanFailure(installed, /node_modules\/@ts2vault\/vite\/wasm/);
    assert.match(installed.stderr, versions);
    // A private key does not fit the VM of the package, whatever its version.
    const keyed = run("--key-b", "0x1");
    assertCleanFailure(keyed, /cannot open this module/);
    assert.doesNotMatch(keyed.stderr, versions);
  });
});

test("a file that cannot be read or written ends in a short message", async () => {
  await withTmp(async (dir) => {
    await writeFile(join(dir, "calc.ts2"), SRC);
    await mkdir(join(dir, "folder"));
    const run = (...args) => runBin(["compile", ...args, "--key-b", "0x1"], { cwd: dir });
    assertCleanFailure(run("folder"), /cannot read .*folder/);
    assertCleanFailure(run("calc.ts2", "-o", "folder"), /cannot write .*folder/);
    assertCleanFailure(run("calc.ts2", "-o", "calc.ts2/x.json"), /cannot create .*calc\.ts2/);
  });
});

test("compile --help and -h print the help", () => {
  for (const args of [
    ["compile", "--help"],
    ["compile", "-h"],
    ["compile", "x.ts2", "--help"],
  ]) {
    const r = runBin(args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /USAGE\n {2}ts2vault compile/);
    for (const option of ["--seed", "--src-map", "--diagnostics"]) {
      assert.ok(r.stdout.includes(option), option);
    }
  }
});

test("--seed takes the same values as the keys do, and changes none of them", async () => {
  await withTmp(async (dir) => {
    await writeFile(join(dir, "calc.ts2"), SRC);
    for (const bad of ["1.7", "-1", "0x1ffffffff", "", "abc"]) {
      const r = runBin(["compile", "calc.ts2", "--seed", bad, "--key-b", "0x1"], { cwd: dir });
      assertCleanFailure(r, /--seed/);
    }
  });
});

test("--version prints the bytecode wire VERSION", () => {
  const r = runBin(["--version"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /bytecode VERSION \d+/);
});
