# Quickstart (by tech stack)

The shortest path from writing the logic you want to protect in `.ts2` to
running it inside an existing web app. For the concepts and the big picture see
[concepts.en.md](concepts.en.md); for installation detail see
[getting-started.en.md](getting-started.en.md).

日本語: **[quickstart.md](quickstart.md)**

## Supported stacks

`@ts2vault/vite` is a **Vite plugin**, so it integrates into any stack that
**builds with Vite**.

| Stack                             | Supported | Notes                                                                 |
| --------------------------------- | --------- | --------------------------------------------------------------------- |
| **React + Vite**                  | ✅ first-class | Ships `useVaultCanvas` / `useVault` in `@ts2vault/runtime/react`   |
| **Vue + Vite**                    | ✅ first-class | Ships `useVaultCanvas` / `useVault` in `@ts2vault/runtime/vue`     |
| **Svelte / SvelteKit**            | ✅ first-class | Ships `vaultCanvas` / `createVault` in `@ts2vault/runtime/svelte` (SvelteKit: VM is **client-side only**) |
| Vanilla JS + Vite                 | ✅        | Call `loadVm` + `VaultModule.create` directly — the minimal setup     |
| Astro (Vite-based)                | ✅        | Hydrate an island on the client and run the VM inside it              |
| **Next.js (default) / webpack**   | ⚠️ via CLI | The plugin is Vite-only. Emit an artifact with the CLI (`ts2vault compile`) and any bundler can read it → [cli.en.md](cli.en.md) |

