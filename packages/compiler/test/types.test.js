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
import { readFileSync } from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { compile, CompileError } from "../src/index.js";

const require = createRequire(import.meta.url);
// The package-local TypeScript's `tsc` CLI entry (works regardless of cwd).
const TSC = require.resolve("typescript/bin/tsc");
const PKG_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DTS = join(PKG_ROOT, "types", "index.d.ts");

const CONSUMER = `
import {
  compile, CompileError, serializeArtifact, deserializeArtifact,
  PROFILES, PROFILE_NAMES, DEFAULT_PROFILE, resolveProfile,
} from "@ts2vault/compiler";
import type {
  CompileResult, CompileOptions, PortableArtifact, ArtifactLogic,
  ProtectionProfile, ProfileShape,
} from "@ts2vault/compiler";

const opts: CompileOptions = { seed: 1, flatten: false, flattenChunk: 3, nonce: 0 };
// M83: protection profiles are part of the typed public surface.
const profiled: CompileOptions = { profile: "max", fuseRate: 0.25 };
const pnames: ProtectionProfile[] = PROFILE_NAMES;
const def: ProtectionProfile = DEFAULT_PROFILE;
const shape: ProfileShape = resolveProfile("light", { fuse: false });
const maxShape: ProfileShape = PROFILES.max;
const flat: boolean = shape.flatten;
const depth: number = maxShape.splitDepth;
console.log(profiled, pnames.length, def, flat, depth);
// @ts-expect-error a profile must be one of the known preset names
const badProfile: CompileOptions = { profile: "ultra" };
console.log(badProfile);
const reproducible: CompileOptions = { seed: 1, layoutSeed: 2, flattenSeed: 3, hashSeed: 4 };
const tuned: CompileOptions = {
  weave: true, weaveRate: 0.1, splitDepth: 0, fuse: false, fuseRate: 0.5, srcMap: false,
};
console.log(reproducible, tuned);
const r: CompileResult = compile("export function tick(): void {}", opts);
const bytes: Uint8Array = r.module;
const names: string[] = r.globals;
const idx: number | undefined = r.globalIndex.get("hp");
const n: number = r.plaintextSize;
console.log(bytes.length, names.length, idx, n, r.seed, r.layoutSeed, r.flattenSeed, r.keyB);

const entry: { pc: number; line: number; col: number } | undefined = r.srcMap[0];
const key: number = r.hashSeed;
console.log(entry, key);

// Portable-artifact round-trip types (the bundler-agnostic CLI bridge).
const art: PortableArtifact = serializeArtifact(r, { wasmPath: "vm.wasm" });
const b64: string = art.module;
const entries: Array<[string, number]> = art.globalIndex;
const logic: ArtifactLogic = deserializeArtifact(art);
const mod: Uint8Array = logic.module;
const gi: Map<string, number> = logic.globalIndex;
const fromStr: ArtifactLogic = deserializeArtifact("{}");
serializeArtifact(r, { wasmPath: null });
// @ts-expect-error an artifact may come without a VM wasm next to it
const vm: string = logic.wasm;
console.log(vm);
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

// The declarations and the implementation, compared name by name: a `Record` over
// `keyof T` rejects a missing key and an extra one alike.
function exactKeys() {
  const result = compile("export function tick(): void {}");
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const read = new Set([...src.matchAll(/\bopts\.(\w+)/g)].map((m) => m[1]));
  const record = (type, keys) =>
    `const ${type}Keys: Record<keyof ${type}, true> = { ${keys.map((k) => `${k}: true`).join(", ")} };\nconsole.log(${type}Keys);`;
  return `
import type { CompileResult, CompileOptions, ProtectionReport } from "@ts2vault/compiler";
${record("CompileOptions", [...read])}
${record("CompileResult", Object.keys(result))}
${record("ProtectionReport", Object.keys(result.report))}
`;
}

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
    include: ["*.ts"],
  });
}

test("M25: the shipped @ts2vault/compiler .d.ts type-checks a consumer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-types-"));
  try {
    await writeFile(join(dir, "consumer.ts"), CONSUMER);
    await writeFile(join(dir, "keys.ts"), exactKeys());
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

// The declaration says so, and an editor plugin that takes it at its word would
// otherwise point one character off.
test("a CompileError's line and column are both 1-based", () => {
  assert.throws(
    () => compile("export function tick(): void {\nx = 1; }"),
    (e) => e instanceof CompileError && e.line === 2 && e.column === 1,
  );
});
