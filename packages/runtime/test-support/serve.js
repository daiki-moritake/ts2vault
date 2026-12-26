// A web server for the browser tests, on a free port of its own.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";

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

/** The answer for a file in a folder. `headers` are further response headers. */
export async function fileIn(folder, path, headers) {
  const body = await readFile(join(folder, path)).catch(() => null);
  return body && { body, type: TYPES[extname(path)] ?? "application/octet-stream", headers };
}

/** Serve a folder, under a path that ends with "/". `headers` go with every file. */
export function listenOn(folder, { at = "/", headers } = {}) {
  return listen((path) =>
    path.startsWith(at) ? fileIn(folder, path.slice(at.length) || "index.html", headers) : null,
  );
}
