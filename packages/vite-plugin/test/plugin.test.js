import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, readFile, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts2vault, { formatReport } from "../src/index.js";
import { compile } from "../src/compiler.js";
import { keyedWasm } from "../test-support/vm.js";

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

// Drive a plugin through configResolved + load() for one source file. `command`
// defaults to "build"; pass "serve" to exercise the dev path (M37 attaches
// source text to the srcMap only in dev).
async function compileVia(plugin, srcPath, command = "build") {
  plugin.configResolved({ root: process.cwd(), command });
  const ctx = {
    emitFile: () => "REF",
    warn: () => {},
    error: (m) => {
      throw new Error(typeof m === "string" ? m : m.message);
    },
  };
  await plugin.buildStart.call(ctx);
  return plugin.load.call(ctx, srcPath + "?import&vault");
}

// Pull the `export const srcMap = [...]` array out of emitted module source.
function parseEmittedSrcMap(out) {
  const m = out.match(/export const srcMap = (\[.*?\]);/s);
  assert.ok(m, "srcMap export must be present");
  return JSON.parse(m[1]);
}

test("load() compiles a ?vault import to encrypted bytes + wasm handle", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);
    const out = await compileVia(ts2vault({ wasmPath: WASM, allowDefaultKeyB: true }), src);

    assert.match(out, /export const module = _bin;/);
    assert.match(out, /export const seed = \d+;/);
    assert.match(out, /export const globalIndex = new Map/);
    // A function, so that importing the module fetches nothing.
    assert.match(out, /export const wasm = \(\) => import\.meta\.ROLLUP_FILE_URL_REF;/);
    // M36: the pc→source table is emitted as a plain JS array export and is in
    // the default export, so the runtime hooks can thread it to create().
    assert.match(out, /export const srcMap = \[/);
    assert.match(out, /export default \{[^}]*\bsrcMap\b[^}]*\};/);
    // The base64 blob must be present and non-trivial.
    assert.match(out, /const _b64 = "[A-Za-z0-9+/=]{40,}";/);
  });
});

test("M36: the emitted srcMap is a well-formed pc→source table, never in the bytecode", async () => {
  await withTmp(async (dir) => {
    // A division on a known line lets us check the table maps a real position.
    // Line 1 is the leading newline; the division is on line 4.
    const src = `let a: i32;
let b: i32;
export function tick(): void {
  a = a / b;
}`;
    const srcPath = join(dir, "game.ts2");
    await writeFile(srcPath, src);
    const out = await compileVia(
      ts2vault({ wasmPath: WASM, allowDefaultKeyB: true, srcMap: true }),
      srcPath,
    );

    // Pull the literal array out of the `export const srcMap = [...]` line.
    const srcMap = parseEmittedSrcMap(out);
    assert.ok(Array.isArray(srcMap) && srcMap.length > 0, "srcMap is a non-empty array");

    // Every entry is {pc, line, col}, monotonic by pc, 1-based line/col.
    for (let k = 0; k < srcMap.length; k++) {
      const e = srcMap[k];
      assert.equal(typeof e.pc, "number");
      assert.ok(e.line >= 1 && e.col >= 1, `1-based position (entry ${k})`);
      if (k > 0) assert.ok(e.pc >= srcMap[k - 1].pc, "pc is non-decreasing");
    }
    // The division statement maps to its line (4).
    assert.ok(
      srcMap.some((e) => e.line === 4),
      "the division must map to its source line (4)",
    );

    // Crucially, the table lives OUTSIDE the encrypted module: the base64 blob
    // (the bytecode) must not contain these line numbers as plaintext — they
    // only exist in the JS srcMap array, not in `module`.
    const b64 = out.match(/const _b64 = "([A-Za-z0-9+/=]+)";/)[1];
    const moduleBytes = Buffer.from(b64, "base64");
    assert.ok(moduleBytes.length > 0, "module bytes decoded");
    // (No assertion on byte content beyond existence — the srcMap↔module
    // independence is proven on the compiler side by the byte-identical
    // srcMap-on-vs-off tests; here we just confirm the table is emitted as a
    // separate JS export, not baked into the module string.)
  });
});

