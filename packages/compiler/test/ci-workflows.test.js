// Rules for .github/ that are easy to break by editing one line, and that nobody would
// notice until it matters: where jobs run, what they trust, and which seeds the fuzzer
// covers. Plain text checks, so no YAML dependency is needed. They expect the layout these
// files use (two spaces per level); a job or a token setting written another way fails.

import { readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const GITHUB = fileURLToPath(new URL("../../../.github/", import.meta.url));

const read = (path) => ({ path, text: readFileSync(join(GITHUB, path), "utf8") });
const workflows = readdirSync(join(GITHUB, "workflows")).map((f) => read(`workflows/${f}`));
const actions = readdirSync(join(GITHUB, "actions")).map((d) => read(`actions/${d}/action.yml`));
const ciYml = workflows.find((w) => w.path === "workflows/ci.yml")?.text ?? "";

// The lines without comments, as [line number, code].
const code = (text) =>
  text
    .split("\n")
    .map((line, i) => [i + 1, line.replace(/(^|\s)#.*$/, "").trimEnd()])
    .filter(([, line]) => line);

// The lines under a top-level key, without the key itself. Empty if the key is missing or
// has its value on the same line.
function section(text, key) {
  const lines = code(text).map(([, line]) => line);
  const start = lines.indexOf(`${key}:`) + 1;
  if (start === 0) return [];
  const end = lines.findIndex((line, i) => i >= start && /^\S/.test(line));
  return lines.slice(start, end < 0 ? undefined : end);
}

// What is wrong with the jobs of a workflow. The indentation matters: a timeout-minutes
// deeper than four spaces belongs to a step and does not bound the job.
function jobProblems(text) {
  const jobs = [];
  for (const line of section(text, "jobs")) {
    if (/^ {2}\S/.test(line)) jobs.push({ name: line.trim().replace(/:$/, ""), keys: [] });
    else if (/^ {4}\S/.test(line)) jobs.at(-1)?.keys.push(line.trim());
  }
  if (jobs.length === 0) return ["no job found"];
  // A job that is another workflow of this repository: that file is checked by itself.
  const calls = workflows.map((w) => `uses: ./.github/${w.path}`);
  const own = jobs.filter(({ keys }) => !keys.some((k) => calls.includes(k)));
  return own.flatMap(({ name, keys }) => [
    ...(keys.some((k) => /^runs-on: ubuntu-(latest|\d\d\.\d\d)(-arm)?$/.test(k))
      ? []
      : [`job ${name}: not on a GitHub-hosted runner`]),
    ...(keys.some((k) => /^timeout-minutes: [1-9]\d*$/.test(k))
      ? []
      : [`job ${name}: no timeout-minutes of its own`]),
  ]);
}

// The one job that may write to the repository: `release` in ci.yml creates the tag and the
// GitHub Release. This returns the text without that job, or with it if the job could run
// for a pull request, may write anything else, or runs code of the repository or of its
// dependencies.
function withoutReleaseJob(text) {
  const job = text.match(/^ {2}release:\n(?: {4}.*\n|\n)+/m)?.[0] ?? "";
  const lines = code(job).map(([, line]) => line);
  const has = (pattern) => lines.some((line) => pattern.test(line));
  const guarded =
    has(/^ {6}github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' &&$/) &&
    !has(/\|\|/) &&
    /^ {4}permissions:\n {6}contents: write\n {4}\S/m.test(lines.join("\n")) &&
    !has(/checkout|uses: \.\/|\b(npm|npx|node)\b/);
  return guarded ? text.replace(job, "") : text;
}

// What a workflow gives away to pull requests. pull_request_target and workflow_run are
// refused everywhere, because both can hand a fork's code the base repository's token.
// Any other workflow that names pull_request, or that another workflow can call, gets a
// read-only token and no secret.
function trustProblems(text) {
  const lines = code(text).map(([, line]) => line);
  const problems = lines
    .filter((line) => /\b(pull_request_target|workflow_run)\b/.test(line))
    .map((line) => `elevated trigger: ${line.trim()}`);
  if (!lines.some((line) => /\b(pull_request|workflow_call)/.test(line))) return problems;

  // One permissions key in the whole file: a second one would be a job widening its token.
  const keys = code(withoutReleaseJob(text)).filter(([, line]) => /\bpermissions\b/.test(line));
  if (keys.length !== 1 || section(text, "permissions").join() !== "  contents: read")
    problems.push("the token must be limited to contents: read, once, for the whole workflow");

  // GitHub also expands ${{ }} inside a shell comment, so expressions are looked for in the
  // full text. Expressions are not case-sensitive.
  if (/\$\{\{[^}]*\bsecrets\b/i.test(text) || lines.some((line) => /\bsecrets\b/i.test(line)))
    problems.push("reads a secret");
  return problems;
}

test("every job runs on a GitHub-hosted runner and has a timeout", () => {
  for (const { path, text } of workflows) assert.deepEqual(jobProblems(text), [], path);
});

test("every third-party action is pinned to a commit SHA, with its version in a comment", () => {
  for (const { path, text } of [...workflows, ...actions]) {
    for (const [i, line] of text.split("\n").entries()) {
      const uses = line.match(/^\s*(?:- )?uses:\s*(.+)$/)?.[1];
      if (!uses || uses.startsWith("./")) continue;
      assert.match(uses, /^[\w./-]+@[0-9a-f]{40} # \S+/, `${path}:${i + 1}`);
    }
  }
});

test("dependencies are installed strictly from the lockfile", () => {
  for (const { path, text } of [...workflows, ...actions])
    for (const [n, line] of code(text)) {
      assert.doesNotMatch(line, /npm (install|i)\b/, `${path}:${n}: use plain npm ci`);
      assert.doesNotMatch(line, /npm ci\s*\|\|/, `${path}:${n}: npm ci must be able to fail`);
    }
});

test("pull requests get a read-only token, no secrets and no elevated trigger", () => {
  assert.ok(section(ciYml, "on").includes("  pull_request:"), "ci.yml must run for every PR");
  for (const { path, text } of workflows) assert.deepEqual(trustProblems(text), [], path);
});

// The checks above only read text, so show that they notice what they are there for.
test("the runner, timeout, token and secret checks catch a planted violation", () => {
  const plant = (from, to) => {
    const planted = ciYml.replace(from, to);
    assert.notEqual(planted, ciYml, `nothing in ci.yml matches ${from}`);
    return planted;
  };
  const LINT = "  lint:\n";
  const FUZZ_ENV = '          FUZZ_COUNT: "2000"\n';

  for (const [text, expected] of [
    [plant(/runs-on: .*/, "runs-on: [self-hosted, macOS]"), /not on a GitHub-hosted runner/],
    [plant(/runs-on: .*/, "runs-on:\n      group: mac"), /not on a GitHub-hosted runner/],
    [plant(/^ {4}timeout-minutes: .*\n/m, ""), /no timeout-minutes of its own/],
    [
      // The number of timeout-minutes lines stays the same, but one now bounds a step only.
      plant(/^ {4}timeout-minutes: .*\n {4}steps:\n/m, "    steps:\n").replace(
        "        run: npm run test:vm\n",
        "        run: npm run test:vm\n        timeout-minutes: 5\n",
      ),
      /no timeout-minutes of its own/,
    ],
  ])
    assert.match(jobProblems(text).join("\n"), expected);

  const called = "    uses: ./.github/workflows/release-artifacts.yml\n";
  assert.match(
    jobProblems(plant(called, "    uses: somebody/else/.github/workflows/x.yml@main\n")).join("\n"),
    /job package: not on a GitHub-hosted runner/,
  );

  const WRITE = "      contents: write\n";
  const DOWNLOAD = "      - name: Download the tarballs and the notes\n";
  for (const [text, expected] of [
    // The release job loses its exception as soon as it is not what it was.
    [plant("github.event_name == 'push' && github.ref", "github.ref"), /contents: read/],
    [plant("needs.package.outputs.release == 'true'\n", "true || true\n"), /contents: read/],
    [plant(WRITE, `${WRITE}      packages: write\n`), /contents: read/],
    [plant(DOWNLOAD, `      - uses: ./.github/actions/setup\n${DOWNLOAD}`), /contents: read/],
    [plant(DOWNLOAD, `      - run: npm ci\n${DOWNLOAD}`), /contents: read/],
    [plant("  release:\n", "  publish:\n"), /contents: read/],
    [plant("GH_TOKEN: ${{ github.token }}", "GH_TOKEN: ${{ secrets.PAT }}"), /reads a secret/],
    ["on:\n  workflow_call:\npermissions: write-all\njobs:\n", /contents: read/],

    [plant("  pull_request:\n", "  pull_request_target:\n"), /elevated trigger/],
    [plant("  pull_request:\n", "  pull_request:\n  workflow_run:\n"), /elevated trigger/],
    [plant(LINT, `${LINT}    permissions:\n      contents: write\n`), /contents: read/],
    [plant(LINT, `${LINT}    permissions: write-all\n`), /contents: read/],
    [plant("  contents: read\n", "  contents: read\n  actions: write\n"), /contents: read/],
    [plant("permissions:\n  contents: read\n", ""), /contents: read/],
    [plant(FUZZ_ENV, `${FUZZ_ENV}          ALL: \${{ toJSON(secrets) }}\n`), /reads a secret/],
    [plant(FUZZ_ENV, `${FUZZ_ENV}          KEY: \${{ SECRETS.KEY }}\n`), /reads a secret/],
    [plant("        run: |\n", "        run: |\n          # ${{ secrets.K }}\n"), /reads a secret/],
    ["on: pull_request\npermissions: write-all\njobs:\n", /contents: read/],
    ["on: [push, pull_request]\njobs:\n", /contents: read/],
  ])
    assert.match(trustProblems(text).join("\n"), expected);
});

// "All six should pass" is an instruction to whoever merges, so a job that the docs do not
// count is a job nobody waits for. `release` is not counted: it does not run before a merge.
test("the docs name every job of ci.yml and give the right number", () => {
  const jobs = section(ciYml, "jobs")
    .filter((line) => /^ {2}\S/.test(line))
    .map((line) => line.trim().replace(/:$/, ""));
  const before = jobs.filter((job) => job !== "release").length;
  const word = ["zero", "one", "two", "three", "four", "five", "six", "seven"][before];
  const doc = (path) => readFileSync(join(GITHUB, "..", path), "utf8");
  const counts = (path, pattern) => [...doc(path).matchAll(pattern)].map((m) => m[1]);
  const inWords = /\b(one|two|three|four|five|six|seven)(?: `ci\.yml`)? (?:jobs|should pass)\b/g;

  for (const [path, found, expected] of [
    ["docs/ci.md", counts("docs/ci.md", /(\d+) ジョブ/g), String(before)],
    ["docs/ci.en.md", counts("docs/ci.en.md", inWords), word],
    ["CONTRIBUTING.md", counts("CONTRIBUTING.md", inWords), word],
  ]) {
    assert.ok(found.length >= 2, `${path}: does not say how many jobs there are`);
    for (const count of found) assert.equal(count, expected, path);
    for (const job of jobs) assert.match(doc(path), new RegExp(`\\b${job}\\b`), `${path}: ${job}`);
  }
  for (const job of jobs) assert.match(ciYml, new RegExp(`^# {3}${job} `, "m"), "ci.yml header");
});

test("the fuzz job's seed windows never overlap between runs", (t) => {
  if (process.platform === "win32") return t.skip("evaluates the job's shell line with bash");
  const count = Number(ciYml.match(/FUZZ_COUNT: "(\d+)"/)?.[1]);
  const start = ciYml.match(/FUZZ_START=(\$\(\(.*\)\))$/m)?.[1];
  assert.ok(count > 0 && start, "could not find the seed window in ci.yml");

  const startOf = (run) =>
    Number(
      execFileSync("bash", ["-c", `echo ${start}`], {
        env: { ...process.env, GITHUB_RUN_NUMBER: String(run), FUZZ_COUNT: String(count) },
      }),
    );
  for (const run of [1, 2, 307, 308, 309, 999_998, 999_999]) {
    assert.ok(startOf(run) + count - 1 < 2 ** 31, `run ${run}: seeds must stay below 2^31`);
    if (run < 999_999)
      assert.equal(startOf(run + 1), startOf(run) + count, `runs ${run} and ${run + 1}`);
  }
  assert.ok(startOf(1_000_000) > 0, "a very large run number wraps instead of overflowing");
});

// GitHub's private report form exists only while the repository setting is on. Somebody
// with a real finding must not end up with no way to report it, or with a public one.
test("a vulnerability can be reported whether or not private reporting is switched on", () => {
  const { text: chooser } = read("ISSUE_TEMPLATE/config.yml");
  assert.doesNotMatch(chooser, /security\/advisories\/new/, "this form may not exist");
  assert.match(chooser, /\/security\/policy$/m);

  const policy = readFileSync(join(GITHUB, "../SECURITY.md"), "utf8");
  const [, fallback] = policy.match(/issues\/new\?template=([\w.-]+)/);
  const { text: request } = read(`ISSUE_TEMPLATE/${fallback}`);
  assert.match(request, /THIS ISSUE IS PUBLIC\. Do not describe the vulnerability/);
  // No headings to fill in: the bug form's "Reproduction" would invite the details.
  assert.doesNotMatch(request.replace(/^---.*?^---/ms, ""), /^#/m);
});
