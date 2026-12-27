// Making a release: the scripts, and the shell code in the workflows. Most of it does its
// work only on the day of a release, which is too late to find out that it does not.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const PACKAGES = ["compiler", "runtime", "vite-plugin"].map((d) => `packages/${d}/package.json`);
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
  });

/** Give the packages of the repository in `dir` the version 0.1.0, whatever they have here. */
async function setVersion(dir) {
  const { version } = JSON.parse(await readFile(join(dir, PACKAGES[0]), "utf8"));
  const edit = async (path, change) => {
    const json = JSON.parse(await readFile(join(dir, path), "utf8"));
    change(json);
    await writeFile(join(dir, path), `${JSON.stringify(json, null, 2)}\n`);
  };
  const set = (entry) => {
    assert.equal(entry.version, version);
    entry.version = "0.1.0";
    const compiler = "@ts2vault/compiler";
    if (entry.dependencies?.[compiler]) entry.dependencies[compiler] = "0.1.0";
  };
  for (const path of PACKAGES) await edit(path, set);
  await edit("package-lock.json", ({ packages }) => {
    for (const path of PACKAGES) set(packages[path.replace("/package.json", "")]);
  });
}

/** A repository with what the release scripts read, at version 0.1.0 and
 * committed. `files` replaces some of it. */
async function project(t, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const f of ["scripts", "package.json", "package-lock.json", ...PACKAGES])
    await cp(join(ROOT, f), join(dir, f), { recursive: true });
  await setVersion(dir);
  const changelog = (nothing, text) =>
    `# Log\n\n## [Unreleased]\n\n${text ?? nothing}\n\n## [0.1.0] - 2026-01-02\n\nFirst.\n\n` +
    "[Unreleased]: https://example.com/r/compare/v0.1.0...HEAD\n" +
    "[0.1.0]: https://example.com/r/releases/tag/v0.1.0\n";
  const all = {
    "CHANGELOG.md": changelog("まだありません。", files.ja),
    "CHANGELOG.en.md": changelog("Nothing yet.", files.en),
    ...files.more,
  };
  for (const [path, text] of Object.entries(all)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "start");
  return dir;
}
const script = (dir, name, ...args) =>
  spawnSync(process.execPath, [join(dir, "scripts", name), ...args], { encoding: "utf8" });

const JA = `### Added

- 読み込みを速くし、
  鍵を \`keyB\`
  で渡せるようにしました（[手順](docs/cli.md#鍵)・
  [例](examples/)）。

\`\`\`ts
let a: i32;
let b: i32;
\`\`\``;
const EN = `### Added

- Loading is faster, and
  the key can be given.
- See the [threat model](docs/security.en.md)
  or [this](https://example.com/).`;

test("preparing a release changes the versions and turns [Unreleased] into its section", async (t) => {
  const dir = await project(t, { ja: JA, en: EN });
  const r = script(dir, "prepare-release.mjs", "0.2.0");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(check(dir, "--tag", "v0.2.0").status, 0);

  // Only the version numbers: a formatted-over file would hide them in the diff.
  const changed = git(dir, "diff", "--numstat").trim().split("\n").sort();
  assert.deepEqual(changed, [
    "1\t1\tpackages/compiler/package.json",
    "1\t1\tpackages/runtime/package.json",
    "2\t2\tpackages/vite-plugin/package.json",
    "4\t4\tpackage-lock.json",
    "6\t1\tCHANGELOG.en.md",
    "6\t1\tCHANGELOG.md",
  ]);
  const today = new Date().toLocaleDateString("sv-SE"); // 2026-01-31, in local time
  const log = await readFile(join(dir, "CHANGELOG.md"), "utf8");
  assert.ok(
    log.startsWith(
      `# Log\n\n## [Unreleased]\n\nまだありません。\n\n## [0.2.0] - ${today}\n\n${JA}\n\n## [0.1.0]`,
    ),
    log,
  );
  assert.ok(
    log.endsWith(
      "[Unreleased]: https://example.com/r/compare/v0.2.0...HEAD\n" +
        "[0.2.0]: https://example.com/r/releases/tag/v0.2.0\n" +
        "[0.1.0]: https://example.com/r/releases/tag/v0.1.0\n",
    ),
    log,
  );
});

