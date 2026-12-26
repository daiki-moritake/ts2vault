// What the browser tests need around a project: the Vite to use and two servers.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
import { pathToFileURL } from "node:url";

// TS2VAULT_TEST_VITE=<folder of an installed vite> runs these tests on another
// version than the one in this repository. The plugin supports several majors, and
// they differ in how they bundle workers.
export const viteDir =
  process.env.TS2VAULT_TEST_VITE ??
  dirname(createRequire(import.meta.url).resolve("vite/package.json"));
export const vite = await import(pathToFileURL(join(viteDir, "dist/node/index.js")).href);

/** Listen on a free port. `answer(path)` returns { body, type }, or null for a 404. */
export async function listen(answer) {
  const server = createServer(async (req, res) => {
    const found = await answer(new URL(req.url, "http://localhost").pathname);
    res.writeHead(found ? 200 : 404, found ? { "content-type": found.type, ...found.headers } : {});
    res.end(found?.body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
}

const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
};

/** Serve a folder, under a path that ends with "/". `headers` go with every file. */
export function listenOn(folder, { at = "/", headers } = {}) {
  return listen(async (path) => {
    if (!path.startsWith(at)) return null;
    const file = path.slice(at.length) || "index.html";
    const body = await readFile(join(folder, file)).catch(() => null);
    return body && { body, type: TYPES[extname(file)] ?? "application/octet-stream", headers };
  });
}
