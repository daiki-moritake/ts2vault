// Type-check the SHIPPED plugin declaration (src/index.d.ts) against a realistic
// vite.config consumer, so a drift between src/index.js and its .d.ts is caught
// in CI. We shell out to the package-local `tsc` (devDependency) in --noEmit
// mode. The return type is asserted to be Vite's `Plugin` (resolved via the
// `vite` devDependency), so the plugin genuinely slots into a Vite config.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const TSC = require.resolve("typescript/bin/tsc");
const DTS = fileURLToPath(new URL("../src/index.d.ts", import.meta.url));
// Where `vite`'s own types live, so `import type { Plugin } from "vite"` in the
// consumer (and in our .d.ts) resolves to the real Vite declarations.
const VITE_DIR = dirname(require.resolve("vite/package.json"));

const CONSUMER = `
import ts2vault from "@ts2vault/vite";
import type { Ts2VaultOptions } from "@ts2vault/vite";
import { defineConfig, type Plugin } from "vite";

const opts: Ts2VaultOptions = {
  wasm: "plain", wasmPath: "./vm.wasm", rotateSeed: true,
  manifest: "seeds.json", flatten: false, srcMap: true, keyB: 1234, nonce: 7,
  weave: true, weaveRate: 1 / 64, fuse: true, fuseRate: 1 / 8, splitDepth: 1,
  profile: "max",
  overrides: [
    { include: "**/secret/**", profile: "max", fuseRate: 0.9 },
    { include: /\\.hot\\.ts2$/, exclude: "**/vendor/**", profile: "light" },
    { exclude: "**/debug/**", flatten: false },
  ],
};
const p: Plugin = ts2vault(opts);
const p2: Plugin = ts2vault(); // all options optional
const p3: Plugin = ts2vault({ wasm: "/abs/path/to.wasm" }); // string path mode
const p4: Plugin = ts2vault({ profile: "none" }); // build-wide profile only

export default defineConfig({ plugins: [ts2vault(), ts2vault({ wasm: "obfuscated" })] });
console.log(p.name, p2.name, p3.name, p4.name);

// --- these MUST be rejected --------------------------------------------------
// @ts-expect-error wasm mode must be a string
ts2vault({ wasm: 123 });
// @ts-expect-error rotateSeed must be a boolean
ts2vault({ rotateSeed: "yes" });
// @ts-expect-error srcMap must be a boolean
ts2vault({ srcMap: "inline" });
// @ts-expect-error unknown option is rejected
ts2vault({ bogusOption: true });
// @ts-expect-error profile must be one of the known preset names
ts2vault({ profile: "ultra" });
// @ts-expect-error an override's profile must be a known preset name
ts2vault({ overrides: [{ include: "**/x", profile: "heavy" }] });
// @ts-expect-error overrides must be an array
ts2vault({ overrides: { include: "**/x" } });
`;

function tsconfig() {
  return JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      module: "nodenext",
      moduleResolution: "nodenext",
      skipLibCheck: true,
      baseUrl: ".",
      paths: {
        "@ts2vault/vite": [DTS],
        vite: [VITE_DIR],
      },
    },
    include: ["consumer.ts"],
  });
}

test("M25: the shipped @ts2vault/vite .d.ts type-checks a vite.config consumer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-vite-types-"));
  try {
    await writeFile(join(dir, "consumer.ts"), CONSUMER);
    await writeFile(join(dir, "tsconfig.json"), tsconfig());
    execFileSync(process.execPath, [TSC, "-p", join(dir, "tsconfig.json")], {
      stdio: "pipe",
      encoding: "utf8",
    });
  } catch (e) {
    assert.fail("vite plugin .d.ts failed to type-check:\n" + (e.stdout || "") + (e.stderr || ""));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
