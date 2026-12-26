import { expect, test } from "@playwright/test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { listenOn } from "../../runtime/test-support/serve.js";
import { config, filesIn, plugin, project, remove } from "../test-support/project.js";
import { vite, viteDir } from "../test-support/vite.js";

// The page and each worker have a module of their own, so that the files the plugin
// writes show whose modules they list.
const logic = (add) =>
  `let n: i32;\nlet out: i32;\nexport function tick(): void { out = n + ${add}; }\n`;
const RUN = `
import { loadVm, VaultController } from "@ts2vault/runtime";
export async function run(logic, n) {
  const vault = new VaultController(await loadVm(logic.wasm), logic);
  vault.set("n", n);
  return vault.tick() + " " + vault.get("out");
}
`;
const worker = (name) => `
import logic from "./${name}.ts2?vault";
import { run } from "./run.js";
self.onmessage = (e) => run(logic, e.data).then(postMessage, (e) => postMessage(e.message));
`;
const FILES = {
  "index.html": `<!doctype html><body><script type="module" src="/main.js"></script></body>`,
  "run.js": RUN,
  "page.ts2": logic(1),
  "plain.ts2": logic(2),
  "suffix.ts2": logic(3),
  "inline.ts2": logic(4),
  "plain.js": worker("plain"),
  "suffix.js": worker("suffix"),
  "inline.js": worker("inline"),
  "main.js": `
    import logic from "./page.ts2?vault";
    import { run } from "./run.js";
    import SuffixWorker from "./suffix.js?worker";
    import InlineWorker from "./inline.js?worker&inline";
    const show = (name) => (text) => (document.body.dataset[name] = text);
    const ask = (name, worker) => {
      worker.onmessage = (e) => show(name)(e.data);
      worker.onerror = (e) => show(name)("worker error: " + e.message);
      worker.postMessage(100);
    };
    run(logic, 100).then(show("page"), (e) => show("page")(e.message));
    ask("plain", new Worker(new URL("./plain.js", import.meta.url), { type: "module" }));
    ask("suffix", new SuffixWorker());
    ask("inline", new InlineWorker());
  `,
};
const ANSWERS = { page: "ok 101", plain: "ok 102", suffix: "ok 103", inline: "ok 104" };

const cleanup = [];
test.afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

async function app(viteConfig, files = FILES) {
  const dir = await project({ ...files, "vite.config.js": viteConfig }, { vite: viteDir });
  cleanup.push(() => remove(dir));
  return { dir, configFile: join(dir, "vite.config.js") };
}

async function built(viteConfig, at, files) {
  const { dir, configFile } = await app(viteConfig, files);
  await vite.build({ root: dir, configFile });
  const server = await listenOn(join(dir, "dist"), { at });
  cleanup.push(() => server.close());
  return { dir, url: server.origin + (at ?? "/") };
}

async function expectAnswers(page, url, answers = ANSWERS) {
  await page.goto(url);
  for (const [name, text] of Object.entries(answers))
    await expect(page.locator("body")).toHaveAttribute(`data-${name}`, text);
}

test("web workers run .ts2 modules on the dev server", async ({ page }) => {
  const { dir, configFile } = await app(config());
  const server = await vite.createServer({ root: dir, configFile, server: { port: 0 } });
  cleanup.push(() => server.close());
  await server.listen();
  await expectAnswers(page, `http://127.0.0.1:${server.httpServer.address().port}/`);
});

test("web workers run .ts2 modules in a build, without configuring them", async ({ page }) => {
  const { dir, url } = await built(config({ rotateSeed: true, report: true }));
  await expectAnswers(page, url);

  // Vite bundles every worker apart, with a plugin instance of its own. All of them
  // write the same two files, which have to end up with everybody's modules.
  for (const file of ["ts2vault-build-manifest.json", "ts2vault-protection-report.json"]) {
    const { modules } = JSON.parse(await readFile(join(dir, file), "utf8"));
    const names = modules.map((m) => m.source.slice(dir.length + 1)).sort();
    expect(names, file).toEqual(["inline.ts2", "page.ts2", "plain.ts2", "suffix.ts2"]);
  }
  // One VM for all of them, still a hashed file of its own.
  const assets = await readdir(join(dir, "dist/assets"));
  expect(assets.filter((f) => f.endsWith(".wasm"))).toEqual([
    expect.stringMatching(/^ts2vault_vm-[\w-]{8}\.wasm$/),
  ]);
});

test("a plugin the app adds to worker.plugins itself is the one that counts", async ({ page }) => {
  const mine = `[${plugin({ rotateSeed: true, nonce: 7 })}]`;
  const plugins = vite.version.startsWith("4.") ? mine : `() => ${mine}`;
  const { dir, url } = await built(
    config({ rotateSeed: true }, `worker: { format: "es", plugins: ${plugins} },`),
  );
  await expectAnswers(page, url);
  const { modules } = JSON.parse(await readFile(join(dir, "ts2vault-build-manifest.json"), "utf8"));
  const nonces = Object.fromEntries(modules.map((m) => [m.source.slice(dir.length + 1), m.nonce]));
  expect(nonces).toEqual({ "page.ts2": 0, "plain.ts2": 7, "suffix.ts2": 7, "inline.ts2": 7 });
});

// Rollup knows the files of one bundle at a time, but one plugin instance can serve
// several: Vite 4 has a single one for all workers, and an app can do the same.
const EVERYWHERE = `
import ts2vault from "@ts2vault/vite";
const vault = ${plugin()};
const plugins = [vault];
export default {
  logLevel: "error",
  plugins,
  worker: { plugins: ${vite.version.startsWith("4.") ? "plugins" : "() => plugins"} },
};
`;
for (const [title, viteConfig] of [
  ["", config()],
  [", with one plugin instance for everything", EVERYWHERE],
])
  test(`workers can use different numbers of .ts2 modules${title}`, async ({ page }) => {
    const { url } = await built(viteConfig, "/", {
      ...FILES,
      "suffix.js": `
        import logic from "./suffix.ts2?vault";
        import other from "./plain.ts2?vault";
        import { run } from "./run.js";
        self.onmessage = async (e) => postMessage([await run(logic, e.data), await run(other, e.data)]);
      `,
    });
    await expectAnswers(page, url, { ...ANSWERS, suffix: "ok 103,ok 102" });
  });

test("web workers find the VM when the app does not know its own address", async ({ page }) => {
  const { url } = await built(config({}, `base: "./",`), "/some/folder/");
  const { inline: _, ...answers } = ANSWERS; // an inline worker has no address at all
  await expectAnswers(page, url, answers);
});

test("the worker shown in the docs answers 98", async ({ page }) => {
  for (const doc of ["integration.md", "integration.en.md"]) {
    const files = await filesIn(doc, ["src/score.ts2", "src/score.worker.js", "src/main.js"]);
    const html = `<!doctype html><script type="module" src="/src/main.js"></script>`;
    const { url } = await built(config(), "/", { ...files, "index.html": html });
    const said = page.waitForEvent("console", (m) => m.type() === "log");
    await page.goto(url);
    expect((await said).text(), doc).toBe("98");
  }
});
