// What a developer meets first: a .ts2 imported without ?vault, and a message that
// names the file it is about.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadVm, VaultController } from "../../runtime/src/index.js";
import { vite, viteDir } from "../test-support/vite.js";
import { config, project, remove } from "../test-support/project.js";
import { crateWasm } from "../test-support/vm.js";

const skip = crateWasm() ? false : "VM not built (npm run build:vm)";

const IMPORTS = {
  // page -> [the import in it, the import the message must show]
  "src/same.js": ["./game.ts2", "./game.ts2?vault"],
  "src/deep/up.js": ["../game.ts2", "../game.ts2?vault"],
  "src/deep/root.js": ["/src/game.ts2", "/src/game.ts2?vault"],
  "src/deep/alias.js": ["@/game.ts2", "/src/game.ts2?vault"],
};

let dir;
const settings = () => ({
  root: dir,
  configFile: join(dir, "vite.config.js"),
  logLevel: "silent", // the errors are expected
});
const serve = () =>
  vite.createServer({ ...settings(), server: { middlewareMode: true, ws: false } });
const bundle = (entry, more) =>
  vite.build({ ...settings(), build: { write: false, ssr: entry, ...more?.build } });

before(async () => {
  if (skip) return;
  const pages = Object.entries(IMPORTS).flatMap(([page, [wrong, right]]) => [
    [page, `import logic from "${wrong}";\nexport default logic;\n`],
    [page.replace(".js", ".fixed.js"), `export { default } from "${right}";\n`],
  ]);
  const files = {
    "vite.config.js": config({ srcMap: true }, 'resolve: { alias: { "@": "/src" } },'),
    "src/game.ts2": `let score: i32;
export function tick(): void {
  score = 100 / score;
}
`,
    "src/all.js":
      'export * from "./game.ts2?vault";\nexport { default } from "./game.ts2?vault";\n',
    "src/text.js": 'export { default } from "./game.ts2?raw";\n',
    ...Object.fromEntries(pages),
  };
  dir = await project(files, { vite: viteDir });
});
after(() => dir && remove(dir));

test("a .ts2 import without ?vault is refused with the import to write", { skip }, async (t) => {
  const server = await serve();
  t.after(() => server.close());
  for (const [page, [, right]] of Object.entries(IMPORTS)) {
    const explained = (e) => {
      assert.match(e.message, /game\.ts2 is imported without "\?vault"/, page);
      assert.ok(e.message.includes(` in ${page},`), e.message);
      assert.ok(e.message.includes(`import logic from "${right}";`), e.message);
      return true;
    };
    await assert.rejects(server.ssrLoadModule(`/${page}`), explained);
    await assert.rejects(bundle(page), explained);
    // The advice works.
    const { default: logic } = await server.ssrLoadModule(`/${page.replace(".js", ".fixed.js")}`);
    assert.deepEqual(logic.globals, ["score"]);
  }
});

test("a .ts2 import with another query is left alone", { skip }, async (t) => {
  const server = await serve();
  t.after(() => server.close());
  const { default: text } = await server.ssrLoadModule("/src/text.js");
  assert.match(text, /^let score: i32;/);
});

test("in dev a trap names its .ts2 file, and a build does not contain it", { skip }, async (t) => {
  const server = await serve();
  t.after(() => server.close());
  const { default: logic } = await server.ssrLoadModule("/src/same.fixed.js");
  const vault = new VaultController(await loadVm(logic.wasm), logic);
  t.mock.method(console, "error", () => {}); // the frame, which dev also prints
  vault.tick();
  assert.match(vault.stats.lastTrap.frame, /at src\/game\.ts2:3:\d+/);

  // Even with the source map, which this project asks for. Minified, because bundlers
  // write file names into comments of their own.
  const { output } = await bundle("src/same.fixed.js", { build: { minify: true } });
  const [{ code }] = output;
  assert.match(code, /srcMap/);
  assert.doesNotMatch(code, /game\.ts2|\bfile\b/);
});

test("a build has every export that the types promise", { skip }, async (t) => {
  // A missing one stops the build of an app that imports it.
  const types = await readFile(new URL("../client.d.ts", import.meta.url), "utf8");
  const promised = [...types.matchAll(/^ {2}export (?:const (\w+)|(default))/gm)]
    .map(([, name, main]) => name ?? main)
    .sort();
  assert.ok(promised.includes("wasm") && promised.includes("default"), promised);

  const server = await serve();
  t.after(() => server.close());
  assert.deepEqual(Object.keys(await server.ssrLoadModule("/src/game.ts2?vault")).sort(), promised);
  const { output } = await bundle("src/all.js", { build: { minify: true } });
  const [{ code, exports }] = output;
  assert.deepEqual(exports.sort(), promised);
  assert.doesNotMatch(code, /game\.ts2/);
});
