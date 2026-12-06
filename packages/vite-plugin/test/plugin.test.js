import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts2vault from "../src/index.js";

// A tiny but representative logic module (has state, a branch, arithmetic).
const SRC = `
  let hp: i32;
  let atk: i32;
  export function tick(): void {
    if (atk > 0) { hp = max(hp - atk, 0); }
  }
`;

// The crate build output the plugin ships by default. These tests need a real
// wasm file to exist; point every plugin at the committed crate build path.
const WASM =
  new URL(
    "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
    import.meta.url
  ).pathname;

async function withTmp(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-plugin-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Drive a plugin through configResolved(build) + load() for one source file.
async function compileVia(plugin, srcPath) {
  plugin.configResolved({ root: process.cwd(), command: "build" });
  const ctx = { emitFile: () => "REF", error: (m) => { throw new Error(m); } };
  await plugin.buildStart.call(ctx);
  return plugin.load.call(ctx, srcPath + "?import&vault");
}

test("load() compiles a ?vault import to encrypted bytes + wasm handle", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);
    const out = await compileVia(ts2vault({ wasmPath: WASM }), src);

    assert.match(out, /export const module = _bin;/);
    assert.match(out, /export const seed = \d+;/);
    assert.match(out, /export const globalIndex = new Map/);
    assert.match(out, /export const wasm = fetch\(/);
    // The base64 blob must be present and non-trivial.
    assert.match(out, /const _b64 = "[A-Za-z0-9+/=]{40,}";/);
  });
});

test("no plaintext logic leaks into the emitted module", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);
    const out = await compileVia(ts2vault({ wasmPath: WASM }), src);

    // The source's structure/keywords must be gone (only state-slot NAMES,
    // which are host-side by design, may appear).
    for (const needle of ["function tick", "max(", "hp - atk", "if (", "i32"]) {
      assert.equal(
        out.includes(needle),
        false,
        `emitted module must not contain source fragment: ${needle}`
      );
    }
  });
});

test("vaultTarget matches ?vault and Vite's ?import&vault, ignores others", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);
    const plugin = ts2vault({ wasmPath: WASM });
    plugin.configResolved({ root: process.cwd(), command: "serve" });
    const ctx = { emitFile: () => "REF", error: (m) => { throw new Error(m); } };

    assert.notEqual(await plugin.load.call(ctx, src + "?vault"), null);
    assert.notEqual(await plugin.load.call(ctx, src + "?import&vault"), null);
    assert.equal(await plugin.load.call(ctx, src + "?url"), null);
    assert.equal(await plugin.load.call(ctx, src), null);
  });
});

test("buildStart errors clearly when the VM wasm is missing", async () => {
  const plugin = ts2vault({ wasmPath: "/no/such/ts2vault_vm.wasm" });
  plugin.configResolved({ root: process.cwd(), command: "build" });
  let msg = null;
  const ctx = { error: (m) => { msg = m; throw new Error("stop"); } };
  await assert.rejects(() => plugin.buildStart.call(ctx));
  assert.match(msg, /VM wasm not found/);
  assert.match(msg, /no\/such\/ts2vault_vm\.wasm/);
});

test("rotateSeed varies seeds per compile and writes a manifest", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);
    const manifest = join(dir, "manifest.json");
    const plugin = ts2vault({ wasmPath: WASM, rotateSeed: true, manifest });

    const a = await compileVia(plugin, src);
    const b = await plugin.load.call(
      { emitFile: () => "REF" },
      src + "?import&vault"
    );
    const seedA = a.match(/seed = (\d+)/)[1];
    const seedB = b.match(/seed = (\d+)/)[1];
    assert.notEqual(seedA, seedB, "two compiles must use different seeds");

    await plugin.buildEnd.call({});
    const man = JSON.parse(await readFile(manifest, "utf8"));
    assert.equal(man.modules.length, 2);
    for (const m of man.modules) {
      assert.ok(Number.isInteger(m.seed));
      assert.ok(Number.isInteger(m.layoutSeed));
      assert.ok(Number.isInteger(m.flattenSeed));
    }
  });
});

test("build mode emits the wasm as a Rollup asset reference", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);
    const plugin = ts2vault({ wasmPath: WASM });
    plugin.configResolved({ root: process.cwd(), command: "build" });

    let emitted = null;
    const ctx = {
      emitFile: (opts) => {
        emitted = opts;
        return "ABC";
      },
      error: (m) => { throw new Error(m); },
    };
    await plugin.buildStart.call(ctx);
    const out = await plugin.load.call(ctx, src + "?import&vault");

    assert.equal(emitted.type, "asset");
    assert.match(emitted.name, /\.wasm$/);
    assert.ok(emitted.source?.length > 0, "wasm bytes emitted");
    assert.match(out, /import\.meta\.ROLLUP_FILE_URL_ABC/);
  });
});
