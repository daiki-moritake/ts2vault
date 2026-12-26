// The Vite that the tests of whole projects use.

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// TS2VAULT_TEST_VITE=<folder of an installed vite> runs these tests on another
// version than the one in this repository. The plugin supports several majors, and
// they differ in how they bundle workers.
export const viteDir =
  process.env.TS2VAULT_TEST_VITE ??
  dirname(createRequire(import.meta.url).resolve("vite/package.json"));
export const vite = await import(pathToFileURL(join(viteDir, "dist/node/index.js")).href);