// It puts "Nothing yet." back after every release, and people add their entries below it.
test("preparing a release drops the placeholder above the entries", async (t) => {
  const dir = await project(t, { ja: `まだありません。\n\n${JA}`, en: `Nothing yet.\n\n${EN}` });
  assert.equal(script(dir, "prepare-release.mjs", "0.2.0").status, 0);
  for (const [path, nothing, text] of [
    ["CHANGELOG.md", "まだありません。", JA],
    ["CHANGELOG.en.md", "Nothing yet.", EN],
  ]) {
    const log = await readFile(join(dir, path), "utf8");
    assert.equal(log.split(nothing).length, 2, path);
    assert.match(log, /^# Log\n\n## \[Unreleased\]\n\n.+\n\n## \[0\.2\.0\]/);
    assert.ok(log.includes(`\n\n${text}\n\n## [0.1.0]`), log);
  }
});

test("a release that cannot be prepared changes nothing", async (t) => {
  const dir = await project(t, { ja: JA }); // the English changelog says nothing
  for (const [args, why] of [
    [[], /give one version/],
    [["0.2.0", "0.3.0"], /give one version/],
    [["v0.2.0"], /not a version like/],
    [["0.2.0-rc.1"], /not a version like/],
    [["0.1.0"], /0\.1\.0 is not later than 0\.1\.0/],
    [["0.0.9"], /not later/],
    [["0.2.0"], /CHANGELOG\.en\.md says nothing under \[Unreleased\]/],
  ]) {
    const r = script(dir, "prepare-release.mjs", ...args);
    assert.equal(r.status, 1, args.join());
    assert.match(r.stderr, why);
    assert.equal(git(dir, "status", "--porcelain"), "", args.join());
  }
  await writeFile(join(dir, "note.txt"), "x");
  assert.match(script(dir, "prepare-release.mjs", "0.2.0").stderr, /uncommitted changes/);
});

test("the notes are both changelog sections, unwrapped, with links that work in a Release", async (t) => {
  const dir = await project(t, { ja: JA, en: EN });
  script(dir, "prepare-release.mjs", "0.2.0");
  const r = script(dir, "release-notes.mjs");
  assert.equal(r.status, 0, r.stderr);
  const at = "https://github.com/daiki-moritake/ts2vault/blob/v0.2.0";
  const [ja, en] = r.stdout.split("\n\n---\n\n## English\n\n");
  assert.match(ja, /^導入: .*\/blob\/v0\.2\.0\/docs\/quickstart\.md#rust-なしで試す\)/);
  assert.ok(
    ja.endsWith(
      "### Added\n\n- 読み込みを速くし、鍵を `keyB` で渡せるようにしました" +
        `（[手順](${at}/docs/cli.md#鍵)・[例](${at}/examples/)）。\n\n` +
        "```ts\nlet a: i32;\nlet b: i32;\n```",
    ),
    ja,
  );
  assert.match(
    en,
    /^Installing: .*\/blob\/v0\.2\.0\/docs\/quickstart\.en\.md#try-it-without-rust\)/,
  );
  assert.ok(
    en.endsWith(
      "### Added\n\n- Loading is faster, and the key can be given.\n" +
        `- See the [threat model](${at}/docs/security.en.md) or [this](https://example.com/).\n`,
    ),
    en,
  );
});

test("a text of its own replaces the changelog in the notes", async (t) => {
  const own = "Hello.\n\nSee [this](../cli.md#a) and [the log](../../CHANGELOG.md).\n";
  const dir = await project(t, { more: { "docs/releases/v0.1.0.md": own } });
  const at = "https://github.com/daiki-moritake/ts2vault/blob/v0.1.0";
  assert.equal(
    script(dir, "release-notes.mjs").stdout,
    `Hello.\n\nSee [this](${at}/docs/cli.md#a) and [the log](${at}/CHANGELOG.md).\n`,
  );
});

test("there are no notes for a version the changelogs do not describe", async (t) => {
  for (const [heading, body, why] of [
    ["## [0.0.9] - 2026-01-02", "x", /CHANGELOG\.en\.md has no section "## \[0\.1\.0\]/],
    ["## [0.1.0]", "x", /has no date/],
    ["## [0.1.0] - 2026-01-02", "", /is empty/],
  ]) {
    const dir = await project(t, {
      more: { "CHANGELOG.en.md": `# Log\n\n${heading}\n\n${body}\n` },
    });
    const r = script(dir, "release-notes.mjs");
    assert.equal(r.status, 1, heading);
    assert.match(r.stderr, why);
    assert.equal(r.stdout, "");
  }
});

test("the version in this checkout has its notes", () => {
  const r = script(ROOT, "release-notes.mjs");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.length < 125_000, "GitHub refuses a longer text");
});

/** The lines of one job, and the shell code of one of its steps. */
async function workflow(file, job) {
  const yml = await readFile(join(ROOT, ".github/workflows", file), "utf8");
  const text = yml.split(/^ {2}(?=[\w-]+:$)/m).find((part) => part.startsWith(`${job}:\n`));
  assert.ok(text, `${file} has no job ${job}`);
  const run = (step) => {
    const [, code] = text.split(`- name: ${step}\n`)[1].match(/^ {8}run: \|\n((?: {10}.*\n|\n)+)/m);
    return code.replace(/^ {10}/gm, "");
  };
  return { yml, text, run };
}
// As GitHub runs a step.
const bash = (code, cwd, env) =>
  spawnSync("bash", ["-e", "-c", code], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });

test("the workflow releases a version that has no tag, and only then", async (t) => {
  const { run } = await workflow("release-artifacts.yml", "plan");
  const code = run("Is this version released?");
  const dir = await project(t);
  const origin = await project(t);
  git(dir, "remote", "add", "origin", origin);
  const env = { GITHUB_OUTPUT: join(dir, "output"), GITHUB_STEP_SUMMARY: join(dir, "summary") };
  const plan = async () => {
    await rm(env.GITHUB_OUTPUT, { force: true });
    const { status, stderr } = bash(code, dir, env);
    return status === 0 ? await readFile(env.GITHUB_OUTPUT, "utf8") : stderr;
  };
  git(origin, "tag", "v0.1.0-rc.1");
  git(origin, "tag", "v0.1.00");
  assert.equal(await plan(), "version=0.1.0\nrelease=true\n");
  git(origin, "tag", "v0.1.0");
  assert.equal(await plan(), "version=0.1.0\nrelease=false\n");
  // GitHub cannot be reached: not the same as "no tag".
  git(dir, "remote", "set-url", "origin", join(dir, "nowhere"));
  assert.match(await plan(), /nowhere/);
});

test("the release job publishes the newest commit of main, and nothing else", async (t) => {
  const { run } = await workflow("ci.yml", "release");
  const code = run("Create the tag and the GitHub Release");
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "dist-release"));
  for (const f of ["a.tgz", "b.tgz", "notes.md"]) await writeFile(join(dir, "dist-release", f), f);
  await writeFile(
    join(dir, "gh"),
    `#!/bin/sh
echo "$@" >> "${dir}/calls"
case "$1" in
  api) [ -n "$NEWEST" ] || exit 1; echo "$NEWEST" ;;
  release) exit "\${REFUSED:-0}" ;;
esac
`,
  );
  await chmod(join(dir, "gh"), 0o755);
  const release = async (env) => {
    await rm(join(dir, "calls"), { force: true });
    const { status, stdout, stderr } = bash(code, dir, {
      PATH: `${dir}:${process.env.PATH}`,
      GH_REPO: "me/repo",
      GITHUB_SHA: "abc",
      VERSION: "0.2.0",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
      ...env,
    });
    // Nothing but gh: any other program would complain about these files.
    assert.equal(stderr, "");
    return { status, stdout, calls: await readFile(join(dir, "calls"), "utf8") };
  };
  const asked = "api repos/me/repo/commits/main --jq .sha\n";
  const created =
    "release create v0.2.0 dist-release/a.tgz dist-release/b.tgz " +
    "--target abc --title ts2vault v0.2.0 --notes-file dist-release/notes.md\n";

  assert.deepEqual(await release({ NEWEST: "abc" }), {
    status: 0,
    stdout: "",
    calls: asked + created,
  });
  const moved = await release({ NEWEST: "def" });
  assert.equal(moved.status, 0);
  assert.match(moved.stdout, /^::notice::main has moved on to def/);
  assert.equal(moved.calls, asked);
  const unknown = await release({ NEWEST: "" });
  assert.notEqual(unknown.status, 0);
  assert.equal(unknown.calls, asked);
  assert.notEqual((await release({ NEWEST: "abc", REFUSED: "1" })).status, 0);
});

