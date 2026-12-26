// What the three packages hold when they are packed. An npm version can never be
// replaced, so whatever is missing here stays missing for everyone who installs it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { keyedWasm } from "../test-support/vm.js";

const packages = fileURLToPath(new URL("../..", import.meta.url));
const CRATE = "crates/ts2vault-vm";
const CRATE_REL = `${CRATE}/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm`;
const BUNDLED_REL = "packages/vite-plugin/wasm/ts2vault_vm.wasm";

for (const name of ["compiler", "runtime", "vite-plugin"]) {
  test(`${name}: the tarball has its licence, a README and every file it points to`, async () => {
    const dir = join(packages, name);
    // --ignore-scripts keeps stdout pure JSON; the prepack script is tested below.
    const args = ["pack", "--dry-run", "--json", "--ignore-scripts"];
    const out = execFileSync("npm", args, { cwd: dir, encoding: "utf8" });
    const packed = new Set(JSON.parse(out)[0].files.map((f) => f.path));

    assert.ok(packed.has("LICENSE") && packed.has("README.md"), [...packed].join());
    assert.equal(
      await readFile(join(dir, "LICENSE"), "utf8"),
      await readFile(join(packages, "../LICENSE"), "utf8"),
      "the licence is a copy of the one at the root",
    );

    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    const targets = (v) => (typeof v === "string" ? [v] : Object.values(v ?? {}).flatMap(targets));
    for (const t of [pkg.main, pkg.types, pkg.bin, pkg.exports].flatMap(targets)) {
      assert.ok(packed.has(t.replace(/^\.\//, "")), `package.json points at ${t}`);
    }
    // npmjs.com and an installed copy have no repository around them.
    const readme = await readFile(join(dir, "README.md"), "utf8");
    for (const [, url] of readme.matchAll(/\]\(([^)]+)\)/g)) assert.match(url, /^https:/, url);
  });
}

// A stand-in for a checkout, so that the real one is left alone. It has everything the
// script reads but the Rust sources, which only the last test needs.
async function checkout(t, { crate, bundled } = {}) {
  const repo = await mkdtemp(join(tmpdir(), "ts2vault-checkout-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const pkg = join(repo, "packages/vite-plugin");
  for (const f of ["src", "scripts"]) {
    await cp(join(packages, "vite-plugin", f), join(pkg, f), { recursive: true });
  }
  await writeFile(join(pkg, "package.json"), '{"type":"module"}');
  await cp(join(packages, "../package.json"), join(repo, "package.json"));
  await mkdir(join(repo, "node_modules/@ts2vault"), { recursive: true });
  await symlink(join(packages, "compiler"), join(repo, "node_modules/@ts2vault/compiler"));
  for (const [file, bytes] of [
    [join(repo, CRATE_REL), crate],
    [join(repo, BUNDLED_REL), bundled],
  ]) {
    if (!bytes) continue;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  return repo;
}

async function copyWasm(repo, ...flags) {
  const script = join(repo, "packages/vite-plugin/scripts/copy-wasm.mjs");
  // A key left in the shell after a production build must not decide what is packed.
  // Plain text to match, also where the environment asks for colors, as CI does.
  const env = { ...process.env, TS2VAULT_KEY_B: "0x1234", CARGO_TERM_COLOR: "never" };
  const r = spawnSync(process.execPath, [script, ...flags], { env, encoding: "utf8" });
  const dest = join(repo, BUNDLED_REL);
  return { ...r, copied: existsSync(dest) ? await readFile(dest) : null };
}

test("prepack is strict, pretest is not", async () => {
  const { scripts } = JSON.parse(
    await readFile(join(packages, "vite-plugin/package.json"), "utf8"),
  );
  assert.equal(scripts.prepack, "node scripts/copy-wasm.mjs --strict");
  assert.equal(scripts.pretest, "node scripts/copy-wasm.mjs");
});

test("packing fails without a built VM, even if an older copy is still there", async (t) => {
  const old = Buffer.from("an older build");
  for (const files of [{}, { bundled: old }]) {
    const r = await copyWasm(await checkout(t, files), "--strict");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not packing @ts2vault\/vite: the VM wasm has not been built/);
    assert.match(r.stderr, /npm run build:vm/);
  }
  const lenient = await copyWasm(await checkout(t));
  assert.equal(lenient.status, 0, "the tests can still run");
  assert.match(lenient.stderr, /Skipping/);
});

test("packing fails if the VM cannot open a default build", async (t) => {
  const keyed = await keyedWasm(t, 0xa1b2c3d4);
  if (!keyed) return;
  for (const crate of [keyed, Buffer.from("not wasm")]) {
    const r = await copyWasm(await checkout(t, { crate }), "--strict");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /cannot open a module compiled with the default key/);
    assert.equal(r.copied, null, "nothing was copied");
  }
});

// A fix in the VM does not change the bytecode version, so an old VM opens every module
// and passes every other check.
test("packing fails if the VM is not what the Rust sources give", async (t) => {
  if (spawnSync("cargo", ["--version"]).status !== 0) return t.skip("no cargo on the PATH");
  const repo = await checkout(t);
  // What git has, without what a build leaves in target/.
  const tracked = ["Cargo.toml", "Cargo.lock", "build.rs", "src"].map((f) => `${CRATE}/${f}`);
  for (const f of ["rust-toolchain.toml", ...tracked])
    await cp(join(packages, "..", f), join(repo, f), { recursive: true });
  const { scripts } = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
  const env = { ...process.env };
  delete env.TS2VAULT_KEY_B;
  delete env.CARGO_TARGET_DIR;
  const buildVm = () => execSync(scripts["build:vm"], { cwd: repo, env, stdio: "pipe" });

  buildVm();
  const old = await readFile(join(repo, CRATE_REL));
  const upToDate = await copyWasm(repo, "--strict");
  assert.equal(upToDate.status, 0, upToDate.stderr);
  assert.deepEqual(upToDate.copied, old);

  await appendFile(
    join(repo, CRATE, "src/lib.rs"),
    '\n#[no_mangle]\npub extern "C" fn a_fix() -> i32 {\n    1\n}\n',
  );
  await writeFile(join(repo, CRATE_REL), old); // newer than the sources, as a copied file is
  const stale = await copyWasm(repo, "--strict");
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /this VM wasm is not what the Rust sources in this checkout give/);
  assert.match(stale.stderr, /npm run build:vm/);
  assert.deepEqual(await readFile(join(repo, CRATE_REL)), old, "the check changes nothing");

  // The way out that the message gives.
  buildVm();
  const again = await copyWasm(repo, "--strict");
  assert.equal(again.status, 0, again.stderr);
  assert.notDeepEqual(again.copied, old);

  await writeFile(join(repo, CRATE, "src/lib.rs"), "not Rust");
  const broken = await copyWasm(repo, "--strict");
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /could not build the Rust sources[^]*error: /);
});
