// Loading the VM: every source loadVm() accepts can be used any number of times,
// each call returns an independent VM, a failure can be retried, and two modules
// cannot silently share one VM.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { loadVm, VaultModule, VaultController } from "../src/index.js";
import { WASM_BYTES, freshUrl, logicOf, withBrowser } from "../test-support/dom.js";

const COUNTER = `
  let n: i32;
  export function tick(): void { n = n + 1; }
`;
const ok = (type = "application/wasm") =>
  new Response(WASM_BYTES, type ? { headers: { "content-type": type } } : {});

// Load twice from one source and prove both results are working, separate VMs.
async function loadsTwice(source) {
  const logic = logicOf(COUNTER);
  const [a, b] = await Promise.all([loadVm(source), loadVm(source)]);
  const c = await loadVm(source);
  assert.notEqual(a.memory, b.memory);
  assert.notEqual(b.memory, c.memory);
  const [ma, mb, mc] = [a, b, c].map((vm) =>
    VaultModule.create(vm, logic.module, logic.seed, logic.globalIndex),
  );
  ma.set("n", 10);
  mb.set("n", 20);
  mc.set("n", 30);
  for (const m of [ma, mb, mc]) assert.equal(m.tick(), "ok");
  assert.deepEqual([ma.get("n"), mb.get("n"), mc.get("n")], [11, 21, 31]);
}

test("loadVm: one Response promise can be loaded again and again", async () => {
  await loadsTwice(Promise.resolve(ok()));
});

test("loadVm: a Response, and the promise it came from, can both be reused", async () => {
  const response = ok();
  await loadsTwice(response);
  await loadsTwice(Promise.resolve(response));
});

test("loadVm: bytes in every form, and a promise of them", async () => {
  await loadsTwice(WASM_BYTES);
  await loadsTwice(WASM_BYTES.slice().buffer);
  // A view into a larger buffer must load the view, not the buffer.
  const padded = new Uint8Array(WASM_BYTES.length + 16);
  padded.set(WASM_BYTES, 8);
  await loadsTwice(new DataView(padded.buffer, 8, WASM_BYTES.length));
  await loadsTwice(Promise.resolve(WASM_BYTES));
});

test("loadVm: a URL, or a function returning one, is fetched once and only when used", async () => {
  await withBrowser(async ({ fetches }) => {
    const url = freshUrl();
    const { pathname } = new URL(url);
    const lazy = () => url;
    assert.deepEqual(fetches, [], "nothing is fetched before the first loadVm()");
    await loadsTwice(lazy);
    // Another .ts2 module of the same app points at the same file.
    await loadsTwice(() => new URL(pathname, "https://app.test/x/y"));
    await loadsTwice(pathname);
    assert.deepEqual(fetches, [url], "one download for all of them");
    await loadsTwice("vm.wasm");
    assert.equal(fetches[1], "https://app.test/game/vm.wasm", "relative to the page");
  });
});

// Vite gives the VM a path from the site's root in a build with an absolute `base`.
test("loadVm: a path is resolved in a web worker too, also in one made from inline code", async () => {
  const { fetch } = globalThis;
  const fetched = [];
  globalThis.fetch = async (url) => (fetched.push(url), ok());
  try {
    const { pathname } = new URL(freshUrl());
    for (const address of [
      "https://worker.test/assets/worker.js",
      "blob:https://inline.test/8e1c2a0e-6f0f-4c5e-9a4e-0d6c6f6f1a11",
    ]) {
      const { protocol, origin, href } = new URL(address);
      globalThis.location = { protocol, origin, href };
      await loadVm(pathname);
      assert.equal(fetched.at(-1), origin + pathname);
    }
  } finally {
    globalThis.fetch = fetch;
    delete globalThis.location;
  }
});

test("loadVm: bytes are not cached, so a changed buffer is seen", async () => {
  const bytes = WASM_BYTES.slice();
  await loadVm(bytes);
  bytes.fill(0);
  await assert.rejects(loadVm(bytes));
});

test("loadVm: a failed fetch is not remembered; the next call retries", async () => {
  await withBrowser(async ({ fetches, respond }) => {
    const url = freshUrl();
    const lazy = () => url;
    const works = respond.with;

    respond.with = () => {
      throw new TypeError("network down");
    };
    await assert.rejects(loadVm(lazy), /could not fetch the VM wasm from https:.*\.wasm: network/);
    respond.with = () => new Response("nope", { status: 503 });
    await assert.rejects(loadVm(lazy), /HTTP 503/);

    respond.with = works;
    await loadsTwice(lazy);
    assert.equal(fetches.length, 3, "two failures, then one download that is reused");
  });
});