> This quickstart centers on **React + Vite**. Vue and Svelte have first-class
> bindings too ([Vue](#the-vue-binding) / [Svelte](#the-svelte-binding)); any
> other Vite stack uses the same VM and runtime through the framework-agnostic
> API ([below](#framework-agnostic-api-vanilla-js-etc)).

## 0. Prerequisites

- **Node.js ≥ 20**
- **Vite ≥ 4** (peer dependency of `@ts2vault/vite`)
- **React ≥ 17** if you use the React bindings (peer dependency of `@ts2vault/runtime`)
- **No Rust build required** — the plugin serves the VM wasm.

## 1. Install

> ⚠️ **The packages are not published to npm yet** (`private: true`, version
> `0.1.0`), so `npm install @ts2vault/vite` does not work yet. Until they are
> published, use one of the three methods below. Once published, method A
> becomes plain `npm i -D @ts2vault/vite`.

You install two packages:

- `@ts2vault/vite` — the build-time plugin (`.ts2` → encrypted bytecode, serves the VM wasm)
- `@ts2vault/runtime` — the runtime loader / linear-memory boundary (includes the React bindings)

### Method A — build a tarball and install it (recommended; closest to a published package)

Pack the tarballs from the ts2vault repo. `prepack` bundles the VM wasm into the
package, so `wasm: "plain"` (the default) works **out of the box** in your app.

```bash
# In the ts2vault repo (build the crate wasm once first)
npm install
npm run build:vm
npm pack -w @ts2vault/vite -w @ts2vault/runtime --pack-destination /tmp/ts2vault-pkgs
```

Install the two `.tgz` files in your app.

```bash
# In your Vite app
npm i -D /tmp/ts2vault-pkgs/ts2vault-vite-0.1.0.tgz
npm i    /tmp/ts2vault-pkgs/ts2vault-runtime-0.1.0.tgz
```

### Method B — clone the repo and add it as an npm workspace

Put your app under `examples/` in the ts2vault monorepo, or add your app's path
to the root `workspaces`. A single `npm install` symlinks `@ts2vault/vite` and
`@ts2vault/runtime`, so `import ts2vault from "@ts2vault/vite"` resolves as-is.

```bash
git clone https://github.com/daiki-moritake/ts2vault.git
cd ts2vault
# put your app at e.g. examples/my-app, then at the root:
npm install
npm run build:vm   # build the VM wasm once
```

### Method C — reference the source via Vite `resolve.alias`

Alias to the cloned source (the same approach the bundled demo
`examples/demo-react` uses). No npm install, but you must point `wasmPath` at the
VM wasm explicitly (referencing the source directly has no bundled wasm).

```js
// vite.config.js
import ts2vault from "../ts2vault/packages/vite-plugin/src/index.js";

export default {
  plugins: [
    ts2vault({
      // point at the crate build output (not needed with method A/B)
      wasmPath: "../ts2vault/crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
    }),
  ],
  resolve: {
    alias: [
      // the specific "/react" entry must come first (order matters)
      { find: "@ts2vault/runtime/react", replacement: "/abs/path/ts2vault/packages/runtime/src/react.js" },
      { find: "@ts2vault/runtime",       replacement: "/abs/path/ts2vault/packages/runtime/src/index.js" },
    ],
  },
};
```

## 2. Write the logic you want to protect in `.ts2`

`.ts2` is a subset of TypeScript. A top-level `let x: i32;` is a **state slot**
(settable/gettable from outside); `tick()` is **one step of execution**. The
exact allowed syntax is in [language.en.md](language.en.md).

```ts
// src/score.ts2 — an example scoring routine (don't expose it to the client)
let answer: i32; // state slot (settable/gettable from outside)
let guess: i32;
let score: i32;

function grade(a: i32, g: i32): i32 {
  return a === g ? 100 : max(100 - abs(a - g), 0);
}

export function tick(): void {
  score = grade(answer, guess);
}
```

Anything outside the subset (floats, strings, undeclared variables, …) is a
build error with line/column and a caret.

## 3. Enable the Vite plugin

```js
// vite.config.js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [
    react(),
    ts2vault(),
  ],
});
```

Import the `.ts2` with `?vault`, and the build hands you one `logic` object
carrying the encrypted, polymorphized bytecode and the VM wasm. The plaintext
`.ts2` never reaches the browser.

```ts
import logic from "./score.ts2?vault";
// logic = { module, seed, nonce, globals, globalIndex, srcMap, wasm }
```

## 4. Integrate with React + Vite

Two hooks, depending on what you are doing (`@ts2vault/runtime/react`):

| Hook              | Use for                                             | Execution                       |
| ----------------- | --------------------------------------------------- | ------------------------------- |
| `useVault`        | Scalar computation (grading, validation, pricing)   | **You call `tick()`**           |
| `useVaultCanvas`  | Real-time rendering (games, physics, animation)     | Auto ~60fps loop + canvas       |

### 4-a. `useVault` — hide a computation

No canvas: `set` slots, call `tick()`, read the result from `state`. Good for
grading, license checks, pricing rules.

```jsx
import { useVault } from "@ts2vault/runtime/react";
import logic from "./score.ts2?vault";

export default function Grader() {
  const { ready, error, trap, state, tick, set } = useVault(logic, {
    initial: { answer: 42 },
    onTrap: (info) => console.warn("[ts2vault] trap:", info.name, info.message),
  });

  if (error) return <p>load error: {String(error.message)}</p>;
  if (!ready) return <p>loading…</p>;

  const check = (g) => {
    set("guess", g); // write a slot
    tick();          // advance the VM one step
  };

  return (
    <div>
      <button onClick={() => check(42)}>grade guess=42</button>
      {/* neither the formula nor answer appears in the DOM or the bundle */}
      <p>score: {state.score ?? 0}</p>
      {trap && <p>VM trap: {trap}</p>}
    </div>
  );
}
```

### 4-b. `useVaultCanvas` — real-time rendering

Pass `canvasRef` to a `<canvas>` and the VM ticks every frame, drawing its
commands to the canvas. The backend defaults to `"auto"` (WebGL2 if available,
else Canvas 2D).

```jsx
import { useVaultCanvas } from "@ts2vault/runtime/react";
import logic from "./game.ts2?vault";

const W = 320;
const H = 180;

export default function Game() {
  const { ready, error, trap, canvasRef, set, recover } = useVaultCanvas(logic, {
    width: W,
    height: H,
    initial: { lives: 3 },
    backend: "auto", // "2d" | "webgl" | "webgpu" | "auto"
    onTrap: (info) =>
      console.warn(`[ts2vault] trap: ${info.name} — ${info.message}`),
    onBackendFallback: (info) =>
      console.info(`[ts2vault] renderer: ${info.from} -> ${info.to}`),
  });

  if (error) return <p>load error: {String(error.message)}</p>;

  return (
    <div>
      <canvas ref={canvasRef} style={{ width: W, height: H, imageRendering: "pixelated" }} />
      {trap && <p>VM trap: {trap} — press Reset to recover</p>}
      <button onClick={() => recover({ lives: 3 })} disabled={!ready}>
        Reset
      </button>
    </div>
  );
}
```

**Feeding input:** write keyboard/pointer state into slots with
`set("slotName", value)`; the VM reads them every frame. A complete example is
the bundled demo
[examples/demo-react/src/App.jsx](../examples/demo-react/src/App.jsx)
(a real-time Breakout).

### Hook return values

- `useVault` → `{ ready, error, trap, state, tick, set, recover, getStats }`
- `useVaultCanvas` → `{ ready, error, trap, backendName, canvasRef, set, recover, getStats }`

Shared options: `initial` (slot seeds), `onTrap` (trap callback). `recover(initial?)`
rebuilds the VM and clears a trap. `getStats()` returns cumulative tick/trap
counters without triggering a re-render.

## 5. Required before a public release (key hardening)

> 🔑 **Set `TS2VAULT_KEY_B` to your own secret before a public release.**

The default `keyB` is in the source in the clear — public to anyone once the repo
is published. A production build left at the default has no split-key protection,
so **a production build fails closed on the default** (M39).

Set the **same value on both the plugin and the VM wasm build**.

```bash
# build the VM wasm with your own keyB
TS2VAULT_KEY_B=0xABCD... npm run build:vm

# pass the same value to the plugin (e.g. the keyB option in vite.config.js,
# or via an env var — see security.en.md / the plugin's index.d.ts)
```

Only for a deliberate validation build at the default may you pass
`allowDefaultKeyB: true` to the plugin to bypass the error (never in production).
For the details and what publishing the source does/doesn't weaken, see
[security.en.md](security.en.md).

## The Vue binding

The React counterpart composables ship in `@ts2vault/runtime/vue` (`useVault` /
`useVaultCanvas`). The returned `ready`/`error`/`trap`/`state` are Vue **refs**,
so they work directly in a template. Working demo:
[examples/demo-vue](../examples/demo-vue).

```vue
<script setup>
import { useVaultCanvas } from "@ts2vault/runtime/vue";
import logic from "./game.ts2?vault";

const { ready, trap, canvasRef, set, recover } = useVaultCanvas(logic, {
  width: 320,
  height: 180,
  initial: { lives: 3 },
  onTrap: (info) => console.warn("[ts2vault]", info.name, info.message),
});
</script>

<template>
  <canvas ref="canvasRef" style="width: 320px; height: 180px" />
  <p v-if="trap">VM trap: {{ trap }} — <button @click="recover({ lives: 3 })">Reset</button></p>
</template>
```

For non-canvas scalar logic use `useVault`: read the result from `state.value`
and call `tick()` yourself (grading, validation, pricing).

## The Svelte binding

`@ts2vault/runtime/svelte` ships an **action** `vaultCanvas` (for a canvas) and
a **store** `createVault` (for scalar logic). The binding does not import
`svelte`, so it works across **Svelte 3/4/5**. Working demo:
[examples/demo-svelte](../examples/demo-svelte).

```svelte
<script>
  import { vaultCanvas } from "@ts2vault/runtime/svelte";
  import logic from "./game.ts2?vault";

  let handle = null; // onReady hands back set/recover (an action can't return values)
  const params = {
    logic, width: 320, height: 180, initial: { lives: 3 },
    onReady: (h) => (handle = h),
    onTrap: (info) => console.warn("[ts2vault]", info.name),
  };
</script>

<canvas use:vaultCanvas={params} style="width: 320px; height: 180px"></canvas>
<button on:click={() => handle?.recover({ lives: 3 })}>Reset</button>
```

For scalar logic use the store: `$vault` is `{ ready, error, trap, state }`, and
`vault.set(...)` / `vault.tick()` work in a handler.

```svelte
<script>
  import { createVault } from "@ts2vault/runtime/svelte";
  import logic from "./score.ts2?vault";
  const vault = createVault(logic, { initial: { answer: 42 } });
</script>

<button on:click={() => { vault.set("guess", 42); vault.tick(); }}>grade</button>
<p>score: {$vault.state.score ?? 0}</p>
```

> **SvelteKit:** run the VM client-side only. `vaultCanvas` applies to a
> `<canvas>` so it runs only in the browser, and `createVault` calls `loadVm` in
> the browser too (during SSR it stays at the empty initial view).

## Framework-agnostic API (vanilla JS, etc.)

Stacks without a binding use `VaultModule` directly (the React/Vue/Svelte
bindings are thin wrappers over this API).

```js
import { loadVm, VaultModule } from "@ts2vault/runtime";
import logic from "./game.ts2?vault";

const vm = await loadVm(logic.wasm);
const m = VaultModule.create(vm, logic.module, logic.seed, logic.globalIndex, logic.nonce, logic.srcMap);

m.set("lives", 3);
const result = m.tick(); // "ok" or a trap name
const score = m.get("score");
const cmds = m.drawCommands(); // draw commands
```

Canvas rendering uses the helpers in `@ts2vault/runtime/canvas` and
`@ts2vault/runtime/backends`.

```js
import { setupCanvas, renderDrawBuffer } from "@ts2vault/runtime/canvas";
import { createBackend } from "@ts2vault/runtime/backends";
```

In every case the `.ts2`, `vite.config.js`, and the production keyB setup
(§2, §3, §5) are the same.

## Working examples (recipes)

Copy-pasteable, finished **non-game** examples live in
[examples/recipes/](../examples/recipes/). Each ships a Node verification script
that builds with the real compiler, loads the real VM, and asserts the
documented decisions.

- **license-check** — license-key validation (checksum, expiry, per-tier features)
- **quiz-grading** — grading with a hidden answer key (streak + speed bonus)
- **rate-limit** — token-bucket rate limiting / burst detection (stateful)

---

Related docs:
[concepts.en.md](concepts.en.md) (what it solves) /
[getting-started.en.md](getting-started.en.md) (install detail) /
[language.en.md](language.en.md) (`.ts2` language) /
[security.en.md](security.en.md) (threat model, keys) /
[architecture.en.md](architecture.en.md) (internals)