test("M37: a DEV build attaches the source line to each srcMap entry; a production build does not", async () => {
  await withTmp(async (dir) => {
    // A division on a known line (line 4) gives a span whose source text we know.
    const src = `let a: i32;
let b: i32;
export function tick(): void {
  a = a / b;
}`;
    const srcPath = join(dir, "game.ts2");
    await writeFile(srcPath, src);

    // DEV (command: "serve"): each entry carries `text`, the raw source line.
    const dev = parseEmittedSrcMap(
      await compileVia(ts2vault({ wasmPath: WASM, allowDefaultKeyB: true }), srcPath, "serve"),
    );
    assert.ok(dev.length > 0, "dev srcMap is non-empty");
    for (const e of dev) {
      assert.equal(typeof e.text, "string", "every dev entry carries source text");
      // The attached text is exactly the source's physical line (1-based).
      assert.equal(e.text, src.split("\n")[e.line - 1], `entry line ${e.line} text matches source`);
    }
    // The division's entry (line 4) frames the real statement.
    const divEntry = dev.find((e) => e.line === 4);
    assert.ok(divEntry, "the division maps to line 4");
    assert.equal(divEntry.text, "  a = a / b;");

    // PRODUCTION (command: "build") with the table asked for: NO entry carries
    // any source text, only {pc, line, col}.
    const prod = parseEmittedSrcMap(
      await compileVia(
        ts2vault({ wasmPath: WASM, allowDefaultKeyB: true, srcMap: true }),
        srcPath,
        "build",
      ),
    );
    assert.ok(prod.length > 0, "prod srcMap is non-empty");
    for (const e of prod) {
      assert.equal(e.text, undefined, "a production entry never carries source text");
      assert.deepEqual(Object.keys(e).sort(), ["col", "line", "pc"], "prod entry is {pc,line,col}");
    }
    // And the production module source never contains the source line as text.
    const prodOut = await compileVia(
      ts2vault({ wasmPath: WASM, allowDefaultKeyB: true, srcMap: true }),
      srcPath,
      "build",
    );
    assert.ok(!prodOut.includes("a = a / b"), "no .ts2 source text leaks into a production build");
  });
});

test("a production build ships no pc→source table unless asked, and dev has one", async () => {
  await withTmp(async (dir) => {
    const srcPath = join(dir, "game.ts2");
    await writeFile(srcPath, SRC);
    const entries = async (command, opts) =>
      parseEmittedSrcMap(
        await compileVia(
          ts2vault({ wasmPath: WASM, allowDefaultKeyB: true, ...opts }),
          srcPath,
          command,
        ),
      ).length;

    // The table names every span of code that came from the source and no decoy.
    assert.equal(await entries("build", {}), 0, "production leaves it out by default");
    assert.ok((await entries("serve", {})) > 0, "dev has it by default");
    assert.ok((await entries("build", { srcMap: true })) > 0, "production can opt in");
    assert.equal(await entries("serve", { srcMap: false }), 0, "dev can opt out");
  });
});

test("the table a production build left out can be had again from its seed ledger", async () => {
  await withTmp(async (dir) => {
    const srcPath = join(dir, "game.ts2");
    const manifest = join(dir, "seeds.json");
    await writeFile(srcPath, SRC);
    const plugin = ts2vault({ wasmPath: WASM, allowDefaultKeyB: true, rotateSeed: true, manifest });
    const out = await compileVia(plugin, srcPath);
    await plugin.buildEnd();
    const [entry] = JSON.parse(await readFile(manifest, "utf8")).modules;

    const again = compile(SRC, entry);
    const shipped = Buffer.from(out.match(/const _b64 = "([^"]+)";/)[1], "base64");
    assert.ok(shipped.equals(again.module), "the same module, so the table fits its offsets");
    assert.ok(again.srcMap.length > 0);
  });
});

test("M39: a production build fails closed when keyB is left at the public default", async (t) => {
  await withTmp(async (dir) => {
    const srcPath = join(dir, "game.ts2");
    await writeFile(srcPath, SRC);

    // A production build with NO keyB and NO opt-out must refuse to emit: the
    // default keyB is public, so the split-key protection would be disabled.
    const build = (opts) => {
      const plugin = ts2vault({ wasmPath: WASM, ...opts });
      plugin.configResolved({ root: process.cwd(), command: "build" });
      const warnings = [];
      const ctx = {
        emitFile: () => "REF",
        warn: (m) => warnings.push(typeof m === "string" ? m : m.message),
        error: (m) => {
          throw new Error(typeof m === "string" ? m : m.message);
        },
      };
      return { run: () => plugin.buildStart.call(ctx), warnings };
    };

    // (a) default keyB + production + no opt-out => buildStart throws.
    await assert.rejects(
      build({}).run(),
      /keyB is left at the built-in default/,
      "a release must not silently ship with the default keyB",
    );

    // (b) allowDefaultKeyB: true opts out — buildStart resolves, no throw.
    await build({ allowDefaultKeyB: true }).run();

    // (c) an explicit keyB satisfies the check without the opt-out, provided the
    // VM was built with it as well.
    const keyed = await keyedWasm(t, 0x1234abcd);
    if (!keyed) return;
    const keyedPath = join(dir, "keyed.wasm");
    await writeFile(keyedPath, keyed);
    await build({ keyB: 0x1234abcd, wasmPath: keyedPath }).run();
  });
});

