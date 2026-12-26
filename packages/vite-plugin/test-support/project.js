// A throwaway Vite project that sees the packages through node_modules, as an
// installed app does.

import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CRATE_WASM } from "./vm.js";

const packages = fileURLToPath(new URL("../..", import.meta.url));
// Has the packages an app brings along itself (React and its Vite plugin).
const demo = new URL("../../../examples/demo-react/package.json", import.meta.url);

/** The folder of an installed package. */
const folderOf = (name, from = import.meta.url) => {
  const { resolve } = createRequire(from);
  try {
    return dirname(resolve(`${name}/package.json`));
  } catch {
    // Its exports do not list package.json: walk up from the main file.
    const main = resolve(name);
    return main.slice(0, main.lastIndexOf(`/node_modules/${name}/`)) + `/node_modules/${name}`;
  }
};

/** The options every project needs: the crate's VM, and leave to use its public key. */
export const OPTIONS = { wasmPath: CRATE_WASM, allowDefaultKeyB: true };

/** The plugin call, as source text for a config that imports it as `ts2vault`. */
export const plugin = (options = {}) => `ts2vault(${JSON.stringify({ ...OPTIONS, ...options })})`;

/** A vite.config.js with the plugin. `extra` is source text for further fields. */
export const config = (options = {}, extra = "") => `
import ts2vault from "@ts2vault/vite";
export default {
  logLevel: "error",
  // The packages are links that lead out of the project.
  server: { host: "127.0.0.1", fs: { strict: false } },
  plugins: [${plugin(options)}],
  ${extra}
};
`;

/**
 * Write a project and return its folder. The caller removes it with
 * `remove(folder)`.
 * @param {Record<string, string>} files  path -> content
 * @param {{ vite?: string, links?: string[] }} [opts]  the Vite to use, as a folder,
 *   and further packages the project needs
 */
export async function project(files, { vite = folderOf("vite"), links = [] } = {}) {
  // The real path, because Vite reports files by it (macOS's tmpdir is a link).
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ts2vault-app-")));
  const link = async (name, folder) => {
    const at = join(dir, "node_modules", name);
    await mkdir(dirname(at), { recursive: true });
    await symlink(folder, at);
  };
  await link("vite", vite);
  await link("@ts2vault/vite", join(packages, "vite-plugin"));
  await link("@ts2vault/compiler", join(packages, "compiler"));
  await link("@ts2vault/runtime", join(packages, "runtime"));
  for (const name of links) await link(name, folderOf(name, demo));

  const all = { "package.json": '{"type":"module"}', "vite.config.js": config(), ...files };
  for (const [name, text] of Object.entries(all)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), text);
  }
  return dir;
}

export const remove = (dir) => rm(dir, { recursive: true, force: true });

/**
 * Files that a page in docs/ shows: code blocks whose first line is a comment with
 * the name. An error if one of `names` is missing.
 */
export async function filesIn(doc, names) {
  const text = await readFile(new URL(`../../../docs/${doc}`, import.meta.url), "utf8");
  const shown = new Map(
    [...text.matchAll(/^```\w+\n(\/\/ (\S+)\n[^]*?)^```$/gm)].map(([, code, name]) => [name, code]),
  );
  return Object.fromEntries(
    names.map((name) => {
      if (!shown.has(name)) throw new Error(`docs/${doc} does not show ${name}`);
      return [name, shown.get(name)];
    }),
  );
}
