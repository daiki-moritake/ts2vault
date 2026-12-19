import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, readFile, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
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
const WASM = new URL(
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
  import.meta.url,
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
  const ctx = {
    emitFile: () => "REF",
    error: (m) => {
      throw new Error(m);
    },
  };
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

test("M35: a .ts2 compile error surfaces as a structured Vite error (id/loc/frame)", async () => {
  // DX: when the logic has a compile error, load() must raise it in Vite/Rollup's
  // structured shape so the dev overlay and terminal show file:line:column plus a
  // code frame, not a bare message. We drive load() with a Vite-like `this.error`
  // that attaches the error object's fields and throws (as Rollup's does).
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    // `atk` is never declared -> "unknown variable 'atk'" at a known line/col.
    await writeFile(
      src,
      `
      let hp: i32;
      export function tick(): void {
        hp = max(hp - atk, 0);
      }
    `,
    );
    const plugin = ts2vault({ wasmPath: WASM });
    plugin.configResolved({ root: process.cwd(), command: "serve" });
    const ctx = {
      emitFile: () => "REF",
      // Mimic Rollup's this.error(obj): attach fields, throw.
      error: (e) => {
        const err = typeof e === "string" ? new Error(e) : Object.assign(new Error(e.message), e);
        throw err;
      },
    };
    let thrown;
    try {
      await plugin.load.call(ctx, src + "?import&vault");
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown, "load() must throw on a compile error");
    assert.match(thrown.message, /ts2vault/);
    assert.match(thrown.message, /unknown variable 'atk'/);
    assert.equal(thrown.id, src, "error id must point at the .ts2 file");
    assert.ok(thrown.loc, "error must carry a loc");
    assert.equal(thrown.loc.file, src);
    assert.equal(thrown.loc.line, 4, "line of the `hp = max(hp - atk, 0)` statement");
    assert.ok(thrown.loc.column > 0, "a 1-based column");
    assert.ok(
      thrown.frame && thrown.frame.includes("atk"),
      "frame must show the offending source line",
    );
    assert.ok(thrown.frame.includes("^"), "frame must include the caret");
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
        `emitted module must not contain source fragment: ${needle}`,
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
    const ctx = {
      emitFile: () => "REF",
      error: (m) => {
        throw new Error(m);
      },
    };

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
  const ctx = {
    error: (m) => {
      msg = m;
      throw new Error("stop");
    },
  };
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
    const b = await plugin.load.call({ emitFile: () => "REF" }, src + "?import&vault");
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
      error: (m) => {
        throw new Error(m);
      },
    };
    await plugin.buildStart.call(ctx);
    const out = await plugin.load.call(ctx, src + "?import&vault");

    assert.equal(emitted.type, "asset");
    assert.match(emitted.name, /\.wasm$/);
    assert.ok(emitted.source?.length > 0, "wasm bytes emitted");
    assert.match(out, /import\.meta\.ROLLUP_FILE_URL_ABC/);
  });
});

// --- M24: the default `wasm: "plain"` ships with the package -----------------

import { execFileSync } from "node:child_process";

const BUNDLED_WASM = new URL("../wasm/ts2vault_vm.wasm", import.meta.url).pathname;

test("M24: wasm:'plain' resolves the package-bundled wasm, independent of the app's cwd", async (t) => {
  // The bundled copy is produced by `pretest` (copy:wasm). If the crate wasn't
  // built, it won't exist — skip rather than fail an unrelated checkout.
  if (!existsSync(BUNDLED_WASM)) {
    t.skip("bundled wasm absent (build the VM / run copy:wasm)");
    return;
  }
  await withTmp(async (dir) => {
    // `root` is a throwaway dir with NO crate inside it, and we pass no wasmPath.
    // If buildStart succeeds, the plugin must have found its OWN bundled wasm
    // (resolve(root, DEFAULT_WASM_REL) would be <tmp>/crates/... which is absent).
    const plugin = ts2vault({ wasm: "plain" });
    plugin.configResolved({ root: dir, command: "build" });
    const ctx = {
      emitFile: () => "REF",
      error: (m) => {
        throw new Error(m);
      },
    };
    await plugin.buildStart.call(ctx); // must not throw
  });
});

test("M24: the published package includes the VM wasm (npm pack contents)", async (t) => {
  if (!existsSync(BUNDLED_WASM)) {
    t.skip("bundled wasm absent (build the VM / run copy:wasm)");
    return;
  }
  const pkgDir = new URL("..", import.meta.url).pathname;
  // `npm pack --dry-run --json` lists exactly what would be published, without
  // writing a tarball. --ignore-scripts keeps stdout pure JSON (the prepack
  // copy already ran in pretest) and keeps the test fast.
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: pkgDir,
    encoding: "utf8",
  });
  const files = JSON.parse(out)[0].files.map((f) => f.path.replace(/\\/g, "/"));
  assert.ok(
    files.includes("wasm/ts2vault_vm.wasm"),
    `tarball must ship the wasm; files: ${files.join(", ")}`,
  );
  assert.ok(
    files.some((f) => f === "src/index.js"),
    "tarball ships the plugin source",
  );
});
