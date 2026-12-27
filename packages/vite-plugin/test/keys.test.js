// The split key has two sides, the VM wasm and the plugin. These tests cover what
// happens when they are set by hand: every value is either used exactly as given
// or refused, a build whose VM cannot open its modules never succeeds, and the
// key does not end up anywhere it can be read.

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Where the real `vite` lives, so a stand-in checkout can link it like a real
// install. The plugin imports `createFilter` from vite at load time (for the
// per-file `overrides` matcher), so src/index.js needs vite resolvable.
const VITE_DIR = dirname(createRequire(import.meta.url).resolve("vite/package.json"));
import { compile } from "@ts2vault/compiler";
import { DEFAULT_KEY_B } from "@ts2vault/compiler/keys";
import ts2vault from "../src/index.js";
import { CRATE_WASM, context, crateWasm, keyedWasm, pickyWasm, start } from "../test-support/vm.js";

const KEY = 0xa1b2c3d4;
const SRC = "let n: i32;\nexport function tick(): void { n = n + 1; }\n";
const CRATE_REL = "crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm";
// Every way the key could be written down.
const SPELLINGS = [String(KEY), String(KEY | 0), KEY.toString(16), KEY.toString(16).toUpperCase()];

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-keys-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function put(file, bytes) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
  return file;
}

// Each test starts without the variables, whatever the developer's shell has set.
beforeEach(() => {
  delete process.env.TS2VAULT_KEY_B;
  delete process.env.TS2VAULT_NONCE;
});

const message = async (promise) => {
  try {
    await promise;
  } catch (e) {
    return e.message;
  }
  return assert.fail("expected an error");
};

function assertNoKey(text, where) {
  for (const s of SPELLINGS) assert.ok(!text.includes(s), `${where} must not contain the key`);
}

test("a malformed keyB or nonce stops the build instead of becoming another number", () => {
  const bad = [
    "1234abcd",
    "0x1A1B2C3D4",
    "secret-string",
    "12 34",
    "1.5",
    "-1",
    "4294967296",
    "0x",
  ];
  for (const value of bad) {
    assert.throws(() => ts2vault({ keyB: value }), /\{ keyB \} option is not a valid/, value);
    assert.throws(() => ts2vault({ nonce: value }), /\{ nonce \} option is not a valid/, value);
  }
  for (const value of [1.5, -1, 2 ** 32, NaN, Infinity, true, {}]) {
    assert.throws(() => ts2vault({ keyB: value }), /\{ keyB \} option is not a valid/);
  }
  process.env.TS2VAULT_KEY_B = "a1b2c3d4";
  assert.throws(() => ts2vault(), /TS2VAULT_KEY_B is not a valid.*looks like hex/s);
  Object.assign(process.env, { TS2VAULT_KEY_B: "", TS2VAULT_NONCE: "7up" });
  assert.throws(() => ts2vault(), /TS2VAULT_NONCE is not a valid/);
});

test("the error for a malformed key does not repeat it", () => {
  const typo = `${KEY.toString(16)}0`;
  assert.throws(
    () => ts2vault({ keyB: typo }),
    (e) => {
      assertNoKey(e.message, "the error");
      return true;
    },
  );
});

test("the published default key counts as no key, however it is given", async (t) => {
  if (!crateWasm()) return t.skip("VM not built (npm run build:vm)");
  const root = await tempDir(t);
  const build = (opts) => start(ts2vault({ wasmPath: CRATE_WASM, ...opts }), { root });

  await assert.rejects(build({}), /keyB is left at the built-in default, which is PUBLIC/);
  const refused = /keyB is set to the built-in default, which is PUBLIC/;
  await assert.rejects(build({ keyB: DEFAULT_KEY_B }), refused);
  await assert.rejects(build({ keyB: "0x9e3b7a15" }), refused);
  process.env.TS2VAULT_KEY_B = String(DEFAULT_KEY_B);
  await assert.rejects(build({}), refused);
  await build({ allowDefaultKeyB: true });
});

test("a build whose VM has another key fails, and says why without printing the key", async (t) => {
  const keyed = await keyedWasm(t, KEY);
  if (!keyed) return;
  const root = await tempDir(t);
  const other = await put(join(root, "keyed.wasm"), keyed);

  // The key was changed for the app only.
  let msg = await message(start(ts2vault({ wasmPath: CRATE_WASM, keyB: KEY }), { root }));
  assert.match(msg, /key mismatch/);
  assert.match(msg, /built with the public default key/);
  assert.match(msg, /TS2VAULT_KEY_B=\.\.\. npm run build:vm/);
  assertNoKey(msg, "the error");

  // The key was changed for the VM only.
  msg = await message(start(ts2vault({ wasmPath: other, allowDefaultKeyB: true }), { root }));
  assert.match(msg, /key mismatch or stale VM/);
  assert.match(msg, /set TS2VAULT_KEY_B here/);

  // Two different keys.
  process.env.TS2VAULT_KEY_B = "0x11111111";
  msg = await message(start(ts2vault({ wasmPath: other }), { root }));
  assert.match(msg, /the key from TS2VAULT_KEY_B/);
  assert.match(msg, /built with a different key/);
  assert.match(msg, /in a ts2vault checkout of the same version as this plugin/);
  assertNoKey(msg, "the error");

  // It is an error in dev as well, where it would be a puzzling runtime failure.
  await assert.rejects(
    start(ts2vault({ wasmPath: CRATE_WASM, keyB: KEY }), { root, command: "serve" }),
    /key mismatch/,
  );

  // And with the same key on both sides it builds, shipping exactly that file.
  const src = await put(join(root, "game.ts2"), SRC);
  const plugin = ts2vault({ wasmPath: other, keyB: KEY });
  const ctx = await start(plugin, { root });
  await plugin.load.call(ctx, `${src}?vault`);
  assert.deepEqual(Buffer.from(ctx.emitted[0].source), keyed);
});

