// Type-check the SHIPPED runtime declarations (src/*.d.ts across all four entry
// points: index, react, backends, canvas) against a realistic consumer, so a
// drift between the hand-written .js and its .d.ts is caught in CI. We shell out
// to the package-local `tsc` (devDependency) in --noEmit mode.
//
// `@ts-expect-error` lines make the SAME run prove both that the good usage
// type-checks and that the bad usage is rejected — if a field were silently
// `any`, the expected error wouldn't fire and the now-"unused" directive fails
// the build. `react` is resolved via the @types/react devDependency so the hook
// signatures (RefObject, etc.) are genuinely checked, not loosened to `any`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const TSC = require.resolve("typescript/bin/tsc");
const SRC = fileURLToPath(new URL("../src", import.meta.url));
// Resolve the @types/react package directory so the tsconfig can map the bare
// `react` specifier to it (the package only peer-depends on react; types are a
// dev concern). Resolve via package.json because @types/react's `exports` map
// does not expose `./index.d.ts` directly.
const REACT_TYPES_DIR = dirname(require.resolve("@types/react/package.json"));

const CONSUMER = `
import { loadVm, VaultModule, classifyTrap, TRAP, TRAP_INFO } from "@ts2vault/runtime";
import type { TrapClassification, TrapInfo, TrapKind, Vm } from "@ts2vault/runtime";
import { createBackend, DRAW, numberWidth, NUMBER_HEIGHT } from "@ts2vault/runtime/backends";
import type { Backend } from "@ts2vault/runtime/backends";
import { renderDrawBuffer, setupCanvas } from "@ts2vault/runtime/canvas";
import { useVault, useVaultCanvas } from "@ts2vault/runtime/react";
import type { VaultLogic, VaultStats, UseVaultResult, UseVaultCanvasResult } from "@ts2vault/runtime/react";

async function core(wasm: Response, bytes: Uint8Array, seed: number, gi: Map<string, number>) {
  const vm: Vm = await loadVm(wasm);
  const m = VaultModule.create(vm, bytes, seed, gi, 0);
  const n: number = m.numGlobals;
  m.set("hp", 10).set("atk", 2);
  const v0: number = m.getSlot(0);
  m.setSlot(1, v0);
  const t: string = m.tick();
  const info: TrapClassification = classifyTrap(t);
  const k: TrapKind = info.kind;
  const cmds: Int32Array = m.drawCommands();
  const snap: number[] = m.snapshot();
  const rows: ReadonlyArray<TrapInfo> = TRAP_INFO;
  console.log(n, k, info.recoverable, cmds.length, snap.length, TRAP[0], rows.length, m.ticks, m.lastTrap);
}

async function backend(cmds: Int32Array) {
  const canvas = document.createElement("canvas");
  const be: Backend = await createBackend(canvas, { prefer: "auto", onFallback: (i) => i.from + i.to });
  be.resize(100, 100, 2);
  be.render(cmds);
  console.log(be.name, DRAW.RECT, numberWidth(42), NUMBER_HEIGHT);
  const ctx = setupCanvas(canvas, 100, 100);
  renderDrawBuffer(ctx, cmds);
}

declare const logic: VaultLogic;
function hooks() {
  const vm: UseVaultResult = useVault(logic, { initial: { hp: 3 }, onTrap: (i) => console.log(i.message, i.frame.length) });
  const stats: VaultStats = vm.getStats();
  const cv: UseVaultCanvasResult = useVaultCanvas(logic, {
    width: 320, height: 240, backend: "auto",
    onBackendFallback: (f) => console.log(f.from, f.to, f.error.message),
  });
  console.log(vm.ready, vm.trap, stats.fps, cv.backendName, cv.canvasRef.current, cv.module.current);
}

core; backend; hooks;

// --- these MUST be rejected --------------------------------------------------
// @ts-expect-error getSlot takes a number index
new VaultModule().getSlot("x");
// @ts-expect-error backend must be one of the known literals
useVaultCanvas(logic, { backend: "metal" });
// @ts-expect-error DRAW.RECT is the literal 2, not an arbitrary number
const bad: 3 = DRAW.RECT;
void bad;
`;

function tsconfig() {
  return JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      module: "nodenext",
      moduleResolution: "nodenext",
      skipLibCheck: true,
      jsx: "react-jsx",
      lib: ["ES2022", "DOM"],
      baseUrl: ".",
      paths: {
        "@ts2vault/runtime": [join(SRC, "index.d.ts")],
        "@ts2vault/runtime/react": [join(SRC, "react.d.ts")],
        "@ts2vault/runtime/backends": [join(SRC, "backends", "index.d.ts")],
        "@ts2vault/runtime/canvas": [join(SRC, "canvas.d.ts")],
        // Map the bare `react` specifier the .d.ts imports to @types/react.
        react: [REACT_TYPES_DIR],
      },
    },
    include: ["consumer.ts"],
  });
}

test("M25: the shipped @ts2vault/runtime .d.ts (all 4 entry points) type-check a consumer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-rt-types-"));
  try {
    await writeFile(join(dir, "consumer.ts"), CONSUMER);
    await writeFile(join(dir, "tsconfig.json"), tsconfig());
    execFileSync(process.execPath, [TSC, "-p", join(dir, "tsconfig.json")], {
      stdio: "pipe",
      encoding: "utf8",
    });
  } catch (e) {
    assert.fail("runtime .d.ts failed to type-check:\n" + (e.stdout || "") + (e.stderr || ""));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
