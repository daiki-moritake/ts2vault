// The plugin inside real Vite projects: rendering on a server, loading the VM in
// the client more than once, rebuilding on an edit, and a CommonJS config. The
// project sees the packages through node_modules, as an installed app does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build, createServer } from "vite";
import { loadVm, VaultModule } from "../../runtime/src/index.js";
import { parsePage } from "../../../scripts/quickstart/page.mjs";
import { CRATE_WASM, crateWasm } from "../test-support/vm.js";

const run = promisify(execFile);
const packages = fileURLToPath(new URL("../..", import.meta.url));
const viteDir = dirname(createRequire(import.meta.url).resolve("vite/package.json"));
const skip = crateWasm() ? false : "VM not built (npm run build:vm)";

const GAME = "let score: i32;\nexport function tick(): void { score = score + 1; }\n";
const PAGE = `
import logic from "./game.ts2?vault";
export const render = () => "slots: " + logic.globals.join();
export { logic };
`;
const OPTIONS = JSON.stringify({ wasmPath: CRATE_WASM, allowDefaultKeyB: true });

async function project(t, files) {
  // The real path, because Vite reports files by it (macOS's tmpdir is a link).
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ts2vault-app-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "node_modules/@ts2vault"), { recursive: true });
  await symlink(viteDir, join(dir, "node_modules/vite"));
  for (const [name, folder] of [
    ["vite", "vite-plugin"],
    ["compiler", "compiler"],
    ["runtime", "runtime"],
  ]) {
    await symlink(join(packages, folder), join(dir, "node_modules/@ts2vault", name));
  }
  const all = { "game.ts2": GAME, "page.js": PAGE, ...files };
  for (const [name, text] of Object.entries(all)) await writeFile(join(dir, name), text);
  return dir;
}

const ESM = {
  "package.json": '{"type":"module"}',
  "vite.config.js": `
    import ts2vault from "@ts2vault/vite";
    export default { logLevel: "error", plugins: [ts2vault(${OPTIONS})] };
  `,
};

// In a process of its own, because the failure looked for is that it dies.
async function node(cwd, script) {
  await writeFile(join(cwd, "run.mjs"), script);
  const { stdout } = await run(process.execPath, ["run.mjs"], { cwd, timeout: 30_000 });
  return stdout.trim();
}
const LATER = "await new Promise((r) => setTimeout(r, 200));"; // for a rejection to surface

test("a ?vault import can be rendered on the dev server's SSR", { skip }, async (t) => {
  const dir = await project(t, ESM);
  const out = await node(
    dir,
    `import { createServer } from "vite";
     const server = await createServer({ server: { middlewareMode: true }, appType: "custom" });
     const { render } = await server.ssrLoadModule("/page.js");
     ${LATER}
     console.log(render());
     await server.close();`,
  );
  assert.equal(out, "slots: score");
});

test("a ?vault import can be rendered from an SSR build", { skip }, async (t) => {
  const dir = await project(t, ESM);
  await build({ root: dir, configFile: join(dir, "vite.config.js"), build: { ssr: "page.js" } });
  const out = await node(
    dir,
    `const { render } = await import("./dist/page.js"); ${LATER} console.log(render());`,
  );
  assert.equal(out, "slots: score");
});

test("in the client, the emitted module can be loaded again and again", { skip }, async (t) => {
  const dir = await project(t, ESM);
  const server = await createServer({
    root: dir,
    configFile: join(dir, "vite.config.js"),
    server: { port: 0, host: "127.0.0.1" },
  });
  t.after(() => server.close());
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  globalThis.location = new URL(`${origin}/`); // what a page would resolve the URL against
  t.after(() => delete globalThis.location);

  const served = await fetch(`${origin}/@ts2vault/vm.wasm`);
  assert.equal(served.headers.get("content-type"), "application/wasm");
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), crateWasm());

  const { logic } = await server.ssrLoadModule("/page.js");
  const scores = [];
  for (const ticks of [1, 2, 3]) {
    const vm = await loadVm(logic.wasm);
    const m = VaultModule.create(vm, logic.module, logic.seed, logic.globalIndex, logic.nonce);
    for (let i = 0; i < ticks; i++) m.tick();
    scores.push(m.get("score"));
  }
  assert.deepEqual(scores, [1, 2, 3], "each load is a fresh VM");
});

