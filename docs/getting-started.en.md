# Getting started with ts2vault

日本語: **[getting-started.md](getting-started.md)**

This page explains, with small examples, how to write `.ts2`, how to read a build error, how to
configure the plugin, how to use the runtime, and how to recover when the VM stops.

**The steps from nothing to a working app are in [quickstart.en.md](quickstart.en.md).** The packages
are not on npm yet, so look there for how to install them too. It also has a table of when you need
Rust.

## A minimal example

Put only the calculation you want to protect in a `.ts2` file. A `let x: i32;` at the top level is a
**state slot**, a value the outside can `set` and `get`. `tick()` is **one run** of the logic. This
example calculates a price and hides from which amount there is a discount, and how much.

```ts
// src/logic/price.ts2
const THRESHOLD: i32 = 12000; // the discount starts here (in yen)
const PERCENT_OFF: i32 = 8;

let subtotal: i32; // input, in yen
let total: i32; // output: the price after the discount

export function tick(): void {
  total = subtotal;
  if (subtotal >= THRESHOLD) total -= Math.floor(subtotal * PERCENT_OFF / 100);
}
```

- **Put a value you want to hide in a `const`.** A state slot is not a secret, because the app's JS
  can read and write it.
- **Every value is a 32-bit integer (`i32`) or a `boolean`.** There are no decimals, strings or objects.
  Count money in its smallest unit, such as yen or cents, and write a percentage as
  `Math.floor(x * 8 / 100)`, or with `Math.round()` to round to the nearest. The product may exceed 32
  bits before it is divided ([details](language.en.md#math)).
- **You can hide the formula and its constants, not the result.** Somebody who tries many amounts and
  compares the results can work out where the discount starts. Decide what a customer really pays on
  a server.

[language.en.md](language.en.md) lists the syntax you can use, and [concepts.en.md](concepts.en.md)
says what ts2vault is good for. For completion in your editor, set it up as described in
[language.en.md](language.en.md#editor-completion-setup).

## Build errors

Anything outside the subset stops the build, and the message gives the **line and column** and points
at the spot with `^`. If you write the discount above as `subtotal * 0.08`, for example, you get:

```text
ts2vault: only integer literals are allowed (no floats); write `* 0.08` as `* 8 / 100`, inside Math.round() (line 10:50)

10 |   if (subtotal >= THRESHOLD) total -= subtotal * 0.08;
                                                      ^
```

Vite's dev server shows the same message on top of the page, and a click opens the file at that spot.
Saving a `.ts2` file compiles it again automatically.

## Configuring the Vite plugin

With the plugin in `vite.config.js`, you can write `import logic from "./logic/price.ts2?vault"`.
`logic` holds the encrypted bytecode, the seed that decrypts it, the table of slot names and the
location of the VM's wasm, and you hand it to the runtime as it is. A production build
does not contain the `.ts2` source code (the dev server sends source lines, to show errors).

```js
// vite.config.js
import { defineConfig } from "vite";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [
    ts2vault({
      // For production: when a key is given, use the VM built with that key
      wasmPath: process.env.TS2VAULT_KEY_B && "vendor/ts2vault_vm.wasm",
    }),
  ],
});
```

**A production build (`vite build`) needs a key of your own.** Set it in the environment variable
`TS2VAULT_KEY_B`, and point `wasmPath` at a VM that was built with the same key. While the key is
still the public default, the build fails. The steps are in
[quickstart.en.md, section 5](quickstart.en.md#5-build-for-production).

All options can be left out.

| Option | Default | Meaning |
| --- | --- | --- |
| `wasmPath` | — | the VM wasm file to use (relative to the project root) |
| `keyB` | the environment variable `TS2VAULT_KEY_B`, else the public default | the key in the VM. Passing it in the environment is safer, because a config file gets committed |
| `allowDefaultKeyB` | `false` | `true` allows a production build with the public default key, for a demo or CI |
| `nonce` | the environment variable `TS2VAULT_NONCE`, else `0` | a value that changes the key for each release (see [security.en.md](security.en.md)) |
| `rotateSeed` | `false` | `true` records the seeds of the build in a ledger, so that you can reproduce the same bytes later. The seeds are random for every build either way |
| `manifest` | `ts2vault-build-manifest.json` | where the ledger goes. Do not put it in a public folder |
| `report` | `false` | `true` writes a summary of the obfuscation that was applied (the protection report) |
| `reportFile` | `ts2vault-protection-report.json` | where the protection report goes |
| `srcMap` | `true` in dev, `false` in a production build | whether to emit the table that turns a trap into a `.ts2` line. Read [security.en.md, section 7](security.en.md#7-limits-stated-honestly) before you set it to `true` for production: the table helps an analyst |
| `profile` | `"balanced"` | a protection-strength preset: `"none"` (encryption + opcode permutation only), `"light"` (lighter and faster), `"balanced"` (the default — identical bytes to a build that names no profile), `"max"` (heavier). The individual dials below override it |
| `overrides` | `[]` | an array that applies a different preset or dials per file. Each entry is `{ include?, exclude?, profile?, ...dials }`, where `include`/`exclude` are Vite `createFilter` patterns (glob or RegExp) matched against the absolute `.ts2` path. The **first** matching entry wins. So a sensitive core can be `"max"` while the rest stays `"light"` (the honest "role-based VM") |
| `flatten` | `true` | `false` turns control-flow flattening off (for debugging; the protection gets weaker) |
| `weaveRate`, `fuseRate` | `1/16`, `1/2` | the shares of dummy ops and of fused arithmetic. Lower ones give a smaller module and a faster `tick()`, with less obfuscation ([measurements](design/deobf-cost-metric.en.md#2-what-decides-the-amount-and-what-it-costs)) |
| `wasm` | `"plain"` | `"obfuscated"` uses the VM from the obfuscated build (needs Docker, see [tools/README.md](../tools/README.md)) |

In a TypeScript app, add this one file, which gives `?vault` imports their types.

```ts
// src/ts2vault.d.ts
/// <reference types="@ts2vault/vite/client" />
```

## Using the runtime

There are bindings for React, Vue and Svelte. [quickstart.en.md](quickstart.en.md#4-use-it-in-react)
explains them, with code that runs as it is. Without a framework, in a web worker or in a test, use
`VaultController` directly.

```js
// src/main.js
import { loadVm, VaultController } from "@ts2vault/runtime";
import logic from "./logic/price.ts2?vault";

async function totalOf(subtotal) {
  const vm = await loadVm(logic.wasm);
  const price = new VaultController(vm, logic);

  price.set("subtotal", subtotal); // write a slot
  const result = price.tick(); // run once; returns "ok" or the name of a trap
  if (result !== "ok") throw new Error(`VM trap: ${result}`);
  return price.get("total"); // read a slot
}

totalOf(15000).then((total) => console.log(total)); // 13800
```

- `loadVm()` returns an empty VM. `VaultController` puts the module into it.
- **One VM holds one module**, so call `loadVm()` once for every `.ts2` module. The same wasm is
  downloaded only once.
- If you calculate often, create one `VaultController` and keep using it.

## When the VM stops (traps)

On a division by zero, a loop that does not end, an array index out of range and the like, the VM
stops safely. This is called a **trap**. `tick()` then returns a name such as `"div-by-zero"` or
`"step-limit"` instead of `"ok"`, and the logic does not advance any more. Your app's JS is not
affected.

- **Recover**: `recover(initial?)` replaces the VM with a new one for the same module and sets the
  slots to `initial` (or, without an argument, to the `initial` you passed at the start). A canvas
  loop starts running again.
- **Show it**: in React, Vue and Svelte, `trap` holds the name.
  [quickstart.en.md, 4-b](quickstart.en.md#4-b-usevaultcanvas--draw-on-a-canvas) has an example with
  a "Restart" button.
- **Log it**: `onTrap(info)` receives the name, a description, `recoverable` and the position in the
  code (`pc`). On the dev server it also has the line and column in the `.ts2` file; in a production
  build only with `srcMap: true`. If `recoverable` is `false`, the module is damaged or does not match
  the VM, and `recover()` will not help.
- **Count it**: `getStats()` returns
  `{ ticks, traps, lastTrap, fps, lastSteps, peakSteps, stepLimit }`. Calling it does not cause a
  re-render. `lastSteps` and `peakSteps` are the instructions of the last and of the heaviest tick;
  a tick that goes past `stepLimit` stops with `"step-limit"`.

## Read next

- [security.en.md](security.en.md) — what is protected, what is not, and how to handle the key
- [cli.en.md](cli.en.md) — building without Vite (Next.js, webpack and others)
- [examples/recipes/](../examples/recipes/README.en.md) — examples you can use as they are