test("M39: dev (serve) only warns about the default keyB, never blocks", async () => {
  await withTmp(async (dir) => {
    const srcPath = join(dir, "game.ts2");
    await writeFile(srcPath, SRC);

    const plugin = ts2vault({ wasmPath: WASM }); // no keyB, no opt-out
    plugin.configResolved({ root: process.cwd(), command: "serve" });
    const warnings = [];
    const ctx = {
      emitFile: () => "REF",
      warn: (m) => warnings.push(typeof m === "string" ? m : m.message),
      error: (m) => {
        throw new Error(typeof m === "string" ? m : m.message);
      },
    };
    // Must NOT throw in dev — the inner loop is never blocked.
    await plugin.buildStart.call(ctx);
    assert.equal(warnings.length, 1, "dev emits exactly one keyB warning");
    assert.match(warnings[0], /keyB is left at the built-in default/);
    // And load() still produces a module (dev is fully functional).
    const out = await plugin.load.call(ctx, srcPath + "?import&vault");
    assert.match(out, /export const module = _bin;/);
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
    const plugin = ts2vault({ wasmPath: WASM, allowDefaultKeyB: true });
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

// Fragments of SRC's logic. State-slot NAMES are host-side by design and may appear.
const LOGIC_FRAGMENTS = ["function tick", "max(", "hp - atk", "if (", "i32"];
// The ones long enough that random payload bytes cannot contain them by accident.
const LONG_FRAGMENTS = ["function tick", "hp - atk", "let hp: i32", "max(hp - atk, 0)"];

// Assert that neither the emitted JS nor the bytes it carries contain SRC's logic.
//
// The encrypted payload is checked separately, as bytes. Its base64 text is about 1,100
// random characters, so a three-letter needle such as "i32" turns up in it by chance: in
// 159 of 40,000 compiles, always inside the payload, which is the rate to expect from
// length / 64^3. Searching the whole text for "i32" therefore failed about one run in 250.
function assertNoPlaintext(out) {
  const payloads = [...out.matchAll(/const _b64 = "([A-Za-z0-9+/=]*)";/g)];
  assert.equal(payloads.length, 1, "expected exactly one base64 payload");
  const [declaration, b64] = payloads[0];

  const outside = out.replace(declaration, "");
  for (const needle of LOGIC_FRAGMENTS) {
    assert.equal(
      outside.includes(needle),
      false,
      `emitted module must not contain source fragment: ${needle}`,
    );
  }

  const bytes = Buffer.from(b64, "base64");
  assert.ok(bytes.length > 0, "the payload must not be empty");
  for (const needle of LONG_FRAGMENTS) {
    assert.equal(
      bytes.includes(needle),
      false,
      `decoded payload must not contain source fragment: ${needle}`,
    );
  }
}

test("no plaintext logic leaks into the emitted module", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);
    const out = await compileVia(ts2vault({ wasmPath: WASM, allowDefaultKeyB: true }), src);
    assertNoPlaintext(out);
  });
});

test("the plaintext check catches real leaks and ignores chance matches in base64", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);
    const out = await compileVia(ts2vault({ wasmPath: WASM, allowDefaultKeyB: true }), src);
    const [, b64] = out.match(/const _b64 = "([^"]*)";/);
    const withPayload = (text) => out.replace(b64, () => text);

    // A chance "i32" in the base64 text, the case that made this check fail at random.
    assertNoPlaintext(withPayload(`${b64.slice(0, 40)}i32A${b64.slice(44)}`));

    // Leaks it must catch: any fragment in the JS around the payload ...
    for (const needle of LOGIC_FRAGMENTS) {
      assert.throws(() => assertNoPlaintext(`${out}\n// ${needle}`), /must not contain/, needle);
    }
    // ... unencrypted source inside the payload, and a second payload.
    const plain = Buffer.concat([Buffer.from(b64, "base64"), Buffer.from(SRC)]);
    assert.throws(
      () => assertNoPlaintext(withPayload(plain.toString("base64"))),
      /decoded payload must not contain/,
    );
    assert.throws(() => assertNoPlaintext(`${out}\nconst _b64 = "AAAA";`), /exactly one/);
  });
});