// What the release job is allowed to do is checked in ci-workflows.test.js.
test("a release waits for every other job, and for the checks of its tarballs", async () => {
  const { yml, text } = await workflow("ci.yml", "release");
  // The whole condition: always() or !cancelled() in it would no longer wait for success.
  assert.equal(
    text
      .match(/^ {4}if: >-\n((?: {6}.*\n)+)/m)[1]
      .replace(/\s+/g, " ")
      .trim(),
    "github.repository == 'daiki-moritake/ts2vault' && " +
      "github.event_name == 'push' && github.ref == 'refs/heads/main' && " +
      "needs.package.outputs.release == 'true'",
  );
  assert.deepEqual(text.match(/^ {6}- .*$/gm), [
    "      - name: Download the tarballs and the notes",
    "      - name: Create the tag and the GitHub Release",
  ]);
  const jobs = [...yml.split(/^jobs:\n/m)[1].matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1]);
  const needs = text.match(/^ {4}needs: \[(.+)\]$/m)[1].split(", ");
  assert.deepEqual([...needs, "release"], jobs);

  const artifacts = await workflow("release-artifacts.yml", "pack");
  // A job that may fail counts as passed.
  for (const file of [yml, artifacts.yml]) assert.doesNotMatch(file, /continue-on-error/);

  // The files that `pack` checked, by id. Without an id the action would take all artifacts.
  for (const [where, line] of [
    [artifacts.text, "        id: upload\n        uses: actions/upload-artifact@"],
    [artifacts.text, "      artifact: ${{ steps.upload.outputs.artifact-id }}\n"],
    [artifacts.yml, "      artifact:\n"],
    [artifacts.yml, "        value: ${{ jobs.pack.outputs.artifact }}\n"],
    [text, "          artifact-ids: ${{ needs.package.outputs.artifact }}\n"],
  ])
    assert.ok(where.includes(line), line);
  assert.match(artifacts.text, /run: node scripts\/check-release\.mjs --tarballs dist-release$/m);
  assert.match(
    (await workflow("release-artifacts.yml", "plan")).text,
    /run: node scripts\/check-release\.mjs$/m,
  );
});
