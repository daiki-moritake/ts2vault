// Type-check the code the docs tell people to write, in strict mode, against the
// shipped declarations: reading a result by name, the hook's canvasRef on a real
// <canvas>, an artifact from the CLI passed to a hook, and VaultController from
// the main entry. The packages are resolved through their exports maps (via
// node_modules), the way an app resolves them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const TSC = require.resolve("typescript/bin/tsc");
const packages = fileURLToPath(new URL("../../", import.meta.url));

const APP = `
import { useVault, useVaultCanvas } from "@ts2vault/runtime/react";
import type { VaultLogic } from "@ts2vault/runtime/react";
import * as vue from "@ts2vault/runtime/vue";
import { createVault, vaultCanvas } from "@ts2vault/runtime/svelte";
import { loadVm, VaultController } from "@ts2vault/runtime";
import { deserializeArtifact } from "@ts2vault/compiler/artifact";
import { ref } from "vue";

declare const logic: VaultLogic;

export function Grader() {
  const { state, tick, recover } = useVault(logic, { initial: { answer: 42, hard: true } });
  const score: number = state.score ?? 0;
  recover();
  tick();
  return <p>{score}</p>;
}

export function Game({ paused }: { paused: boolean }) {
  const { canvasRef, tick } = useVaultCanvas(logic, { loop: !paused, onError: (e) => e.message });
  const box = canvasRef.current?.getBoundingClientRect();
  return <canvas ref={canvasRef} onClick={() => tick()} width={box?.width} />;
}

export function CombinedRef({ mine }: { mine: (el: HTMLCanvasElement | null) => void }) {
  const { canvasRef } = useVaultCanvas(logic);
  const both = (el: HTMLCanvasElement | null) => {
    canvasRef.current = el;
    mine(el);
  };
  return <canvas ref={both} />;
}

export function FromCli({ json, wasm }: { json: string; wasm: string }) {
  const v = useVault({ ...deserializeArtifact(json), wasm });
  return <p>{v.state.sum}</p>;
}

// Without a name map the state is a slot array, not a record.
const { globalIndex: _drop, globals: _names, ...unnamed } = logic;
export const first: number | undefined = useVault(unnamed).state[0];
// @ts-expect-error a slot array has no named slots
useVault(unnamed).state.score;

const width = ref(320);
const game = vue.useVaultCanvas(logic, { width, height: () => width.value / 2, loop: ref(true) });
game.resize(10, 20);
export const vueScore: number = vue.useVault(logic).state.value.score ?? 0;

createVault(logic).subscribe((view) => console.log(view.state.score));
const node = document.createElement("canvas");
const action = vaultCanvas(node, { logic, onReady: (h) => (h.tick(), h.resize(1, 2)) });
action.update({ logic, width: 99 });

export async function plain() {
  const ctl = new VaultController(await loadVm(logic.wasm), logic, { onTrap: (i) => i.name });
  await loadVm("/ts2vault_vm.wasm");
  await loadVm(new URL("https://example.com/vm.wasm"));
  await loadVm(() => fetch("/ts2vault_vm.wasm"));
  await loadVm(fetch("/ts2vault_vm.wasm"));
  await loadVm({} as Uint8Array); // whatever buffer it views, as readFile() returns it
  // @ts-expect-error the logic object is not the wasm
  await loadVm(logic);
  // @ts-expect-error a slot holds a number or a boolean
  ctl.set("open", "yes");
  ctl.recover({ a: 1, open: false });
  return ctl.set("a", 6).set("open", true).snapshot().sum;
}
`;

test("the documented usage type-checks through the packages' exports maps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ts2vault-usage-types-"));
  try {
    const modules = join(dir, "node_modules");
    await mkdir(join(modules, "@ts2vault"), { recursive: true });
    await mkdir(join(modules, "@types"));
    await symlink(join(packages, "runtime"), join(modules, "@ts2vault/runtime"));
    await symlink(join(packages, "compiler"), join(modules, "@ts2vault/compiler"));
    await symlink(dirname(require.resolve("vue/package.json")), join(modules, "vue"));
    await symlink(
      dirname(require.resolve("@types/react/package.json")),
      join(modules, "@types/react"),
    );
    await writeFile(join(dir, "app.tsx"), APP);
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: "ES2022",
          module: "esnext",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          lib: ["ES2022", "DOM"],
          types: ["react"],
        },
        include: ["app.tsx"],
      }),
    );
    execFileSync(process.execPath, [TSC, "-p", dir], { stdio: "pipe", encoding: "utf8" });
  } catch (e) {
    assert.fail("documented usage failed to type-check:\n" + (e.stdout || "") + (e.stderr || e));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
