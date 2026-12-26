// Rules for .github/ that are easy to break by editing one line, and that nobody would
// notice until it matters: where jobs run, what they trust, and which seeds the fuzzer
// covers. Plain text checks, so no YAML dependency is needed.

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

// The lines without comments, as [line number, code].
const code = (text) =>
  text
    .split("\n")
    .map((line, i) => [i + 1, line.replace(/(^|\s)#.*$/, "")])
    .filter(([, line]) => line.trim());

test("every job runs on a GitHub-hosted runner and has a timeout", () => {
  for (const { path, text } of workflows) {
    const lines = code(text).map(([, line]) => line.trim());
    const runners = lines.filter((l) => l.startsWith("runs-on:"));
    assert.ok(runners.length > 0, `${path}: no job found`);
    for (const runner of runners)
      assert.match(runner, /^runs-on: ubuntu-[\w.-]+$/, `${path}: not a hosted runner`);
    const timeouts = lines.filter((l) => /^timeout-minutes: \d+$/.test(l));
    assert.equal(timeouts.length, runners.length, `${path}: every job needs timeout-minutes`);
  }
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

test("CI gives pull requests no secrets and no elevated trigger", () => {
  for (const { path, text } of workflows)
    for (const [n, line] of code(text))
      assert.doesNotMatch(line, /pull_request_target/, `${path}:${n}`);

  const ci = code(workflows.find((w) => w.path === "workflows/ci.yml").text)
    .map(([, line]) => line)
    .join("\n");
  assert.match(ci, /^ {2}pull_request:$/m, "ci.yml must run for every pull request");
  assert.match(ci, /^permissions:\n {2}contents: read\n\S/m, "read-only token, nothing else");
  assert.doesNotMatch(ci, /secrets\s*[.[]/);
});

test("the fuzz job's seed windows never overlap between runs", (t) => {
  if (process.platform === "win32") return t.skip("evaluates the job's shell line with bash");
  const ci = workflows.find((w) => w.path === "workflows/ci.yml").text;
  const count = Number(ci.match(/FUZZ_COUNT: "(\d+)"/)?.[1]);
  const start = ci.match(/FUZZ_START=(\$\(\(.*\)\))$/m)?.[1];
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
