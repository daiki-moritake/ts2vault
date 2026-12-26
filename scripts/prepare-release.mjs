// Everything a release PR changes (docs/releasing.md):
//
//   npm run release:prepare 0.2.0
//
// The version of the three packages, the plugin's dependency on the compiler, the
// lockfile, and [Unreleased] in both changelogs, which becomes the section of the new
// version. It changes files and nothing else: no commit, no tag, no network.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseNotes, sectionOf, VERSION } from "./release-notes.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const NOTHING = { "CHANGELOG.md": "まだありません。", "CHANGELOG.en.md": "Nothing yet." };
const COMPILER = "@ts2vault/compiler";

const refuse = (why) => {
  console.error(`Nothing changed: ${why}`);
  process.exit(1);
};
const read = (path) => readFileSync(join(root, path), "utf8");
const parse = (path) => JSON.parse(read(path));

const [version, ...rest] = process.argv.slice(2);
if (!version || rest.length) refuse("give one version, as in: npm run release:prepare 0.2.0");
if (!VERSION.test(version)) refuse(`${version} is not a version like 1.2.3`);
const { version: current } = parse("packages/compiler/package.json");
const [to, from] = [version, current].map((v) => v.split(".").map(Number));
const step = to.map((n, i) => n - from[i]).find((d) => d !== 0) ?? 0;
if (step <= 0) refuse(`${version} is not later than ${current}, the version of the packages`);
if (execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }))
  refuse("there are uncommitted changes. Commit or stash them first.");

// All of it is worked out before the first file is written.
const files = {};
const now = new Date();
const two = (n) => String(n).padStart(2, "0");
const date = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
for (const [path, nothing] of Object.entries(NOTHING)) {
  // The placeholder may still be there, above the entries that were added since.
  const text = read(path).replace(`## [Unreleased]\n\n${nothing}\n`, "## [Unreleased]\n");
  const section = sectionOf(text, "Unreleased");
  const link = /^\[Unreleased\]: (\S+)\/compare\/v\S+\.\.\.HEAD$/m;
  if (!section || !link.test(text))
    refuse(`${path} has no [Unreleased] section, or no link for it`);
  if (!section.body)
    refuse(`${path} says nothing under [Unreleased]. Describe the release there first.`);
  files[path] = text
    .replace("## [Unreleased]\n", `## [Unreleased]\n\n${nothing}\n\n## [${version}] - ${date}\n`)
    .replace(
      link,
      `[Unreleased]: $1/compare/v${version}...HEAD\n[${version}]: $1/releases/tag/v${version}`,
    );
}
const lock = parse("package-lock.json");
for (const dir of ["packages/compiler", "packages/runtime", "packages/vite-plugin"]) {
  const pkg = parse(`${dir}/package.json`);
  for (const entry of [pkg, lock.packages[dir]]) {
    entry.version = version;
    if (entry.dependencies?.[COMPILER]) entry.dependencies[COMPILER] = version;
  }
  files[`${dir}/package.json`] = `${JSON.stringify(pkg, null, 2)}\n`;
}
files["package-lock.json"] = `${JSON.stringify(lock, null, 2)}\n`;

for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
execFileSync(process.execPath, [join(root, "scripts/check-release.mjs")], { stdio: "inherit" });
releaseNotes(root); // throws if there would be none

console.log(`
Changed for ${version}:
  ${Object.keys(files).join("\n  ")}

Read the changelogs once more, then open the release PR:

  git switch -c release/v${version}
  git add docs/releases
  git commit -am "chore(release): v${version}"
  git push -u origin release/v${version}
  gh pr create --fill

Merging that PR releases v${version}, as soon as CI has passed on main.`);
