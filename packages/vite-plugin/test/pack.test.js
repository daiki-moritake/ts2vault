// What the three packages hold when they are packed. An npm version can never be
// replaced, so whatever is missing here stays missing for everyone who installs it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crateWasm, keyedWasm } from "../test-support/vm.js";

const packages = fileURLToPath(new URL("../..", import.meta.url));
const CRATE_REL = "crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm";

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

// The script in a stand-in for a checkout, so that the real one is left alone.
async function copyWasm(t, { crate, bundled }, ...flags) {
  const repo = await mkdtemp(join(tmpdir(), "ts2vault-pack-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const pkg = join(repo, "packages/vite-plugin");
  for (const f of ["src", "scripts"]) {
    await cp(join(packages, "vite-plugin", f), join(pkg, f), { recursive: true });
  }
  await writeFile(join(pkg, "package.json"), '{"type":"module"}');
  await mkdir(join(repo, "node_modules/@ts2vault"), { recursive: true });
  await symlink(join(packages, "compiler"), join(repo, "node_modules/@ts2vault/compiler"));
  const dest = join(pkg, "wasm/ts2vault_vm.wasm");
  for (const [file, bytes] of [
    [join(repo, CRATE_REL), crate],
    [dest, bundled],
  ]) {
    if (!bytes) continue;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  const r = spawnSync(process.execPath, [join(pkg, "scripts/copy-wasm.mjs"), ...flags], {
    encoding: "utf8",
  });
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
    const r = await copyWasm(t, files, "--strict");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not packing @ts2vault\/vite: the VM wasm has not been built/);
    assert.match(r.stderr, /npm run build:vm/);
  }
  const lenient = await copyWasm(t, {});
  assert.equal(lenient.status, 0, "the tests can still run");
  assert.match(lenient.stderr, /Skipping/);
});

test("packing fails if the VM cannot open a default build", async (t) => {
  const keyed = await keyedWasm(t, 0xa1b2c3d4);
  if (!keyed) return;
  for (const crate of [keyed, Buffer.from("not wasm")]) {
    const r = await copyWasm(t, { crate }, "--strict");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /cannot open a module compiled with the default key/);
    assert.equal(r.copied, null, "nothing was copied");
  }
  const good = await copyWasm(t, { crate: crateWasm() }, "--strict");
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(good.copied, crateWasm());
});
