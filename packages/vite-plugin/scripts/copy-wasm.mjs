// Copy the crate's freshly-built plain VM wasm into this package's `wasm/`
// directory so it SHIPS with @ts2vault/vite. An installed consumer then gets a
// working VM out of the box: the plugin resolves this bundled copy relative to
// its own file, with the crate path only as a monorepo-dev fallback. The copy is a
// build artifact (gitignored).
//
// `pretest` runs this as it is: without a built VM it says so and goes on, so a
// fresh checkout can still run the tests that need none.
//
// `prepack` runs it with --strict. A package without a VM, or with one that cannot
// open a default build (it was built with a private TS2VAULT_KEY_B), is broken for
// everyone who installs it. One with a VM from older Rust sources works, but lacks the
// fixes made since, and nothing else would show it: the bytecode version only moves
// when the format does. npm never lets a version be replaced, so packing fails instead.

import { execSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const strict = process.argv.includes("--strict");
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const WASM = "wasm32-unknown-unknown/release/ts2vault_vm.wasm";
const src = join(repo, "crates/ts2vault-vm/target", WASM);
const dest = resolve(here, "../wasm/ts2vault_vm.wasm");

function refuse(problem, fix) {
  console.error(`[ts2vault] not packing @ts2vault/vite: ${problem}\n    ${src}\n  ${fix}`);
  process.exit(1);
}

// What the Rust sources give right now, with the default key. The build is reproducible
// and takes a second or two, so comparing bytes is exact where file dates are not: a
// VM copied here from elsewhere is as new as any. It goes to a folder of its own, to
// leave the VM of this checkout as it is.
async function buildFromSource() {
  const { scripts } = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
  const target = await mkdtemp(join(tmpdir(), "ts2vault-pack-"));
  const env = { ...process.env, CARGO_TARGET_DIR: target };
  delete env.TS2VAULT_KEY_B;
  try {
    execSync(scripts["build:vm"], { cwd: repo, env, stdio: "pipe" });
    return await readFile(join(target, WASM));
  } finally {
    await rm(target, { recursive: true, force: true });
  }
}

let bytes;
try {
  bytes = await readFile(src);
} catch (e) {
  if (e.code !== "ENOENT") throw e;
  const fix = "Build it first, from the repo root: npm run build:vm";
  if (strict) refuse("the VM wasm has not been built. Expected it at", fix);
  console.warn(
    `[ts2vault] copy-wasm: crate wasm not found at\n    ${src}\n  ${fix}\n` +
      "  Skipping (the bundled copy will be absent).",
  );
  process.exit(0);
}

if (strict) {
  const { compile, DEFAULT_KEY_B } = await import("../src/compiler.js");
  const { opens } = await import("../src/vm.js");
  const probe = compile("let a: i32;\nexport function tick(): void { a = a + 1; }", {
    keyB: DEFAULT_KEY_B,
  });
  let ok = false;
  try {
    ok = opens(new WebAssembly.Module(bytes), probe);
  } catch {
    // not our VM, or not wasm at all
  }
  if (!ok) {
    refuse(
      "this VM wasm cannot open a module compiled with the default key:",
      "It was built with a private TS2VAULT_KEY_B, or by another version. Unset the variable and\n" +
        "  run `npm run build:vm` again. (For your own app, keep the private VM out of the package and\n" +
        "  point the plugin's { wasmPath } at it: docs/quickstart.md, section 5.)",
    );
  }

  let current;
  try {
    current = await buildFromSource();
  } catch (e) {
    refuse(
      "could not build the Rust sources, to check that this VM wasm is up to date:",
      `The build said:\n${e.stderr ?? e.message}`,
    );
  }
  if (!current.equals(bytes)) {
    refuse(
      "this VM wasm is not what the Rust sources in this checkout give:",
      "It is out of date, or was built by another toolchain. Run `npm run build:vm`, then the\n" +
        "  tests, because they ran with this VM, and pack again.",
    );
  }
}

await mkdir(dirname(dest), { recursive: true });
await copyFile(src, dest);
// Log to stderr so stdout stays clean for callers that parse it (e.g. a
// `npm pack --json` whose prepack runs this script).
console.error(`[ts2vault] copy-wasm: ${dest}`);
