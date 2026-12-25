// Guard for the trilogy commands that need the built VM wasm (currently just
// `certify`, whose differential half runs the real VM). On a fresh clone the wasm
// does not exist (crates/.../target is gitignored), so without this guard a bare
// `npm run certify` fails deep inside with an opaque ENOENT. This prints the one
// documented command to fix it and exits non-zero BEFORE the real work starts.
//
// Dev-only helper; not shipped (packages' `files` lists never include it).

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const WASM = resolve(
  here,
  "../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
);

if (!existsSync(WASM)) {
  console.error(
    "ts2vault: the VM wasm is not built yet.\n" +
      "  Run:  npm run build:vm   (needs Rust + the wasm32-unknown-unknown target;\n" +
      "        rustup installs the pinned toolchain automatically — see CONTRIBUTING.md)\n" +
      "  then re-run this command.",
  );
  process.exit(1);
}
