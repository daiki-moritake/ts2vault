# Getting started with ts2vault

日本語: **[getting-started.md](getting-started.md)**

The shortest path: write the logic you want to protect in `.ts2`, wire it up as
encrypted bytecode + a VM wasm with `@ts2vault/vite`, and connect it to your
framework. See [language.en.md](language.en.md) for the full language spec and
[security.en.md](security.en.md) for key management and the threat model.

## Install

This is an npm workspace. Run **`npm install` once at the root** and all packages
work together.

```bash
npm install                  # install all dependencies (inside this repo)
```

> **Adding it to your own app:** the packages are not on npm yet
> (`private: true`), so `npm i -D @ts2vault/vite` does not work until they are
> published. For now, install via a tarball or an npm workspace — the three
> methods are in [quickstart.en.md](quickstart.en.md#1-install). Once published
> it becomes a plain `npm i -D @ts2vault/vite`.

The VM wasm ships inside `@ts2vault/vite`, so you can adopt it without a Rust
build (you only need a separate crate/Docker build when using `wasm: "obfuscated"`).

## A minimal example

Put only the computation core you want to protect in `.ts2`. A module-level
`let x: i32;` is a **state slot** (a store you can `set`/`get` from the outside),
and `export function tick()` is the **one-step unit of execution**.

```ts
// license.ts2 — license-key validation logic (never exposed to the client)
let key: i32;      // state slot (input)
let today: i32;    // current day (e.g. an integer epoch)
let valid: i32;    // state slot (output)

function checksum(k: i32): i32 {
  return ((k ^ (k >>> 16)) * 2654435761) & 0x7fffffff;
}

export function tick(): void {
  let expiry: i32 = (key >>> 8) & 0xffff;        // expiry baked into the key
  valid = (checksum(key) === 0 && today <= expiry) ? 1 : 0;
}
```

At build time the TypeScript Compiler API validates the AST, and anything outside
the subset (floats, strings, undeclared variables, and so on) becomes a **build
error**. Errors point at the spot with **line and column** plus a **caret
excerpt** of the offending line.

```text
ts2vault: only integer literals are allowed (no floats) (line 4:22)

4 |   valid = score(key, 0.5);
                         ^
```

Because `.ts2` is a genuine TypeScript subset, editor completion works too.
Extend the bundled config from your project's `tsconfig`/`jsconfig`:

```jsonc
{ "extends": "@ts2vault/compiler/tsconfig.ts2.json" }
```

> i32 integers only (no floats, strings, or objects). Handle money and the like
> in a smallest unit or fixed point. See [concepts.en.md](concepts.en.md) for the
> constraints and [language.en.md](language.en.md) for the authoritative syntax.

## Wiring the Vite plugin

Add the plugin to `vite.config`, and the **single value** returned by
`import logic from "./license.ts2?vault"` carries the encrypted bytecode, the
build seeds, the state-slot name map, and even the **fetch of the VM wasm**. You
never wire up `fetch(wasmUrl)` or hand a seed around yourself, and **plaintext
`.ts2` never reaches the browser**.

```js
// vite.config.js
import ts2vault from "@ts2vault/vite";
export default {
  plugins: [
    ts2vault({
      wasm: "plain",      // "plain" | "obfuscated" | a path string to the wasm
      rotateSeed: true,   // randomize all seeds per build and emit a ledger (JSON)
    }),
  ],
};
```

Main options:

| Option | Role |
| --- | --- |
| `wasm` | the VM to serve: `"plain"` (bundled), `"obfuscated"` (obfuscated build output), or a path string |
| `wasmPath` | an explicit path to the wasm |
| `rotateSeed` | rotate all seeds per build |
| `manifest` | where to emit the seed ledger (JSON) |
| `flatten` | `false` for straight-line bytecode (debugging; flattening is on by default) |
| `weaveRate` / `fuseRate` | the shares of dummy ops and of fused arithmetic (default `1/16` and `1/2`). Lower ones give a smaller module and a faster tick, with less obfuscation; [measured here](design/deobf-cost-metric.en.md#2-what-decides-the-amount-and-what-it-costs) |
| `srcMap` | emit the table that turns a runtime trap into a `.ts2` line (default: in dev only; see [security.en.md](security.en.md#7-limits-stated-honestly) before using `true`) |
| `keyB` | the split-key secret (see [security.en.md](security.en.md)) |
| `nonce` | per-session/per-build key rotation (default `0` = off; see [security.en.md](security.en.md)) |

Saving a `.ts2` recompiles it over HMR. Compile errors surface as structured
Vite/Rollup errors (`file:line:column` plus a code frame), and you can jump
straight to the spot from the error-overlay link.

## Framework integration

### First: the runtime core is framework-agnostic

React and canvas are just **one integration path**. The runtime core is
`VaultModule` (returned by `loadVm` from `@ts2vault/runtime`), and it is itself
**framework-agnostic**. It only advances one step with `tick()` and reads/writes
state slots with `get(name)`/`set(name, v)` (or `getSlot(i)`/`setSlot(i, v)`), so
you can use it directly for pure computation, without React or canvas.

```js
import { loadVm } from "@ts2vault/runtime";
import logic from "./license.ts2?vault";

const vm = await loadVm(logic);
vm.set("key", userKey);
vm.set("today", epochDay);
vm.tick();
const ok = vm.get("valid");   // read back only the computed result
```

### React: show state in the DOM

`useVault(logic, { initial })` returns `{ state, tick, set }` (plus `ready`,
`error`, `trap`, `recover`, and `getStats`). Display `state.<slotName>` and
advance one step with `tick()`.

```jsx
import { useVault } from "@ts2vault/runtime/react";
import logic from "./license.ts2?vault";

const { state, tick, set } = useVault(logic, { initial: { key: 0, today: 0 } });
// set("key", input) to feed input, tick() to validate, display state.valid
```

### React: render to a canvas

`useVaultCanvas(logic, { width, height, initial, backend })` returns
`{ canvasRef, set, trap, recover }` (plus `ready`, `error`, `backendName`, and
`getStats`). Mount `<canvas ref={canvasRef} />` and a `requestAnimationFrame`
loop `tick()`s every frame and paints the draw commands the VM emits. `backend`
is `"auto"` (default) | `"webgpu"` | `"webgl"` | `"2d"`. `"auto"` tries WebGPU,
then WebGL, then 2D, and passes over a WebGPU that runs in software, without a GPU.

```jsx
import { useVaultCanvas } from "@ts2vault/runtime/react";
import logic from "./demo.ts2?vault";

const { canvasRef, set, trap, recover } = useVaultCanvas(logic, {
  width: 320, height: 180, initial: { lives: 3 },
});
// <canvas ref={canvasRef} onClick={() => set("serve", 1)} />
// {trap && <Overlay onRestart={() => recover({ lives: 3 })}>VM trap: {trap}</Overlay>}
```

### Trap recovery and observability

When the VM traps (`step-limit`, `div-by-zero`, and so on), both hooks set `trap`
to the trap name and advance no further (the canvas version stops the rAF loop).
`recover(initial?)` rebuilds a fresh VM from the same module, reseeds the state,
clears the trap, and restarts the loop.

- `classifyTrap(name)` (from `@ts2vault/runtime`) classifies a trap name into
  `{ name, code, kind, recoverable, message }`. `recoverable` tells you whether
  `recover()` is expected to help (`true` for logic traps, `false` for a corrupt
  or incompatible module).
- The `onTrap(info)` callback lets you observe traps.
- `getStats()` is a pull-based, re-render-free snapshot of
  `{ ticks, traps, lastTrap, fps }`.

For the canvas/React details and rendering backends, see the working demo
(`examples/demo-react`); for rotating keys (`keyB`/`nonce`) in practice, see
[security.en.md](security.en.md).