test("with an obfuscated VM, the advice is never to replace it with a plain one", async (t) => {
  const keyed = await keyedWasm(t, KEY);
  if (!keyed) return;
  const root = await tempDir(t);
  // The obfuscated build and build:vm write to this one path.
  const vm = await put(join(root, CRATE_REL), crateWasm());

  let msg = await message(start(ts2vault({ wasm: "obfuscated", keyB: KEY }), { root }));
  assert.match(msg, /built with the public default key/);
  assert.match(msg, /the obfuscated build, see tools\/README\.md: docker run -e TS2VAULT_KEY_B/);
  assert.match(msg, /Do not use `npm run build:vm`/);
  assert.match(msg, /tests at the end of that build .* fail/s);
  assert.doesNotMatch(msg, /TS2VAULT_KEY_B=\.\.\. npm run build:vm/);
  assertNoKey(msg, "the error");

  await put(vm, keyed);
  msg = await message(
    start(ts2vault({ wasm: "obfuscated", wasmPath: vm, allowDefaultKeyB: true }), { root }),
  );
  assert.match(msg, /set TS2VAULT_KEY_B here/);
  assert.match(msg, /the obfuscated build, see tools\/README\.md/);
  assert.match(msg, /Do not use `npm run build:vm`/);
  assert.doesNotMatch(msg, /\(npm run build:vm\)/);
});

test("a file that is not a VM, or a module the VM refuses, fails the build too", async (t) => {
  const root = await tempDir(t);
  const text = await put(join(root, "not.wasm"), "hello");
  await assert.rejects(
    start(ts2vault({ wasmPath: text, allowDefaultKeyB: true }), { root }),
    /not\.wasm is not a ts2vault VM wasm/,
  );

  const picky = await put(join(root, "picky.wasm"), pickyWasm(3000));
  const plugin = ts2vault({ wasmPath: picky, allowDefaultKeyB: true });
  const ctx = await start(plugin, { root }); // the small probe is accepted
  const statements = Array.from({ length: 200 }, (_, i) => `n = n + ${i};`).join("\n");
  const big = await put(
    join(root, "big.ts2"),
    `let n: i32;\nexport function tick(): void {\n${statements}\n}\n`,
  );
  await assert.rejects(plugin.load.call(ctx, `${big}?vault`), /cannot load the module/);
  assert.equal(ctx.emitted.length, 0, "nothing is emitted for a module that cannot run");
});

// A stand-in for a checkout of this repository: the plugin's source in
// packages/vite-plugin, with an optional bundled wasm and crate build.
async function checkout(t, { bundled, crate }) {
  const repo = await tempDir(t);
  const pkg = join(repo, "packages/vite-plugin");
  await cp(fileURLToPath(new URL("../src", import.meta.url)), join(pkg, "src"), {
    recursive: true,
  });
  await writeFile(join(pkg, "package.json"), '{"type":"module"}');
  await mkdir(join(repo, "node_modules/@ts2vault"), { recursive: true });
  await symlink(
    fileURLToPath(new URL("../../compiler", import.meta.url)),
    join(repo, "node_modules/@ts2vault/compiler"),
  );
  // vite is a peer dependency of the plugin; a real install always has it, so the
  // stand-in must too (src/index.js imports createFilter from it).
  await symlink(VITE_DIR, join(repo, "node_modules/vite"));
  if (bundled) await put(join(pkg, "wasm/ts2vault_vm.wasm"), bundled);
  if (crate) await put(join(repo, CRATE_REL), crate);
  const app = join(repo, "examples/my-app");
  const game = await put(join(app, "game.ts2"), SRC);
  const { default: plugin } = await import(pathToFileURL(join(pkg, "src/index.js")));
  return {
    app,
    async shipped(opts) {
      const p = plugin(opts);
      const ctx = await start(p, { root: app });
      await p.load.call(ctx, `${game}?vault`);
      return { bytes: Buffer.from(ctx.emitted[0].source), warnings: ctx.warnings };
    },
  };
}

