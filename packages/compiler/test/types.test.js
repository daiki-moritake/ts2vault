// Type-check the SHIPPED declarations (types/index.d.ts) against a realistic
// consumer, so a drift between src/index.js and its .d.ts is caught in CI — not
// by a downstream TypeScript user. We don't import the runtime TS compiler; we
// shell out to the package-local `tsc` (a direct dependency) in --noEmit mode.
//
// The consumer uses `@ts-expect-error` on deliberately-wrong calls, so the
// SAME run proves the good usage type-checks AND the bad usage is rejected: if
// a field's type were silently `any`, the expected error wouldn't fire and tsc
// would fail on the now-"unused" directive.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// The package-local TypeScript's `tsc` CLI entry (works regardless of cwd).
const TSC = require.resolve("typescript/bin/tsc");
const PKG_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DTS = join(PKG_ROOT, "types", "index.d.ts");

const CONSUMER = `
import { compile, CompileError, serializeArtifact, deserializeArtifact } from "@ts2vault/compiler";
import type { CompileResult, CompileOptions, PortableArtifact, ArtifactLogic } from "@ts2vault/compiler";

const opts: CompileOptions = { seed: 1, flatten: false, flattenChunk: 3, nonce: 0 };
const r: CompileResult = compile("export function tick(): void {}", opts);
const bytes: Uint8Array = r.module;
const names: string[] = r.globals;
const idx: number | undefined = r.globalIndex.get("hp");
const n: number = r.plaintextSize;
console.log(bytes.length, names.length, idx, n, r.seed, r.layoutSeed, r.flattenSeed, r.keyB);

// Portable-artifact round-trip types (the bundler-agnostic CLI bridge).
const art: PortableArtifact = serializeArtifact(r, { wasmPath: "vm.wasm" });
const b64: string = art.module;
const entries: Array<[string, number]> = art.globalIndex;
const logic: ArtifactLogic = deserializeArtifact(art);
const mod: Uint8Array = logic.module;
const gi: Map<string, number> = logic.globalIndex;
const fromStr: ArtifactLogic = deserializeArtifact("{}");
console.log(b64.length, entries.length, mod.length, gi.size, fromStr.wasm);

try {
  compile("not valid @@@");
} catch (e) {
  if (e instanceof CompileError) {
    const line: number | undefined = e.line;
    const reason: string = e.reason;
    console.log(reason, line, e.column, e.frame);
  }
}

// --- these MUST be rejected (proves the types aren't silently \`any\`) ---------
// @ts-expect-error source must be a string
compile(123);
// @ts-expect-error seed must be a number
compile("x", { seed: "nope" });
// @ts-expect-error unknown option is rejected (CompileOptions is exact enough)
compile("x", { flattenChunk: 2, bogus: true });
`;

function tsconfig(dtsPath) {
  return JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      module: "nodenext",
      moduleResolution: "nodenext",
      skipLibCheck: true,
      noUnusedLocals: false,
      baseUrl: ".",
      paths: { "@ts2vault/compiler": [dtsPath] },
    },
    include: ["consumer.ts"],
  });
}

test("M25: the shipped @ts2vault/compiler .d.ts type-checks a consumer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-types-"));
  try {
    await writeFile(join(dir, "consumer.ts"), CONSUMER);
    await writeFile(join(dir, "tsconfig.json"), tsconfig(DTS));
    // Throws (non-zero exit) if tsc reports any error; stdout/stderr surface it.
    execFileSync(process.execPath, [TSC, "-p", join(dir, "tsconfig.json")], {
      stdio: "pipe",
      encoding: "utf8",
    });
  } catch (e) {
    assert.fail("compiler .d.ts failed to type-check:\n" + (e.stdout || "") + (e.stderr || ""));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
