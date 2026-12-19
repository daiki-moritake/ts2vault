// Copy the crate's freshly-built plain VM wasm into this package's `wasm/`
// directory so it SHIPS with @ts2vault/vite. An installed consumer then gets a
// working VM out of the box — the plugin resolves this bundled copy relative to
// its own file (cwd-independent), with the crate path only as a monorepo-dev
// fallback. Run from `pretest` and `prepack`.
//
// The copy is a build artifact (gitignored). If the crate wasm hasn't been
// built yet this is a no-op with a clear note rather than a hard failure, so a
// fresh checkout can still run unrelated tests; the pack-content test asserts
// the file is present (CI builds the wasm first).

import { copyFile, mkdir, access } from "node:fs/promises";
import { constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(
  here,
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
);
const destDir = resolve(here, "../wasm");
const dest = resolve(destDir, "ts2vault_vm.wasm");

try {
  await access(src, constants.R_OK);
} catch {
  console.warn(
    `[ts2vault] copy-wasm: crate wasm not found at\n    ${src}\n` +
      "  Build it first: (cd crates/ts2vault-vm && cargo build --release --target wasm32-unknown-unknown).\n" +
      "  Skipping (the bundled copy will be absent).",
  );
  process.exit(0);
}

await mkdir(destDir, { recursive: true });
await copyFile(src, dest);
// Log to stderr so stdout stays clean for callers that parse it (e.g. a
// `npm pack --json` whose prepack runs this script).
console.error(`[ts2vault] copy-wasm: ${dest}`);
