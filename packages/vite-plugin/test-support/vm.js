// VM wasm files for the plugin tests: the real one, and one "built with" a chosen
// key. Building it for real needs cargo and several seconds per key, so instead
// the key constants in the finished binary are replaced. This is checked before
// it is used, and the tests that need it are skipped with a reason if it does not
// work (say, because the crate wasm is an obfuscated build).

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "@ts2vault/compiler";
import { DEFAULT_KEY_B } from "@ts2vault/compiler/keys";
import { loadVm, VaultModule } from "../../runtime/src/index.js";

export const CRATE_WASM = fileURLToPath(
  new URL(
    "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
    import.meta.url,
  ),
);

export const crateWasm = () => (existsSync(CRATE_WASM) ? readFileSync(CRATE_WASM) : null);

const rotl16 = (x) => ((x << 16) | (x >>> 16)) >>> 0;

// An i32.const operand, always five bytes long (padding is valid LEB128).
function sleb32(u32) {
  let v = BigInt(u32 | 0);
  const out = [];
  for (let i = 0; i < 5; i++) {
    out.push(Number(v & 0x7fn) | (i < 4 ? 0x80 : 0));
    v >>= 7n;
  }
  return Buffer.from(out);
}

/** The crate wasm with another key, or null if the constants cannot be replaced. */
export function wasmWithKey(keyB) {
  const bytes = crateWasm();
  if (!bytes) return null;
  const out = Buffer.from(bytes);
  for (const f of [(k) => k, rotl16]) {
    const from = sleb32(f(DEFAULT_KEY_B));
    const at = bytes.indexOf(from);
    if (at < 0 || bytes.indexOf(from, at + 1) >= 0) return null;
    sleb32(f(keyB)).copy(out, at);
  }
  return out;
}

const PROGRAM = "let n: i32;\nexport function tick(): void { n = n + 5; }";

/** Whether `wasm` really runs a module encrypted with `keyB`. */
export async function runs(wasm, keyB) {
  const c = compile(PROGRAM, { keyB });
  try {
    const m = VaultModule.create(await loadVm(wasm), c.module, c.seed, c.globalIndex, c.nonce);
    m.tick();
    return m.get("n") === 5;
  } catch {
    return false;
  }
}

/** wasmWithKey(), proven to accept that key and only that key; or skip the test. */
export async function keyedWasm(t, keyB) {
  const wasm = wasmWithKey(keyB);
  if (wasm && (await runs(wasm, keyB)) && !(await runs(wasm, DEFAULT_KEY_B))) return wasm;
  t.skip("the crate wasm is not a plain build whose key can be replaced (npm run build:vm)");
  return null;
}

/**
 * A stand-in for a VM that loads nothing longer than `limit` bytes, for the case
 * that one module is refused although the key is right.
 */
export function pickyWasm(limit) {
  const body = (...b) => [b.length + 2, 0, ...b, 0x0b]; // no locals
  const section = (id, ...b) => [id, b.length, ...b];
  const name = (s) => [s.length, ...Buffer.from(s)];
  const i32 = 0x7f;
  return Buffer.from(
    [
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
      section(1, 2, 0x60, 1, i32, 1, i32, 0x60, 4, i32, i32, i32, i32, 1, i32),
      section(3, 2, 0, 1),
      section(5, 1, 0, 4),
      section(7, 3, ...name("memory"), 2, 0, ...name("c"), 0, 0, ...name("d"), 0, 1),
      // c: i32.const 1024 / d: len < limit
      section(10, 2, ...body(0x41, 0x80, 0x08), ...body(0x20, 1, 0x41, ...leb(limit), 0x48)),
    ].flat(),
  );
}
const leb = (n) => [(n & 0x7f) | 0x80, n >> 7];

/** A plugin context like the one Rollup passes: error() throws. */
export function context(extra = {}) {
  const warnings = [];
  const emitted = [];
  const watched = [];
  const text = (m) => (typeof m === "string" ? m : m.message);
  return {
    warnings,
    emitted,
    watched,
    emitFile: (f) => `REF${emitted.push(f)}`,
    addWatchFile: (f) => watched.push(f),
    warn: (m) => warnings.push(text(m)),
    error: (m) => {
      throw new Error(text(m));
    },
    ...extra,
  };
}

/** configResolved + buildStart, as Vite does it. Returns the context. */
export async function start(plugin, { root, command = "build" }) {
  const ctx = context();
  const logger = { warn: (m) => ctx.warnings.push(m), info() {}, error() {} };
  plugin.configResolved({ root, command, logger });
  await plugin.buildStart.call(ctx);
  return ctx;
}
