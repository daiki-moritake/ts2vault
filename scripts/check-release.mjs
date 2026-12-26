// Checks that a release is what its tag says. A tag cannot be moved once people
// have it, and an npm version can never be replaced, so release-artifacts.yml runs
// this before there is a release.
//
//   node scripts/check-release.mjs [--tag v0.1.0] [--tarballs <folder>]
//
// Always: the three packages have one version, and @ts2vault/vite asks for exactly
// that version of the compiler, because the VM in the plugin and the compiler that
// encrypts for it have to come from one release. With --tag: the tag is "v" + that
// version. With --tarballs: the folder holds exactly the three tarballs of that
// version, each with its licence and README, and the plugin's with the VM wasm.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { tag: { type: "string" }, tarballs: { type: "string" } },
});
const root = fileURLToPath(new URL("..", import.meta.url));
const problems = [];

const [compiler, runtime, vite] = ["compiler", "runtime", "vite-plugin"].map((dir) =>
  JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")),
);
const { version } = compiler;
for (const pkg of [runtime, vite]) {
  if (pkg.version !== version)
    problems.push(`${pkg.name} is ${pkg.version}, but ${compiler.name} is ${version}`);
}
const range = vite.dependencies[compiler.name];
if (range !== version)
  problems.push(
    `${vite.name} depends on ${compiler.name} ${range}, expected ${version}, without a range`,
  );

if (values.tag !== undefined && values.tag !== `v${version}`)
  problems.push(
    `the tag is ${values.tag}, but the packages are ${version} in this checkout. Check out the ` +
      "commit of the tag and run this again. Do not move the tag (docs/releasing.md).",
  );

if (values.tarballs !== undefined) {
  const wanted = new Map(
    [compiler, runtime, vite].map((p) => [
      `${p.name.slice(1).replace("/", "-")}-${version}.tgz`,
      ["LICENSE", "README.md", "package.json", ...(p === vite ? ["wasm/ts2vault_vm.wasm"] : [])],
    ]),
  );
  const found = readdirSync(values.tarballs).filter((f) => f.endsWith(".tgz"));
  for (const f of found) if (!wanted.has(f)) problems.push(`unexpected tarball ${f}`);
  for (const [f, files] of wanted) {
    if (!found.includes(f)) {
      problems.push(`${f} is missing`);
      continue;
    }
    const list = execFileSync("tar", ["tzf", join(values.tarballs, f)], { encoding: "utf8" });
    const packed = new Set(list.split("\n"));
    for (const need of files)
      if (!packed.has(`package/${need}`)) problems.push(`${f} has no ${need}`);
  }
}

if (problems.length > 0) {
  console.error(["Not a consistent release:", ...problems].join("\n  - "));
  process.exit(1);
}
console.log(`release check: ${version} OK`);
