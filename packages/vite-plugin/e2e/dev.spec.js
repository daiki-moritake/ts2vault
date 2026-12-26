import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { listen } from "../../runtime/test-support/serve.js";
import { config, project, remove } from "../test-support/project.js";
import { vite, viteDir } from "../test-support/vite.js";
import { keyedWasm } from "../test-support/vm.js";

const score = (answer) => `
const ANSWER: i32 = ${answer};
let guess: i32;
let score: i32;
export function tick(): void {
  score = max(100 - abs(ANSWER - guess), 0);
}
`;
const MAIN = `
import { loadVm, VaultController } from "@ts2vault/runtime";
import logic from "./score.ts2?vault";
const sum = (bytes) => bytes.reduce((a, b) => (a * 31 + b) | 0, 0);
async function grade(guess) {
  const vault = new VaultController(await loadVm(logic.wasm), logic);
  document.title = "VM " + sum(logic.wasm());
  vault.set("guess", guess);
  return vault.tick() + " " + vault.get("score");
}
grade(40).then(
  (text) => (document.body.textContent = text),
  (e) => (document.body.textContent = e.message),
);
`;

let dir, server, backend;

test.beforeEach(async () => {
  dir = await project({ "src/score.ts2": score(42), "src/main.js": MAIN }, { vite: viteDir });
  // A port chosen here, because with 0 Vite takes another one when it restarts.
  const free = await listen(() => null);
  await free.close();
  server = await vite.createServer({
    root: dir,
    configFile: join(dir, "vite.config.js"),
    server: { port: Number(new URL(free.origin).port), strictPort: true },
  });
  await server.listen();
  // How Rails, Laravel or Django use Vite: they render the page, on a port of their
  // own, and only the scripts in it come from the dev server.
  const scripts = free.origin;
  const html = `<!doctype html><body>waiting</body>
    <script type="module" src="${scripts}/@vite/client"></script>
    <script type="module" src="${scripts}/src/main.js"></script>`;
  backend = await listen((path) => path === "/" && { body: html, type: "text/html" });
});

test.afterEach(async () => {
  await server?.close();
  await backend?.close();
  if (dir) await remove(dir);
});

test("a page from another server loads the VM, and follows an edited .ts2 file", async ({
  page,
}) => {
  await page.goto(backend.origin);
  await expect(page.locator("body")).toHaveText("ok 98");
  await writeFile(join(dir, "src/score.ts2"), score(50));
  await expect(page.locator("body")).toHaveText("ok 90");
});

test("a new key in vite.config.js reaches the module and the VM together", async ({ page }) => {
  const keyB = 0x5eedf00d;
  const wasm = await keyedWasm({ skip: (why) => test.skip(true, why) }, keyB);
  await page.goto(backend.origin);
  await expect(page.locator("body")).toHaveText("ok 98");
  const before = await page.title();

  await writeFile(join(dir, "vm.wasm"), wasm);
  await writeFile(join(dir, "vite.config.js"), config({ wasmPath: "vm.wasm", keyB }));
  await expect(page).not.toHaveTitle(before); // the server restarts, then the page reloads
  await expect(page).toHaveTitle(/^VM /);
  await expect(page.locator("body")).toHaveText("ok 98");
});
