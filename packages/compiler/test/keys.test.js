// How a split key given by hand is read. The CLI, the Vite plugin and the VM's
// build script all take TS2VAULT_KEY_B; if one of them turned a typo into some
// other number, the module and the VM would silently have different keys.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "../src/index.js";
import { DEFAULT_KEY_B, parseU32 } from "../src/keys.js";

const BIN = fileURLToPath(new URL("../bin/ts2vault.js", import.meta.url));

test("parseU32 reads decimal and 0x-hex text, as the VM's build script does", () => {
  for (const [value, expected] of [
    ["0", 0],
    ["4294967295", 0xffffffff],
    ["0xffffffff", 0xffffffff],
    ["0XaB", 0xab],
    ["0x000000001", 1],
    ["007", 7],
    [" 42\n", 42],
    [42, 42],
    [0xffffffff, 0xffffffff],
    [undefined, undefined],
    [null, undefined],
    ["", undefined],
    ["  ", undefined],
  ]) {
    assert.equal(parseU32(value, "key"), expected, JSON.stringify(value));
  }
});

test("parseU32 refuses everything else and does not repeat the value", () => {
  const bad = [
    ["12345678x", /key is not a valid unsigned 32-bit value/],
    ["1a2b3c4d", /looks like hex without the 0x/],
    ["0x1A1B2C3D4", /does not fit in 32 bits/],
    ["4294967296", /does not fit in 32 bits/],
    ["-77", /not a valid/],
    ["77.5", /not a valid/],
    ["77e5", /not a valid/],
    ["0b1010101", /not a valid/],
    ["77 88", /not a valid/],
    ["0x", /not a valid/],
    ["Infinity", /not a valid/],
    [-77, /not a valid/],
    [77.5, /not a valid/],
    [NaN, /not a valid/],
    [true, /not a valid/],
    [[77], /not a valid/],
    [77n, /not a valid/],
  ];
  for (const [value, expected] of bad) {
    assert.throws(
      () => parseU32(value, "key"),
      (e) => {
        assert.match(e.message, expected);
        if (typeof value === "string" && value.length > 2) {
          assert.ok(!e.message.includes(value), `${value}: the message repeats it`);
        }
        return true;
      },
    );
  }
});

test("the default key is the one compile() uses", () => {
  const c = compile("let a: i32;\nexport function tick(): void { a = 1; }", {});
  assert.equal(c.keyB, DEFAULT_KEY_B);
});

test("the CLI stops on a malformed key, before writing anything, without printing it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-cli-keys-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "a.ts2"), "let a: i32;\nexport function tick(): void { a = 1; }\n");

  const run = (args, env = {}) =>
    spawnSync(process.execPath, [BIN, "compile", "a.ts2", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, TS2VAULT_KEY_B: "", ...env },
    });

  for (const key of ["0x1A1B2C3D4", "-5551234", "5551234.5", "secret-string"]) {
    for (const [name, r] of [
      ["--key-b", run(["--key-b", key])],
      ["TS2VAULT_KEY_B", run([], { TS2VAULT_KEY_B: key })],
    ]) {
      assert.equal(r.status, 1, `${name}=${key}`);
      assert.match(r.stderr, new RegExp(`${name} is not a valid unsigned 32-bit value`));
      assert.ok(!r.stderr.includes(key), "the value is not printed");
    }
  }
  assert.deepEqual(await readdir(dir), ["a.ts2"], "nothing was written");

  const ok = run(["--key-b", "0xA1B2C3D4", "--require-key-b"]);
  assert.equal(ok.status, 0, ok.stderr);
});