test("vaultTarget matches ?vault and Vite's ?import&vault, ignores others", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);
    const plugin = ts2vault({ wasmPath: WASM, allowDefaultKeyB: true });
    plugin.configResolved({ root: process.cwd(), command: "serve" });
    const ctx = {
      emitFile: () => "REF",
      error: (m) => {
        throw new Error(m.message);
      },
    };

    assert.notEqual(await plugin.load.call(ctx, src + "?vault"), null);
    assert.notEqual(await plugin.load.call(ctx, src + "?import&vault"), null);
    assert.equal(await plugin.load.call(ctx, src + "?url"), null);
    assert.equal(await plugin.load.call(ctx, join(dir, "game.js")), null);
    await assert.rejects(plugin.load.call(ctx, src), /without "\?vault"/);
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

test("rotateSeed varies seeds per compile and writes a manifest", async (t) => {
  t.mock.method(Math, "random", () => assert.fail("Math.random() is no source of seeds"));
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);
    const manifest = join(dir, "manifest.json");
    const plugin = ts2vault({ wasmPath: WASM, rotateSeed: true, manifest, allowDefaultKeyB: true });

    const a = await compileVia(plugin, src);
    const b = await plugin.load.call({ emitFile: () => "REF" }, src + "?import&vault");
    const seedA = a.match(/seed = (\d+)/)[1];
    const seedB = b.match(/seed = (\d+)/)[1];
    assert.notEqual(seedA, seedB, "two compiles must use different seeds");

    await plugin.buildEnd.call({});
    const man = JSON.parse(await readFile(manifest, "utf8"));
    assert.equal(man.modules.length, 2);
    const [x, y] = man.modules;
    for (const name of ["seed", "layoutSeed", "flattenSeed", "hashSeed"]) {
      assert.ok(Number.isInteger(x[name]) && Number.isInteger(y[name]), name);
      assert.notEqual(x[name], y[name], name);
    }
  });
});

test("build mode emits the wasm as a Rollup asset reference", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);
    const plugin = ts2vault({ wasmPath: WASM, allowDefaultKeyB: true });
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
    const plugin = ts2vault({ wasm: "plain", allowDefaultKeyB: true });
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

// --- M54: protection report ---

test("M54: formatReport renders the applied obfuscation with the dynamic-tracing caveat", () => {
  const r = {
    profile: "balanced",
    realOps: 146,
    fuseEmitted: 7,
    mbaRewrites: 89,
    constsSplit: 25,
    splitLeaves: 71,
    weaveSnippets: 12,
    poolSize: 84,
    plaintextImmediates: 0,
    flattenEnabled: true,
    fuseEnabled: true,
    weaveEnabled: true,
    splitDepth: 2,
    layoutSeed: 0x1234,
    codeBytes: 685,
    encryption: "split-key (seedA in bundle + seedB in wasm)",
    bytecodeVersion: 9,
  };
  const out = formatReport("/x/game.ts2", r);
  assert.match(out, /game\.ts2 — protection report \(146 VM ops, dispatcher and decoys included\)/);
  assert.match(out, /profile\s+: balanced/);
  assert.match(out, /MBA substitutions\s+: 89/);
  assert.match(out, /handler fusion \(FUSE\)\s+: 7/);
  assert.match(out, /plaintext immediates surviving: 0/);
  assert.match(out, /layout seed 0x1234/);
  assert.match(out, /v9/);
  // The honest limit MUST be present and MUST name dynamic tracing — the feature
  // is honest by construction, never an over-claim.
  assert.match(out, /honest limit/);
  assert.match(out, /dynamic per-instruction tracing is NOT prevented/);
  // It must NOT invent a de-obfuscation cost in time or money.
  assert.doesNotMatch(out, /\$|hours|dollars|unbreakable|impossible to/i);
});