test("loadVm: wasm served with another MIME type still loads", async () => {
  // A real HTTP response, so that this covers the engine's own MIME check.
  const types = ["application/octet-stream", "application/wasm; charset=utf-8", null];
  const server = createServer((req, res) => {
    const type = types[Number(req.url.slice(1))];
    if (type) res.setHeader("content-type", type);
    res.end(WASM_BYTES);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    for (const i of types.keys()) {
      await loadsTwice(fetch(`http://127.0.0.1:${server.address().port}/${i}`));
    }
  } finally {
    server.close();
  }
});

test("loadVm: a page returned instead of the wasm, and no source at all, say so", async () => {
  // What a single-page-app host answers for a file that is not there.
  const html = new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
  await assert.rejects(loadVm(html), /not a wasm file \(content-type: text\/html/);
  await assert.rejects(loadVm(undefined), /loadVm\(\) got no wasm.*logic\.wasm/);
  await assert.rejects(loadVm(logicOf(COUNTER)), /loadVm\(\) got no wasm.*logic\.wasm/);
});

// e2e/csp.spec.js has the real thing, in Chromium. The other browsers word it differently.
test("loadVm: only a refusal by the page's policy is explained as one", async (t) => {
  const refusals = [
    "call to WebAssembly.compile() blocked by CSP", // Firefox
    "Refused to create a WebAssembly object because 'unsafe-eval' or 'wasm-unsafe-eval' is not " +
      "an allowed source of script in the following Content Security Policy directive", // Safari
    "WebAssembly.compile(): Wasm code generation disallowed by embedder", // older Chromium
  ];
  for (const text of refusals) {
    const refusal = new WebAssembly.CompileError(text);
    const mock = t.mock.method(WebAssembly, "compile", async () => Promise.reject(refusal));
    await assert.rejects(loadVm(WASM_BYTES), (e) => {
      assert.match(e.message, /^ts2vault: .*'wasm-unsafe-eval'/);
      assert.equal(e.cause, refusal);
      return true;
    });
    mock.mock.restore();
  }

  const broken = WASM_BYTES.slice(0, 100);
  await assert.rejects(loadVm(broken), WebAssembly.CompileError);
  await withBrowser(async ({ respond }) => {
    respond.with = () => Promise.reject(new TypeError("offline"));
    await assert.rejects(loadVm("https://app.test/csp/vm.wasm"), /could not fetch .*offline/);
  });
});

test("a VaultModule replaced on its VM refuses to run the other program", async () => {
  const hp = logicOf(`
    let hp: i32; let mp: i32;
    export function tick(): void { hp = hp - 1; }
  `);
  const gold = logicOf(`
    let gold: i32;
    export function tick(): void { gold = gold + 100; }
  `);
  const vm = await loadVm(WASM_BYTES);
  const a = VaultModule.create(vm, hp.module, hp.seed, hp.globalIndex);
  a.set("hp", 50);
  assert.equal(a.tick(), "ok");

  const b = VaultModule.create(vm, gold.module, gold.seed, gold.globalIndex);
  for (const use of [
    () => a.tick(),
    () => a.get("hp"),
    () => a.set("hp", 1),
    () => a.getSlot(0),
    () => a.setSlot(0, 1),
    () => a.snapshot(),
    () => a.drawCommands(),
  ]) {
    assert.throws(use, /replaced by a later VaultModule\.create\(\).*once per module/s);
  }
  assert.equal(b.get("gold"), 0, "the refused calls did not reach b");
  assert.equal(b.tick(), "ok");
  assert.equal(b.get("gold"), 100);
});

test("the documented VaultController import works, and two controllers stay apart", async () => {
  // Through the package name, as docs/cli.md writes it.
  const pkg = await import("@ts2vault/runtime");
  assert.equal(pkg.VaultController, VaultController);
  const logic = { ...logicOf(COUNTER), wasm: WASM_BYTES };
  const a = new pkg.VaultController(await pkg.loadVm(logic.wasm), logic);
  const b = new pkg.VaultController(await pkg.loadVm(logic.wasm), logic);
  a.set("n", 5);
  assert.equal(a.tick(), "ok");
  assert.equal(b.tick(), "ok");
  assert.deepEqual([a.get("n"), b.get("n")], [6, 1]);
  // recover() replaces the controller's own module; that must keep working.
  assert.equal(a.recover({ n: 40 }), "ok");
  assert.equal(a.tick(), "ok");
  assert.equal(a.get("n"), 41);
});
