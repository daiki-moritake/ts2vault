// WebAssembly under a Content-Security-Policy. The code runs as a script of the page,
// because what a test evaluates there may be exempt from the policy.

import { expect } from "@playwright/test";
import { compile } from "../../compiler/src/index.js";
import { test } from "../test-support/page.js";

const { module, seed, nonce, globalIndex } = compile(
  "let n: i32;\nexport function tick(): void { n = n + 1; }",
  { srcMap: false },
);
const SCRIPT = `
import { loadVm, VaultController } from "/src/index.js";
const logic = {
  module: new Uint8Array(${JSON.stringify([...module])}),
  seed: ${seed},
  nonce: ${nonce},
  globalIndex: new Map(${JSON.stringify([...globalIndex])}),
};
export const outcome = async () => {
  let evaluated = true;
  try { (0, eval)("1"); } catch { evaluated = false; }
  try {
    const vault = new VaultController(await loadVm("/vm.wasm"), logic);
    return { ran: vault.tick(), evaluated };
  } catch (e) {
    return { message: e.message, cause: e.cause?.name, evaluated };
  }
};
`;
const FILES = {
  "/run.js": SCRIPT,
  "/page.js": `import { outcome } from "/run.js"; window.outcome = await outcome();`,
  "/worker.js": `import { outcome } from "/run.js"; postMessage(await outcome());`,
  "/starts-worker.js": `
    new Worker("/worker.js", { type: "module" }).onmessage = (e) => (window.outcome = e.data);
  `,
};

/** What `script` reports. `workerPolicy` is the header of the worker's own file. */
async function outcome(page, script, workerPolicy) {
  await page.route(
    (url) => url.pathname in FILES,
    (route) => {
      const { pathname } = new URL(route.request().url());
      const headers = { "content-type": "text/javascript" };
      if (pathname === "/worker.js" && workerPolicy)
        headers["content-security-policy"] = workerPolicy;
      return route.fulfill({ body: FILES[pathname], headers });
    },
  );
  await page.addScriptTag({ url: script, type: "module" });
  return (await page.waitForFunction(() => window.outcome)).jsonValue();
}

const STRICT = "default-src 'self'";
const ALLOWED = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'";
const refused = {
  message: expect.stringMatching(/Content-Security-Policy .*'wasm-unsafe-eval'/),
  cause: "CompileError",
  evaluated: false,
};
const allowed = { ran: "ok", evaluated: false }; // WebAssembly, but still no eval()

test.describe("a policy that does not mention WebAssembly", () => {
  test.use({ headers: { "content-security-policy": STRICT } });

  test("the error says what to add to the policy", async ({ page }) => {
    expect(await outcome(page, "/page.js")).toEqual(refused);
  });

  test("a worker has the policy of its own file", async ({ page }) => {
    expect(await outcome(page, "/starts-worker.js", ALLOWED)).toEqual(allowed);
  });
});

test.describe("a policy with 'wasm-unsafe-eval'", () => {
  test.use({ headers: { "content-security-policy": ALLOWED } });

  test("the VM runs, and eval() stays forbidden", async ({ page }) => {
    expect(await outcome(page, "/page.js")).toEqual(allowed);
  });

  test("a worker has the policy of its own file", async ({ page }) => {
    expect(await outcome(page, "/starts-worker.js", STRICT)).toEqual(refused);
  });
});