test("vite build --watch rebuilds when the .ts2 file changes", { skip }, async (t) => {
  const dir = await project(t, ESM);
  const watcher = await build({
    root: dir,
    configFile: join(dir, "vite.config.js"),
    build: { watch: {}, ssr: "page.js", minify: false },
  });
  t.after(() => watcher.close());
  const built = () =>
    new Promise((done, failed) => {
      const timer = setTimeout(() => failed(new Error("no rebuild within 10 s")), 10_000);
      const on = (e) => {
        if (e.code !== "END" && e.code !== "ERROR") return;
        clearTimeout(timer);
        watcher.off("event", on);
        if (e.code === "END") done();
        else failed(e.error);
      };
      watcher.on("event", on);
    });
  const globals = async () =>
    (await readFile(join(dir, "dist/page.js"), "utf8")).match(/\["\w+"\]/);

  await built();
  assert.deepEqual([...(await globals())], ['["score"]']);
  const again = built();
  await writeFile(join(dir, "game.ts2"), GAME.replaceAll("score", "lives"));
  await again;
  assert.deepEqual([...(await globals())], ['["lives"]']);
});

test("vite.config.js works in a project without type: module", { skip }, async (t) => {
  const configs = {
    import: `import ts2vault from "@ts2vault/vite";
      export default { logLevel: "error", plugins: [ts2vault(${OPTIONS})] };`,
    require: `const ts2vault = require("@ts2vault/vite");
      module.exports = { logLevel: "error", plugins: [ts2vault(${OPTIONS})] };`,
  };
  for (const [style, config] of Object.entries(configs)) {
    const dir = await project(t, { "package.json": "{}", "vite.config.js": config });
    // Vite's CLI, because that is where the config is loaded the way users see it.
    const cli = join(viteDir, "bin/vite.js");
    await run(process.execPath, [cli, "build", "--ssr", "page.js"], { cwd: dir });
    assert.ok((await readdir(join(dir, "dist"))).length > 0, `${style}: built`);
  }
});

test(
  "the documented way to read a CLI artifact works, without bundling the compiler",
  { skip },
  async (t) => {
    for (const doc of ["cli.md", "cli.en.md"]) {
      const text = await readFile(join(packages, "../docs", doc), "utf8");
      const example = text.match(/```js\n([^`]*deserializeArtifact[^`]*)```/)[1];
      const dir = await project(t, {
        "package.json": '{"type":"module"}',
        "logic.ts2":
          "let a: i32;\nlet b: i32;\nlet sum: i32;\nexport function tick(): void { sum = a + b; }\n",
        "example.js": example,
      });
      const cli = join(packages, "compiler/bin/ts2vault.js");
      const args = ["compile", "logic.ts2", "-o", "logic.vault.json", "--copy-wasm"];
      await run(process.execPath, [cli, ...args, "--wasm", CRATE_WASM], { cwd: dir });

      await build({
        root: dir,
        configFile: false,
        logLevel: "error",
        build: {
          target: "esnext",
          lib: { entry: "example.js", formats: ["es"], fileName: "example" },
        },
      });
      const { size } = await stat(join(dir, "dist/example.js"));
      assert.ok(size < 40_000, `${doc}: the bundle is ${size} bytes, is the compiler in it?`);

      // Run the bundle, with just enough of a page: a location, and a fetch() that
      // serves the project folder.
      const out = await node(
        dir,
        `import { readFile } from "node:fs/promises";
       globalThis.location = new URL("https://app.example/");
       globalThis.fetch = async (url) => new Response(
         await readFile("." + new URL(url, location).pathname),
         { headers: { "content-type": "application/wasm" } },
       );
       await import("./dist/example.js");`,
      );
      assert.equal(out, "13", doc);
    }
  },
);

test("the files in getting-started make a working app", { skip }, async (t) => {
  for (const doc of ["getting-started.md", "getting-started.en.md"]) {
    const files = parsePage(await readFile(join(packages, "../docs", doc), "utf8"))
      .filter((block) => block.file)
      .map((block) => [block.file, block.code]);
    assert.deepEqual(
      files.map(([name]) => name),
      ["src/logic/price.ts2", "vite.config.js", "src/ts2vault.d.ts", "src/main.js"],
      doc,
    );
    const dir = await project(t, { "package.json": '{"type":"module"}' });
    await mkdir(join(dir, "src/logic"), { recursive: true });
    for (const [name, text] of files) await writeFile(join(dir, name), text);

    const server = await createServer({
      root: dir,
      configFile: join(dir, "vite.config.js"),
      logLevel: "error",
      server: { port: 0, host: "127.0.0.1" },
    });
    try {
      await server.listen();
      globalThis.location = new URL(`http://127.0.0.1:${server.httpServer.address().port}/`);
      const printed = new Promise((done) => t.mock.method(console, "log", done));
      await server.ssrLoadModule("/src/main.js");
      assert.equal(await printed, 13800, doc);
    } finally {
      t.mock.restoreAll();
      delete globalThis.location;
      await server.close();
    }
  }
});