test("after the VM was rebuilt with a key, the rebuilt VM ships, not the stale copy", async (t) => {
  const keyed = await keyedWasm(t, KEY);
  if (!keyed) return;
  const repo = await checkout(t, { bundled: crateWasm(), crate: keyed });
  const { bytes, warnings } = await repo.shipped({ keyB: KEY });
  assert.deepEqual(bytes, keyed);
  assert.equal(warnings.length, 1, "the switch is mentioned");
  assert.match(warnings[0], /using the VM wasm at .*crates/);
  assertNoKey(warnings[0], "the notice");

  // The other way round, the bundled one is right and nothing is said.
  const plain = await repo.shipped({ allowDefaultKeyB: true });
  assert.deepEqual(plain.bytes, crateWasm());
  assert.deepEqual(plain.warnings, []);
});

test("if no VM has the key, the error lists every file that was tried", async (t) => {
  const keyed = await keyedWasm(t, KEY);
  if (!keyed) return;
  const repo = await checkout(t, { bundled: crateWasm(), crate: keyed });
  const msg = await message(repo.shipped({ keyB: 0x11111111 }));
  assert.match(msg, /packages\/vite-plugin\/wasm\/ts2vault_vm\.wasm\n\s+built with the public/);
  assert.match(msg, /crates\/.*\/ts2vault_vm\.wasm\n\s+built with a different key/);
  assertNoKey(msg, "the error");
});

test("if the VM of the package fits no key, the error names the package versions", async (t) => {
  // As in an install that combines the plugin with a compiler of another version.
  const other = await checkout(t, { bundled: pickyWasm(0) });
  for (const opts of [{ allowDefaultKeyB: true }, { keyB: KEY }]) {
    const msg = await message(other.shipped(opts));
    assert.match(msg, /key mismatch or stale VM/);
    assert.match(msg, /If you installed the packages: .*have to\s+be the same version/);
    assert.match(msg, /npm ls @ts2vault\/vite @ts2vault\/compiler @ts2vault\/runtime/);
  }
  // With the right VM and a private key, the versions are not the problem.
  if (!crateWasm()) return;
  const keys = await checkout(t, { bundled: crateWasm() });
  const msg = await message(keys.shipped({ keyB: KEY }));
  assert.match(msg, /built with the public default key/);
  assert.doesNotMatch(msg, /same version/);
});

test("an app inside the checkout finds the crate build without any path option", async (t) => {
  if (!crateWasm()) return t.skip("VM not built (npm run build:vm)");
  const repo = await checkout(t, { crate: crateWasm() });
  for (const wasm of ["plain", "obfuscated"]) {
    const { bytes } = await repo.shipped({ wasm, allowDefaultKeyB: true });
    assert.deepEqual(bytes, crateWasm(), wasm);
  }
  const none = await checkout(t, {});
  const msg = await message(none.shipped({ allowDefaultKeyB: true }));
  assert.match(msg, /VM wasm not found at/);
  assert.match(msg, /npm run build:vm/);
});

test("a module can be reproduced from its rotateSeed ledger entry, the source and the key", async (t) => {
  if (!crateWasm()) return t.skip("VM not built (npm run build:vm)");
  // hash() is folded with a seed of its own while compiling.
  const source = 'let h: i32;\nexport function tick(): void { h = hash("WIN") + 3; }\n';
  for (const shape of [{}, { flatten: false }, { fuseRate: 0.9, weaveRate: 0.4 }]) {
    const root = await tempDir(t);
    const src = await put(join(root, "game.ts2"), source);
    const plugin = ts2vault({ allowDefaultKeyB: true, rotateSeed: true, ...shape, nonce: 5 });
    const ctx = await start(plugin, { root });
    const out = await plugin.load.call(ctx, `${src}?vault`);
    await plugin.buildEnd.call(ctx);

    const text = await readFile(join(root, "ts2vault-build-manifest.json"), "utf8");
    const [entry] = JSON.parse(text).modules;
    for (const [option, value] of Object.entries(shape)) assert.equal(entry[option], value);
    const again = compile(source, { ...entry, keyB: DEFAULT_KEY_B });
    assert.equal(
      Buffer.from(again.module).toString("base64"),
      out.match(/_b64 = "([^"]+)"/)[1],
      JSON.stringify(shape),
    );
  }
});

test("the rotateSeed ledger records the seeds but not the key", async (t) => {
  const keyed = await keyedWasm(t, KEY);
  if (!keyed) return;
  const root = await tempDir(t);
  const src = await put(join(root, "game.ts2"), SRC);
  const wasmPath = await put(join(root, "keyed.wasm"), keyed);
  const plugin = ts2vault({ wasmPath, keyB: KEY, rotateSeed: true, nonce: 9 });
  const ctx = await start(plugin, { root });
  const out = await plugin.load.call(ctx, `${src}?vault`);
  await plugin.buildEnd.call(context());

  const text = await readFile(join(root, "ts2vault-build-manifest.json"), "utf8");
  assertNoKey(text, "the ledger");
  const [entry] = JSON.parse(text).modules;
  assert.equal(entry.source, src);
  assert.equal(entry.seed, Number(out.match(/seed = (\d+)/)[1]), "the seed that was used");
  assert.ok(Number.isInteger(entry.layoutSeed) && Number.isInteger(entry.flattenSeed));
  assert.equal(entry.nonce, 9);
  assert.equal(entry.defaultKeyB, false);
  assertNoKey(out, "the emitted module");
});