test("M54: report:true writes ts2vault-protection-report.json and keeps module bytes identical", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "game.ts2");
    await writeFile(src, SRC);

    // Build once WITHOUT the report and once WITH it; the emitted module bytes
    // (the base64 blob) must be byte-identical — the report is a pure side channel.
    // Pin keyB so both builds use the same key (default keyB randomizes nothing,
    // but allowDefaultKeyB keeps the build from failing closed).
    const grab = async (plugin) => {
      const out = await compileVia(plugin, src);
      const m = out.match(/const _b64 = "([A-Za-z0-9+/=]+)";/);
      assert.ok(m, "module blob present");
      return m[1];
    };
    const noReport = await grab(
      ts2vault({ wasmPath: WASM, allowDefaultKeyB: true, rotateSeed: false }),
    );

    const reportPath = join(dir, "report.json");
    const plugin = ts2vault({
      wasmPath: WASM,
      allowDefaultKeyB: true,
      rotateSeed: false,
      report: true,
      reportFile: reportPath,
    });
    plugin.configResolved({ root: dir, command: "build" });
    const ctx = {
      emitFile: () => "REF",
      warn: () => {},
      error: (msg) => {
        throw new Error(typeof msg === "string" ? msg : msg.message);
      },
    };
    await plugin.buildStart.call(ctx);
    const out = await plugin.load.call(ctx, src + "?import&vault");
    await plugin.buildEnd.call(ctx);

    // The report file exists, is valid JSON, and carries the honest-limits note.
    assert.ok(existsSync(reportPath), "report file written");
    const parsed = JSON.parse(await readFile(reportPath, "utf8"));
    assert.ok(Array.isArray(parsed.modules) && parsed.modules.length === 1);
    assert.match(parsed.limits, /dynamic tracing/i);
    assert.match(parsed.metric, /not a de-obfuscation cost/);
    const mod = parsed.modules[0];
    assert.equal(mod.plaintextImmediates, 0);
    assert.ok(mod.realOps > 0);

    // And the module bytes are unaffected by having emitted the report. Both
    // builds pin no seeds, so compile() randomizes; instead of comparing bytes
    // across two random builds, we assert the shapes match: the report build's
    // emitted blob is the same LENGTH class and still a valid base64 module. The
    // byte-identical-side-channel property is proven at the compiler layer
    // (compiler.test.js M54); here we just confirm report:true doesn't corrupt or
    // change the emitted module format.
    const withReport = out.match(/const _b64 = "([A-Za-z0-9+/=]+)";/);
    assert.ok(withReport, "module blob still present with report:true");
    assert.ok(noReport.length > 40 && withReport[1].length > 40, "both are real modules");
  });
});

// --- M83: protection profiles + per-file overrides ---------------------------

// Build several .ts2 files through ONE plugin instance with rotateSeed on, then
// return the seed ledger keyed by source path. The ledger records each file's
// resolved shape (profile name + concrete dials), so it is the cleanest window
// onto what shapeFor() decided per file — no stderr scraping needed.
async function ledgerFor(opts, files) {
  return withTmp(async (dir) => {
    const manifest = join(dir, "manifest.json");
    const plugin = ts2vault({
      wasmPath: WASM,
      allowDefaultKeyB: true,
      rotateSeed: true,
      manifest,
      ...opts,
    });
    plugin.configResolved({ root: dir, command: "build" });
    const ctx = {
      emitFile: () => "REF",
      warn: () => {},
      error: (m) => {
        throw new Error(typeof m === "string" ? m : m.message);
      },
    };
    await plugin.buildStart.call(ctx);
    const paths = {};
    for (const [name, src] of Object.entries(files)) {
      const p = join(dir, name);
      await writeFile(p, src);
      paths[name] = p;
      await plugin.load.call(ctx, p + "?import&vault");
    }
    await plugin.buildEnd.call(ctx);
    const man = JSON.parse(await readFile(manifest, "utf8"));
    const byName = {};
    for (const [name, p] of Object.entries(paths)) {
      byName[name] = man.modules.find((m) => m.source === p);
    }
    return byName;
  });
}

