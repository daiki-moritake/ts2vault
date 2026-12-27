// Type-check the SHIPPED Vue and Svelte declarations (src/vue.d.ts,
// src/svelte.d.ts, and the shared src/binding-shared.d.ts) against realistic
// consumers, so a drift between the hand-written .js and its .d.ts is caught in
// CI — the same approach as types.test.js for React, one framework per test.
//
// `@ts-expect-error` lines make the SAME run prove both that the good usage
// type-checks and that a misuse is rejected. Vue's real types (Ref, etc.) are
// resolved via the `vue` devDependency so the composable signatures are
// genuinely checked. The Svelte binding's .d.ts does not depend on Svelte's own
// types (it implements the store contract structurally), so the Svelte consumer
// needs no `svelte` mapping — which is exactly the version-independence the
// binding claims.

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
// Resolve Vue's types directory so the tsconfig can map the bare `vue` specifier
// the vue.d.ts imports (the package only peer-depends on vue; types are a dev
// concern). Resolve via package.json because the `exports` map doesn't expose
// the .d.ts path directly.
const VUE_DIR = dirname(require.resolve("vue/package.json"));

const VUE_CONSUMER = `
import { useVault, useVaultCanvas } from "@ts2vault/runtime/vue";
import type { VaultLogic, VaultStats, UseVaultResult, UseVaultCanvasResult } from "@ts2vault/runtime/vue";
import type { Ref } from "vue";

declare const logic: VaultLogic;
function composables() {
  const v: UseVaultResult = useVault(logic, { initial: { answer: 42 }, onTrap: (i) => console.log(i.message) });
  // state/ready/trap are Vue refs
  const ready: Ref<boolean> = v.ready;
  const state = v.state.value;
  const stats: VaultStats = v.getStats();
  const load: number = Math.max(stats.lastSteps, stats.peakSteps) / stats.stepLimit;
  const t: string = v.tick();
  v.set("guess", 7);
  v.set("hard", true);
  const r: string = v.recover({ answer: 1 });

  const cv: UseVaultCanvasResult = useVaultCanvas(logic, {
    width: 320, height: 180, backend: "auto",
    onBackendFallback: (f) => console.log(f.from, f.to, f.error.message),
  });
  const canvas: HTMLCanvasElement | null = cv.canvasRef.value;
  console.log(ready.value, state, stats.fps, t, r, cv.backendName.value, canvas);
}
composables;

// --- these MUST be rejected --------------------------------------------------
// @ts-expect-error backend must be one of the known literals
useVaultCanvas(logic, { backend: "metal" });
// @ts-expect-error set takes (name: string, v: number)
useVault(logic).set(1, 2);
`;

const SVELTE_CONSUMER = `
import { createVault, vaultCanvas } from "@ts2vault/runtime/svelte";
import type { VaultLogic, VaultStore, VaultView, VaultCanvasParams } from "@ts2vault/runtime/svelte";

declare const logic: VaultLogic;
function store() {
  const vault: VaultStore = createVault(logic, { initial: { answer: 42 } });
  // store contract: subscribe gives the reactive view and returns an unsubscribe
  const unsub = vault.subscribe((view: VaultView) => {
    console.log(view.ready, view.trap, view.state);
  });
  vault.set("guess", 7);
  vault.set("hard", true);
  const t: string = vault.tick();
  const r: string = vault.recover();
  unsub();
  console.log(t, r, vault.getStats().fps);
}

declare const node: HTMLCanvasElement;
function action() {
  const params: VaultCanvasParams = {
    logic, width: 320, height: 180, initial: { lives: 3 },
    onReady: (h) => { h.set("lives", 2); h.recover(); console.log(h.backendName, h.getStats().fps); },
    onTrap: (i) => console.log(i.name),
  };
  const handle = vaultCanvas(node, params);
  handle.destroy();
}
store; action;

// --- these MUST be rejected --------------------------------------------------
// @ts-expect-error the action params require a logic object
vaultCanvas(node, { width: 10 });
// @ts-expect-error subscribe's callback receives a VaultView, not a number
createVault(logic).subscribe((n: number) => void n);
`;

function tsconfig(extraPaths) {
  return JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      module: "nodenext",
      moduleResolution: "nodenext",
      skipLibCheck: true,
      lib: ["ES2022", "DOM"],
      baseUrl: ".",
      paths: {
        "@ts2vault/runtime": [join(SRC, "index.d.ts")],
        "@ts2vault/runtime/vue": [join(SRC, "vue.d.ts")],
        "@ts2vault/runtime/svelte": [join(SRC, "svelte.d.ts")],
        ...extraPaths,
      },
    },
    include: ["consumer.ts"],
  });
}

async function typeCheck(consumer, extraPaths) {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-fw-types-"));
  try {
    await writeFile(join(dir, "consumer.ts"), consumer);
    await writeFile(join(dir, "tsconfig.json"), tsconfig(extraPaths));
    execFileSync(process.execPath, [TSC, "-p", join(dir, "tsconfig.json")], {
      stdio: "pipe",
      encoding: "utf8",
    });
  } catch (e) {
    assert.fail("failed to type-check:\n" + (e.stdout || "") + (e.stderr || ""));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the shipped @ts2vault/runtime/vue .d.ts type-checks a Vue consumer", async () => {
  // Map the bare `vue` specifier the vue.d.ts imports to the installed vue.
  await typeCheck(VUE_CONSUMER, { vue: [VUE_DIR] });
});

test("the shipped @ts2vault/runtime/svelte .d.ts type-checks a Svelte consumer", async () => {
  // No `svelte` mapping: the binding's types are deliberately Svelte-version
  // independent (it implements the store contract by hand).
  await typeCheck(SVELTE_CONSUMER, {});
});
