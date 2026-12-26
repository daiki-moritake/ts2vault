// The release check (scripts/check-release.mjs). The workflow that runs it is only
// started by a tag, when it is too late to find out that it does not work.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

function check(root, ...args) {
  return spawnSync(process.execPath, [join(root, "scripts/check-release.mjs"), ...args], {
    encoding: "utf8",
  });
}

// The script and the three package.json files, with `edit` applied to each.
async function repo(t, edit) {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(join(ROOT, "scripts/check-release.mjs"), join(dir, "scripts/check-release.mjs"));
  for (const name of ["compiler", "runtime", "vite-plugin"]) {
    const pkg = JSON.parse(await readFile(join(ROOT, "packages", name, "package.json"), "utf8"));
    edit(pkg);
    await mkdir(join(dir, "packages", name), { recursive: true });
    await writeFile(join(dir, "packages", name, "package.json"), JSON.stringify(pkg));
  }
  return dir;
}

test("the versions in this checkout belong together", () => {
  const r = check(ROOT);
  assert.equal(r.status, 0, r.stderr);
});

test("a tag that is not the packages' version is refused", async (t) => {
  const dir = await repo(t, (p) => {
    p.version = "0.2.0";
    if (p.dependencies?.["@ts2vault/compiler"]) p.dependencies["@ts2vault/compiler"] = "0.2.0";
  });
  assert.equal(check(dir, "--tag", "v0.2.0").status, 0);
  for (const tag of ["v0.1.0", "0.2.0", "v0.2.0-rc.1", ""]) {
    const r = check(dir, "--tag", tag);
    assert.equal(r.status, 1, tag);
    assert.match(r.stderr, /the packages are 0\.2\.0/);
  }
});

test("versions that do not belong together are refused", async (t) => {
  const one = await repo(t, (p) => {
    if (p.name === "@ts2vault/runtime") p.version = "9.0.0";
  });
  assert.match(check(one).stderr, /@ts2vault\/runtime is 9\.0\.0/);
  // `npm version` changes the versions but not the plugin's dependency on the compiler.
  const range = await repo(t, (p) => {
    p.version = "9.0.0";
  });
  assert.match(check(range).stderr, /@ts2vault\/vite depends on @ts2vault\/compiler/);
  // A range would let npm combine the plugin, and the VM in it, with a later compiler.
  for (const loose of ["^0.2.0", "~0.2.0", ">=0.2.0", "*"]) {
    const dir = await repo(t, (p) => {
      p.version = "0.2.0";
      if (p.dependencies?.["@ts2vault/compiler"]) p.dependencies["@ts2vault/compiler"] = loose;
    });
    const r = check(dir);
    assert.equal(r.status, 1, loose);
    assert.ok(r.stderr.includes(`${loose}, expected 0.2.0, without a range`), r.stderr);
  }
});

test("the tarballs must be the three of this version, and complete", async (t) => {
  const dir = await repo(t, (p) => {
    p.version = "0.2.0";
    if (p.dependencies?.["@ts2vault/compiler"]) p.dependencies["@ts2vault/compiler"] = "0.2.0";
  });
  const out = join(dir, "out");
  await mkdir(out);
  const pack = async (name, files) => {
    const from = await mkdtemp(join(dir, "tar-"));
    for (const f of files) {
      await mkdir(join(from, "package", f, ".."), { recursive: true });
      await writeFile(join(from, "package", f), "x");
    }
    execFileSync("tar", ["czf", join(out, name), "-C", from, "package"]);
  };
  const common = ["LICENSE", "README.md", "package.json"];
  await pack("ts2vault-compiler-0.2.0.tgz", common);
  await pack("ts2vault-runtime-0.2.0.tgz", ["package.json", "README.md"]);
  await pack("ts2vault-vite-0.1.0.tgz", [...common, "wasm/ts2vault_vm.wasm"]);
  await pack("ts2vault-vite-0.2.0.tgz", common);

  const r = check(dir, "--tarballs", out);
  assert.equal(r.status, 1);
  assert.deepEqual(r.stderr.trim().split("\n  - ").slice(1), [
    "unexpected tarball ts2vault-vite-0.1.0.tgz",
    "ts2vault-runtime-0.2.0.tgz has no LICENSE",
    "ts2vault-vite-0.2.0.tgz has no wasm/ts2vault_vm.wasm",
  ]);

  await rm(join(out, "ts2vault-vite-0.1.0.tgz"));
  await pack("ts2vault-runtime-0.2.0.tgz", common);
  await pack("ts2vault-vite-0.2.0.tgz", [...common, "wasm/ts2vault_vm.wasm"]);
  assert.equal(check(dir, "--tarballs", out, "--tag", "v0.2.0").status, 0);
});

test("the release workflow runs the check, with the tag", async () => {
  const yml = await readFile(join(ROOT, ".github/workflows/release-artifacts.yml"), "utf8");
  assert.match(yml, /run: node scripts\/check-release\.mjs --tag "\$GITHUB_REF_NAME"/);
  assert.match(yml, /if: github\.ref_type == 'tag'/);
  assert.match(yml, /run: node scripts\/check-release\.mjs --tarballs dist-tarballs/);
});