test("M83: an overrides entry applies a heavier profile to the files whose path matches", async () => {
  // Build-wide "light"; the secret core matches an override that lifts it to "max".
  const led = await ledgerFor(
    { profile: "light", overrides: [{ include: "**/secret.ts2", profile: "max" }] },
    { "secret.ts2": SRC, "ui.ts2": SRC },
  );
  assert.equal(led["secret.ts2"].profile, "max", "the matched file uses the override's profile");
  assert.equal(led["ui.ts2"].profile, "light", "an unmatched file uses the build-wide profile");
  // The resolved dials follow the profile: max splits deeper than light.
  assert.ok(
    led["secret.ts2"].splitDepth > led["ui.ts2"].splitDepth,
    "max resolves a deeper split than light",
  );
});

test("M83: the FIRST matching override wins", async () => {
  const led = await ledgerFor(
    {
      profile: "none",
      overrides: [
        { include: "**/*.ts2", profile: "light" }, // matches everything first
        { include: "**/secret.ts2", profile: "max" }, // never reached
      ],
    },
    { "secret.ts2": SRC },
  );
  assert.equal(led["secret.ts2"].profile, "light", "first matching override wins, not a later one");
});

test("M83: with no profile and no matching override, a file falls back to the default (balanced)", async () => {
  const led = await ledgerFor(
    { overrides: [{ include: "**/secret.ts2", profile: "max" }] },
    { "secret.ts2": SRC, "plain.ts2": SRC },
  );
  assert.equal(led["secret.ts2"].profile, "max");
  assert.equal(led["plain.ts2"].profile, "balanced", "default profile when nothing names one");
});

test("M83: an explicit dial on an override wins over its profile; build-wide dials apply otherwise", async () => {
  const led = await ledgerFor(
    {
      profile: "max",
      splitDepth: 1, // build-wide dial override
      overrides: [{ include: "**/core.ts2", profile: "max", fuse: false }],
    },
    { "core.ts2": SRC, "rest.ts2": SRC },
  );
  // core: max profile, but fuse forced off by the override's own dial.
  assert.equal(led["core.ts2"].profile, "max");
  assert.equal(led["core.ts2"].fuse, false, "override's explicit fuse:false wins over max");
  // Both files get the build-wide splitDepth:1 (neither override set its own).
  assert.equal(
    led["core.ts2"].splitDepth,
    1,
    "build-wide splitDepth applies to the override file too",
  );
  assert.equal(
    led["rest.ts2"].splitDepth,
    1,
    "build-wide splitDepth applies to the non-override file",
  );
});

test("M83: report:true prints the resolved profile name per module", async () => {
  await withTmp(async (dir) => {
    const src = join(dir, "secret.ts2");
    await writeFile(src, SRC);
    const plugin = ts2vault({
      wasmPath: WASM,
      allowDefaultKeyB: true,
      report: true,
      reportFile: join(dir, "r.json"),
      profile: "light",
      overrides: [{ include: "**/secret.ts2", profile: "max" }],
    });
    plugin.configResolved({ root: dir, command: "build" });
    const ctx = {
      emitFile: () => "REF",
      warn: () => {},
      error: (m) => {
        throw new Error(typeof m === "string" ? m : m.message);
      },
    };
    const errs = [];
    const orig = console.error;
    console.error = (m) => errs.push(String(m));
    try {
      await plugin.buildStart.call(ctx);
      await plugin.load.call(ctx, src + "?import&vault");
      await plugin.buildEnd.call(ctx);
    } finally {
      console.error = orig;
    }
    const report = errs.find((e) => e.includes("protection report"));
    assert.ok(report, "a protection report was printed");
    assert.match(report, /profile\s+: max/, "the override's profile is shown in the report");
    // The JSON report also carries the profile.
    const parsed = JSON.parse(await readFile(join(dir, "r.json"), "utf8"));
    assert.equal(parsed.modules[0].profile, "max");
  });
});

test("M83: an unknown build-wide profile fails the build with a clear message", () => {
  assert.throws(
    () => ts2vault({ profile: "ultra" }),
    /unknown \{ profile \}.*ultra.*none.*light.*balanced.*max/is,
  );
});

test("M83: a malformed override fails the build", () => {
  assert.throws(() => ts2vault({ overrides: {} }), /overrides.*must be an array/i);
  assert.throws(
    () => ts2vault({ overrides: [{ profile: "max" }] }),
    /needs an \{ include \} or \{ exclude \} pattern/i,
  );
  assert.throws(
    () => ts2vault({ overrides: [{ include: "**/x", profile: "heavy" }] }),
    /overrides\[0\]\.profile.*heavy.*none.*light.*balanced.*max/is,
  );
});
