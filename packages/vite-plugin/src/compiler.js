// Resolve the ts2vault compiler. When this package is published and installed,
// "@ts2vault/compiler" resolves via node_modules (it is a declared dependency).
// In this monorepo there is no root workspace symlink, so we fall back to the
// sibling package's source on disk. Either way callers get `compile`.

let _compile;
try {
  ({ compile: _compile } = await import("@ts2vault/compiler"));
} catch {
  ({ compile: _compile } = await import("../../compiler/src/index.js"));
}

export const compile = _compile;
