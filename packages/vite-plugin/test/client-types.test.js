// `import logic from "./game.ts2?vault"` has to type-check in an app, in the two
// ways an app can pull in ambient types, and what it gives must fit the runtime.
// Also covers the types a vite.config.ts sees in a CommonJS project. Everything is
// resolved through node_modules and the exports maps, as in an installed app.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const run = promisify(execFile);
const packages = fileURLToPath(new URL("../..", import.meta.url));

const APP = `
import logic, { wasm, globalIndex, srcMap } from "./game.ts2?vault";
import { loadVm, VaultModule, type VaultLogic } from "@ts2vault/runtime";

export const forHooks: VaultLogic = logic;
export async function play(): Promise<number | undefined> {
  const m = VaultModule.create(
    await loadVm(wasm), logic.module, logic.seed, globalIndex, logic.nonce, srcMap,
  );
  m.tick();
  return m.get("score");
}
// @ts-expect-error the plugin emits no such export
import { keyB } from "./game.ts2?vault";
// @ts-expect-error without ?vault it is not a module this package describes
import source from "./game.ts2";
export { keyB, source };
`;

// Vite's own declarations are ESM only, hence no defineConfig() here.
const CONFIG = `
import ts2vault from "@ts2vault/vite";
import type { Ts2VaultOptions } from "@ts2vault/vite";
import type { UserConfig } from "vite" with { "resolution-mode": "import" };
const opts: Ts2VaultOptions = { keyB: "0x12345678", nonce: 7 };
export const config: UserConfig = { plugins: [ts2vault(opts)] };
// @ts-expect-error a plugin (or a promise of one) is not a string
export const wrong: string = ts2vault(opts);
// @ts-expect-error unknown option is rejected
ts2vault({ bogusOption: true });
`;

async function typecheck(t, files, compilerOptions) {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-client-types-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "node_modules/@ts2vault"), { recursive: true });
  await symlink(join(packages, "vite-plugin"), join(dir, "node_modules/@ts2vault/vite"));
  await symlink(join(packages, "runtime"), join(dir, "node_modules/@ts2vault/runtime"));
  await symlink(dirname(require.resolve("vite/package.json")), join(dir, "node_modules/vite"));
  const all = {
    "game.ts2": "let score: i32;\nexport function tick(): void { score = score + 1; }\n",
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: "es2022",
        lib: ["es2022", "dom"],
        types: [],
        ...compilerOptions,
      },
      include: ["*.ts"],
    }),
    ...files,
  };
  for (const [name, text] of Object.entries(all)) await writeFile(join(dir, name), text);
  try {
    await run(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", dir]);
    return "";
  } catch (e) {
    return e.stdout + e.stderr;
  }
}

const BUNDLER = { module: "esnext", moduleResolution: "bundler" };
const NODE10 = { module: "esnext", moduleResolution: "node10" };

test("an app gets types for ?vault imports from a reference comment", async (t) => {
  const env = '/// <reference types="@ts2vault/vite/client" />\n';
  assert.equal(await typecheck(t, { "app.ts": APP, "env.d.ts": env }, BUNDLER), "");
});

test("an app gets types for ?vault imports from compilerOptions.types", async (t) => {
  const types = ["@ts2vault/vite/client"];
  assert.equal(await typecheck(t, { "app.ts": APP }, { ...BUNDLER, types }), "");
  assert.equal(await typecheck(t, { "app.ts": APP }, { ...NODE10, types }), "");
});

test("a vite.config.ts type-checks in ESM and in CommonJS projects", async (t) => {
  // skipLibCheck for Vite's declarations, which need Node's types.
  const options = { module: "nodenext", moduleResolution: "nodenext", skipLibCheck: true };
  for (const type of ["module", "commonjs"]) {
    const files = { "vite.config.ts": CONFIG, "package.json": JSON.stringify({ type }) };
    assert.equal(await typecheck(t, files, options), "", type);
  }
});
