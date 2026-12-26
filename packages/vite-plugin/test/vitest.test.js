// ?vault modules in Vitest, which runs an app's modules in Node without serving
// any URL. The project is the one docs/integration.md shows, so that the examples
// a reader copies are known to work.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import ts2vault from "../src/index.js";
import { config, project, remove } from "../test-support/project.js";
import { crateWasm, keyedWasm } from "../test-support/vm.js";

const run = promisify(execFile);
const vitest = join(
  dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);
const skip = crateWasm() ? false : "VM not built (npm run build:vm)";

/** The code blocks of a page that start with the name of their file. */
async function filesIn(doc) {
  const text = await readFile(new URL(`../../../docs/${doc}`, import.meta.url), "utf8");
  return Object.fromEntries(
    [...text.matchAll(/^```\w+\n(\/\/ (src\/\S+)\n[^]*?)^```$/gm)].map(([, code, name]) => [
      name,
      code,
    ]),
  );
}

async function runVitest(cwd, env = {}) {
  const args = [vitest, "run", "--reporter=json", "--no-color"];
  const { stdout } = await run(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    timeout: 60_000,
  }).catch((e) => e); // failed tests also mean a non-zero exit code
  const start = stdout.indexOf("{");
  assert.ok(start >= 0, `no report from Vitest: ${stdout}`);
  return JSON.parse(stdout.slice(start)).testResults.flatMap((file) =>
    file.assertionResults.length
      ? file.assertionResults.map((r) => r.failureMessages[0] ?? r.status)
      : [file.message],
  );
}

const REACT = config().replace(
  "plugins: [",
  'plugins: [(await import("@vitejs/plugin-react")).default(), ',
);

for (const doc of ["integration.md", "integration.en.md"]) {
  test(`the tests shown in ${doc} pass, in Node and in jsdom`, { skip }, async (t) => {
    const files = await filesIn(doc);
    assert.deepEqual(Object.keys(files), [
      "src/score.ts2",
      "src/score.test.js",
      "src/Grader.jsx",
      "src/Grader.test.jsx",
    ]);
    const dir = await project(
      { ...files, "vite.config.js": REACT },
      { links: ["vitest", "jsdom", "react", "react-dom", "@vitejs/plugin-react"] },
    );
    t.after(() => remove(dir));
    assert.deepEqual(await runVitest(dir), ["passed", "passed"]);
  });
}

test("a run after the key was changed uses the new key", { skip }, async (t) => {
  const keyB = 0x5eedf00d;
  const wasm = await keyedWasm(t, keyB);
  if (!wasm) return;
  const files = await filesIn("integration.en.md");
  const dir = await project(
    { "src/score.ts2": files["src/score.ts2"], "src/score.test.js": files["src/score.test.js"] },
    { links: ["vitest"] },
  );
  t.after(() => remove(dir));
  assert.deepEqual(await runVitest(dir), ["passed"]);

  await writeFile(join(dir, "vm.wasm"), wasm);
  await writeFile(join(dir, "vite.config.js"), config({ wasmPath: "vm.wasm" }));
  assert.deepEqual(await runVitest(dir, { TS2VAULT_KEY_B: String(keyB) }), ["passed"]);
});

// From version 5 on, Vitest keeps transformed modules on disk by default, under a
// key made from the file alone. (The version installed here does not, so this only
// checks what the plugin tells it.)
test("Vitest is told not to keep what depends on the key", async () => {
  const VAULT = "/app/src/score.ts2?vault";
  for (const name of ["defineCacheKeyGenerator", "experimental_defineCacheKeyGenerator"]) {
    let keyOf;
    const plugin = ts2vault({ allowDefaultKeyB: true });
    plugin.configureVitest({ [name]: (fn) => (keyOf = fn) });
    assert.equal(keyOf({ id: VAULT }), false, name);
    assert.equal(keyOf({ id: plugin.resolveId("virtual:ts2vault/vm") }), false, name);
    assert.equal(keyOf({ id: "/app/src/main.js" }), undefined, name);
  }
  ts2vault({ allowDefaultKeyB: true }).configureVitest({}); // a Vitest without a cache
});
