# Quickstart (by stack)

How to write the logic you want to protect in `.ts2`, put it into a web app and build the app for
production. Follow the steps from top to bottom exactly as written and you get a working app: **CI
takes the commands and the code out of this very page on every change, runs them, and checks the
result in a browser.**

For the ideas and the big picture, see [concepts.en.md](concepts.en.md).

日本語版: **[quickstart.md](quickstart.md)**

## Supported stacks

`@ts2vault/vite` is a **Vite plugin**. It fits any stack that builds with Vite.

| Stack | What you use |
| --- | --- |
| **React + Vite** | `useVault` / `useVaultCanvas` from `@ts2vault/runtime/react` (the main part of this page) |
| **Vue + Vite** | `useVault` / `useVaultCanvas` from `@ts2vault/runtime/vue` ([below](#vue)) |
| **Svelte + Vite / SvelteKit** | `createVault` / `vaultCanvas` from `@ts2vault/runtime/svelte` ([below](#svelte)) |
| **No framework** / anything else on Vite | `loadVm` + `VaultController` from `@ts2vault/runtime` ([below](#no-framework-typescript)) |
| **Next.js (default) / webpack and others** | The plugin does not work there. Write the artifact with the CLI and load it → [cli.en.md](cli.en.md) |

## 0. What you need

- **Node.js 20.19 or newer, or 22.12 or newer** (that is what Vite 8 asks for, which the app below
  uses; ts2vault itself works with Node.js 20 and Vite 4 or newer)
- **Git**, and a terminal with bash or zsh (on Windows: Git Bash or WSL)
- **Rust** — whether you need it depends on what you do.

| What you do | Rust |
| --- | --- |
| Try the [playground](https://daiki-moritake.github.io/ts2vault/) | not needed |
| Install from tarballs somebody else made, and run the dev server ([below](#try-it-without-rust)) | not needed |
| Clone the repository and install from it (methods A and B below) | **needed** (you build the VM) |
| Build the VM with your own key, for production ([5](#5-build-for-production)) | **needed** (the key goes in when the VM is built) |
| Build your app again with that VM | not needed (the VM file and the key are enough) |

Install Rust with [rustup](https://rustup.rs/). The target it needs (`wasm32-unknown-unknown`) is
added automatically, because the repository's `rust-toolchain.toml` asks for it.

## 1. Install

> ⚠️ **The packages are not on npm yet**, so `npm install @ts2vault/vite` does not work. Use one of
> the two methods below.

| Package | What it does |
| --- | --- |
| `@ts2vault/vite` | The Vite plugin: turns `.ts2` into encrypted bytecode at build time, and serves the VM's wasm |
| `@ts2vault/compiler` | The compiler the plugin uses, and the CLI |
| `@ts2vault/runtime` | Runs the VM in the browser, with bindings for React, Vue and Svelte |

**Always use the same version of all three.** When you update, install all three again.

### Method A — pack tarballs and install them (recommended)

Your app lives **outside** the ts2vault repository. First, get the repository and pack the three
packages into tarballs.

<!-- smoke: pack -->
```bash
git clone https://github.com/daiki-moritake/ts2vault.git
cd ts2vault
npm install
npm run build:vm                # build the VM (needs Rust)
mkdir -p ../ts2vault-pkgs
npm pack -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite --pack-destination ../ts2vault-pkgs
cd ..
```

Then add them to your app. You need all three. (If npm asks whether to install `create-vite`, answer
`y`.)

<!-- smoke: app-react -->
```bash
npm create vite@9 my-app -- --template react --no-interactive
cd my-app
npm install -D ../ts2vault-pkgs/ts2vault-compiler-*.tgz ../ts2vault-pkgs/ts2vault-vite-*.tgz
npm install ../ts2vault-pkgs/ts2vault-runtime-*.tgz
```

For a Vite app you already have, run only the last two lines, in its folder (adjust the path to the
tarballs).

### Method B — put the app inside the repository

The app joins ts2vault's npm workspace. This suits you when you also want to change ts2vault itself.

<!-- smoke: app-workspace -->
```bash
git clone https://github.com/daiki-moritake/ts2vault.git
cd ts2vault
npm create vite@9 examples/my-app -- --template react --no-interactive
npm install                     # also makes the three ts2vault packages available to the app
npm run build:vm                # build the VM (needs Rust)
cd examples/my-app
```

### Try it without Rust

- The **[playground](https://daiki-moritake.github.io/ts2vault/)** needs no installation at all.
- If [Releases](https://github.com/daiki-moritake/ts2vault/releases) lists a published release, the
  three tarballs are attached to it. Download them into a folder named `ts2vault-pkgs` and start at
  "Then add them to your app" in method A. You need no Rust to get as far as the dev server
  (step 4). The production build in step 5 does need Rust, and a copy of the repository; it says how
  to get the matching one.

## 2. Write the logic to protect in `.ts2`

`.ts2` is a subset of TypeScript. A `let x: i32;` at the top level is a **state slot**, which the
outside can read and write. `tick()` is **one run** of the logic. [language.en.md](language.en.md)
lists what you can write.

<!-- smoke: score -->
```ts
// src/logic/score.ts2
const ANSWER: i32 = 3776; // the answer; do not write it anywhere else

let guess: i32; // input: written by the app
let score: i32; // output: read by the app

function grade(g: i32): i32 {
  return g === ANSWER ? 100 : max(90 - abs(ANSWER - g), 0);
}

export function tick(): void {
  score = grade(guess);
}
```

> **Put a value you want to hide in a `const` inside the `.ts2` file.** A state slot is not a
> secret: whatever your app's JS writes into one (through `initial` or `set()`) stays in the bundle
> as plain text. Also, anybody can call `tick()` as often as they like, so an answer can be found by
> trying. Do official grading and limits on attempts on a server.

Anything outside the subset, such as a decimal number or a string, is a build error that names the
line and the column. To get completion for `.ts2` in your editor, set it up as described in
[language.en.md](language.en.md#editor-completion-setup).

## 3. Turn on the Vite plugin

<!-- smoke: config-react -->
```js
// vite.config.js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [
    react(),
    ts2vault({
      // For production: when a key is given, use the VM built with that key (step 5)
      wasmPath: process.env.TS2VAULT_KEY_B && "vendor/ts2vault_vm.wasm",
    }),
  ],
});
```

**With method B**, use the following instead. The plugin finds the repository's VM by itself, so
`wasmPath` is not needed, but `dedupe` is: the repository also contains another React for its demos,
and without this line two copies of React get loaded. The build then succeeds and the page stays
blank. (For Vue, write `dedupe: ["vue"]`.)

<!-- smoke: config-workspace -->
```js
// vite.config.js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [react(), ts2vault()],
  resolve: { dedupe: ["react", "react-dom"] },
});
```

You can now import a `.ts2` file by adding `?vault`. The `logic` you get holds the encrypted
bytecode, the seed that decrypts it, the table of slot names and the location of the VM's wasm. A
production build does not contain the `.ts2` source code (the dev server sends source lines, to show
errors).

## 4. Use it in React

| Hook | For | `tick()` |
| --- | --- | --- |
| `useVault` | Calculations whose result you show: grading, checks, prices | you call it |
| `useVaultCanvas` | Things you draw on a `<canvas>`: games, physics | called on every frame |

### 4-a. `useVault` — hide a calculation

`set` the slots, call `tick()`, and read the result from `state`.

<!-- smoke: quiz-react -->
```jsx
// src/App.jsx
import { useState } from "react";
import { useVault } from "@ts2vault/runtime/react";
import logic from "./logic/score.ts2?vault";

export default function App() {
  const { ready, error, trap, state, set, tick } = useVault(logic, {
    onTrap: (info) => console.warn("[ts2vault] trap:", info.name, info.message),
  });
  const [guess, setGuess] = useState("");

  if (error) return <p>Could not load: {error.message}</p>;
  if (!ready) return <p>Loading…</p>;

  const grade = (event) => {
    event.preventDefault();
    set("guess", Number(guess)); // write a slot
    tick(); // run the VM once
  };

  return (
    <form onSubmit={grade}>
      <label>
        How high is Mount Fuji, in metres?
        <input type="number" value={guess} onChange={(e) => setGuess(e.target.value)} required />
      </label>
      <button>Grade</button>
      <p role="status">Score: {state.score}</p>
      {trap && <p>VM trap: {trap}</p>}
    </form>
  );
}
```

Start the dev server and open the URL it prints (such as `http://localhost:5173/`). `3776` scores
100, and `3770` scores 84.

<!-- smoke: dev -->
```bash
npm run dev
```

It warns that the key is still the public default. That is fine during development.

### 4-b. `useVaultCanvas` — draw on a canvas

Give `canvasRef` to a `<canvas>`. `tick()` then runs on every frame, and what the `.ts2` draws with
`clear` / `rect` / `number` appears on it. This example is a game in which you move a paddle with the
mouse to keep a ball in play.

<!-- smoke: game -->
```ts
// src/logic/game.ts2
const W: i32 = 320;
const H: i32 = 180;
const BALL: i32 = 8;
const PADDLE: i32 = 48;

let paddleX: i32; // input: left edge of the paddle
let lives: i32; // lives left; the app sets it at the start
let score: i32;
let x: i32;
let y: i32;
let dx: i32;
let dy: i32;

export function tick(): void {
  if (dx === 0) {
    dx = 2;
    dy = 2;
  }
  if (lives > 0) {
    x += dx;
    y += dy;
    if (x <= 0 || x >= W - BALL) dx = -dx;
    if (y <= 0) dy = 2;
    if (dy > 0 && y >= H - 16 && x + BALL > paddleX && x < paddleX + PADDLE) {
      dy = -2;
      score++;
    } else if (y > H) {
      lives--;
      y = 0;
    }
  }
  clear(0x101820ff);
  rect(x, y, BALL, BALL, 0xffffffff);
  rect(paddleX, H - 8, PADDLE, 4, 0x66ccffff);
  number(8, 8, score, 0xffffffff);
}
```

<!-- smoke: game-react -->
```jsx
// src/App.jsx
import { useVaultCanvas } from "@ts2vault/runtime/react";
import logic from "./logic/game.ts2?vault";

const W = 320;
const H = 180;

export default function App() {
  const { ready, error, trap, canvasRef, set, recover } = useVaultCanvas(logic, {
    width: W,
    height: H,
    initial: { lives: 3 },
  });

  if (error) return <p>Could not load: {error.message}</p>;

  return (
    <div>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label="A game in which you bounce a ball off a paddle"
        style={{ width: W, height: H }}
        onPointerMove={(e) => set("paddleX", e.nativeEvent.offsetX - 24)}
      />
      <p role="status">{trap ? `Stopped (${trap})` : ""}</p>
      <button onClick={() => recover({ lives: 3 })} disabled={!ready}>
        Restart
      </button>
    </div>
  );
}
```

It draws with WebGPU, WebGL2 or Canvas 2D, whichever it finds first in that order (you can also
choose, for example `backend: "2d"`). For an example with the keyboard, see the demo's
[examples/demo-react/src/App.jsx](../examples/demo-react/src/App.jsx).

> **A screen reader cannot see what is on a canvas.** Only pixels are drawn, and nothing is left in
> the DOM. As in the example above, always add `role="img"` and an `aria-label` that says what the
> picture is. We also recommend showing the values a player needs, such as the score and the lives
> left, as text: read them now and then with `module.current?.get("score")` (`module` is returned by
> `useVaultCanvas`) and put them in an element with `role="status"`. The value then appears in the
> DOM, but it was already visible on the canvas, so nothing hidden leaks. Do not write out a value
> that the canvas does not show.

### What the hooks return

- `useVault` → `{ ready, error, trap, state, tick, set, recover, getStats }`
- `useVaultCanvas` → `{ ready, error, trap, backendName, canvasRef, module, tick, set, recover, getStats }`

Both accept `initial` (starting values for the slots), `onTrap` and `onError`. A trap means that the
VM stopped safely, for example because of a division by zero or an endless loop. `recover(initial?)`
builds a new VM and starts again.

## 5. Build for production

As it stands, `npm run build` **fails**. The VM that comes with the package was built with the public
default key, so anybody could decrypt your module. Before you publish, **build a VM with a key of
your own**.

**If you installed the tarballs of a release**, you do not have the ts2vault repository yet. Install
Rust, and run this once in the folder of your app. It gets the source of the version you installed. (A
clone of `main` may hold a VM that is newer than your packages.)

<!-- smoke: get-source -->
```bash
git clone --branch "v$(node -p 'require("@ts2vault/vite/package.json").version')" \
  https://github.com/daiki-moritake/ts2vault.git ../ts2vault
```

From here on, the steps are the same for everybody who used method A.

<!-- smoke: release -->
```bash
export TS2VAULT_KEY_B=$(node -p '"0x" + require("crypto").randomBytes(4).toString("hex")')
echo "$TS2VAULT_KEY_B"          # store this value the way you store a password

(cd ../ts2vault && npm run build:vm)
mkdir -p vendor
cp ../ts2vault/crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm vendor/

npm run build
```

When `dist/` is there, check it on your machine.

<!-- smoke: preview -->
```bash
npm run preview
```

**With method B**, you only rebuild the VM.

<!-- smoke: release-workspace -->
```bash
export TS2VAULT_KEY_B=$(node -p '"0x" + require("crypto").randomBytes(4).toString("hex")')
echo "$TS2VAULT_KEY_B"          # store this value the way you store a password

(cd ../.. && npm run build:vm)
npm run build
```

With method B the dev server uses the same VM. To go back to development in a terminal where the key is
not set, first build the VM with the default key again. Without that, `npm run dev` stops because the
keys do not match.

<!-- smoke: dev-workspace -->
```bash
unset TS2VAULT_KEY_B
(cd ../.. && npm run build:vm)
npm run dev
```

- **Build the VM and the app with the same key.** If the two differ, `vite build` stops before it
  produces an app that does not work. As long as you keep the same VM, setting the same key and
  running `npm run build` is all you do from now on.
- **When you update the packages, build the VM again too.** In `../ts2vault`, run `git fetch --tags`
  and switch to the version you installed, as in `git checkout v0.2.0`. Then build the VM and copy it
  to `vendor/` with the steps above. The key can stay the same.
- Pass the key as an **environment variable** of the shell or of CI. The plugin does not read it from
  a `.env` file.
- You can commit `vendor/ts2vault_vm.wasm` to your app's repository, because it is served to browsers
  anyway. Your app's CI then needs no Rust. Do not commit the key itself; keep it in a CI secret.
- Before you pack the tarballs again, run `unset TS2VAULT_KEY_B` and `npm run build:vm`. Packing
  refuses a VM that was built with a key of your own, and one that is older than the Rust sources.
- Only if you want to build with the default key, for example for a demo you do not publish, pass
  `ts2vault({ allowDefaultKeyB: true })`. You then need no Rust, and you lose the protection of the
  split key.

[security.en.md](security.en.md) explains what the key does and does not protect.

## Other stacks

Steps 1 (install), 2 (`.ts2`) and 5 (production build) are the same for every stack. Only creating
the app, `vite.config.js` and the code of the page differ. The steps below continue from the tarballs
of method A.

### Vue

<!-- smoke: app-vue -->
```bash
npm create vite@9 my-vue-app -- --template vue --no-interactive
cd my-vue-app
npm install -D ../ts2vault-pkgs/ts2vault-compiler-*.tgz ../ts2vault-pkgs/ts2vault-vite-*.tgz
npm install ../ts2vault-pkgs/ts2vault-runtime-*.tgz
```

<!-- smoke: config-vue -->
```js
// vite.config.js
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [
    vue(),
    ts2vault({ wasmPath: process.env.TS2VAULT_KEY_B && "vendor/ts2vault_vm.wasm" }),
  ],
});
```

The `ready` / `error` / `trap` / `state` you get are Vue refs. Use them as they are in the template,
and as `state.value` in the script.

<!-- smoke: quiz-vue -->
```vue
<!-- src/App.vue -->
<script setup>
import { ref } from "vue";
import { useVault } from "@ts2vault/runtime/vue";
import logic from "./logic/score.ts2?vault";

const { ready, error, state, set, tick } = useVault(logic);
const guess = ref("");

function grade() {
  set("guess", Number(guess.value));
  tick();
}
</script>

<template>
  <p v-if="error">Could not load: {{ error.message }}</p>
  <p v-else-if="!ready">Loading…</p>
  <form v-else @submit.prevent="grade">
    <label>How high is Mount Fuji, in metres? <input v-model="guess" type="number" required /></label>
    <button>Grade</button>
    <p role="status">Score: {{ state.score }}</p>
  </form>
</template>
```

To draw on a canvas, use `useVaultCanvas` (`game.ts2` is the one from
[4-b](#4-b-usevaultcanvas--draw-on-a-canvas)).

<!-- smoke: game-vue -->
```vue
<!-- src/App.vue -->
<script setup>
import { useVaultCanvas } from "@ts2vault/runtime/vue";
import logic from "./logic/game.ts2?vault";

const { ready, trap, canvasRef, set, recover } = useVaultCanvas(logic, {
  width: 320,
  height: 180,
  initial: { lives: 3 },
});
</script>

<template>
  <canvas
    ref="canvasRef"
    role="img"
    aria-label="A game in which you bounce a ball off a paddle"
    style="width: 320px; height: 180px"
    @pointermove="(e) => set('paddleX', e.offsetX - 24)"
  />
  <p role="status">{{ trap ? `Stopped (${trap})` : "" }}</p>
  <button :disabled="!ready" @click="recover({ lives: 3 })">Restart</button>
</template>
```

A working demo: [examples/demo-vue](../examples/demo-vue)

### Svelte

<!-- smoke: app-svelte -->
```bash
npm create vite@9 my-svelte-app -- --template svelte --no-interactive
cd my-svelte-app
npm install -D ../ts2vault-pkgs/ts2vault-compiler-*.tgz ../ts2vault-pkgs/ts2vault-vite-*.tgz
npm install ../ts2vault-pkgs/ts2vault-runtime-*.tgz
```

<!-- smoke: config-svelte -->
```js
// vite.config.js
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [
    svelte(),
    ts2vault({ wasmPath: process.env.TS2VAULT_KEY_B && "vendor/ts2vault_vm.wasm" }),
  ],
});
```

`createVault` returns a store. Read `{ ready, error, trap, state }` through `$vault`, and drive it with
`vault.set()` and `vault.tick()`.

<!-- smoke: quiz-svelte -->
```svelte
<!-- src/App.svelte -->
<script>
  import { createVault } from "@ts2vault/runtime/svelte";
  import logic from "./logic/score.ts2?vault";

  const vault = createVault(logic);
  let guess = $state();

  function grade(event) {
    event.preventDefault();
    vault.set("guess", guess);
    vault.tick();
  }
</script>

{#if $vault.error}
  <p>Could not load: {$vault.error.message}</p>
{:else if !$vault.ready}
  <p>Loading…</p>
{:else}
  <form onsubmit={grade}>
    <label>How high is Mount Fuji, in metres? <input type="number" bind:value={guess} required /></label>
    <button>Grade</button>
    <p role="status">Score: {$vault.state.score}</p>
  </form>
{/if}
```

To draw on a canvas, use the `vaultCanvas` action. An action cannot return a value, so you receive
`set`, `recover` and the rest through `onReady`. The `svelte-ignore` line is there because Svelte
warns about `role="img"` on a canvas, although HTML allows it.

<!-- smoke: game-svelte -->
```svelte
<!-- src/App.svelte -->
<script>
  import { fromAction } from "svelte/attachments";
  import { vaultCanvas } from "@ts2vault/runtime/svelte";
  import logic from "./logic/game.ts2?vault";

  let game = $state();
  let trap = $state("");
  const params = {
    logic,
    width: 320,
    height: 180,
    initial: { lives: 3 },
    onReady: (handle) => (game = handle),
    onTrap: (info) => (trap = info.name),
  };

  function restart() {
    trap = "";
    game.recover({ lives: 3 });
  }
</script>

<!-- svelte-ignore a11y_no_interactive_element_to_noninteractive_role -->
<canvas
  {@attach fromAction(vaultCanvas, () => params)}
  role="img"
  aria-label="A game in which you bounce a ball off a paddle"
  style="width: 320px; height: 180px"
  onpointermove={(e) => game?.set("paddleX", e.offsetX - 24)}
></canvas>
<p role="status">{trap ? `Stopped (${trap})` : ""}</p>
<button onclick={restart} disabled={!game}>Restart</button>
```

The examples use Svelte 5 syntax. With Svelte 3 or 4, write `let guess;` instead of
`let guess = $state();`, `on:submit` instead of `onsubmit`, and `use:vaultCanvas={params}` instead of
the line with `@attach`. The binding itself works the same in all three.

In SvelteKit the VM runs only in the browser: while the server renders the page, `createVault` stays
at `ready: false`.

A working demo: [examples/demo-svelte](../examples/demo-svelte)

### No framework (TypeScript)

<!-- smoke: app-vanilla -->
```bash
npm create vite@9 my-ts-app -- --template vanilla-ts --no-interactive
cd my-ts-app
npm install -D ../ts2vault-pkgs/ts2vault-compiler-*.tgz ../ts2vault-pkgs/ts2vault-vite-*.tgz
npm install ../ts2vault-pkgs/ts2vault-runtime-*.tgz
```

<!-- smoke: config-vanilla -->
```js
// vite.config.js
import { defineConfig } from "vite";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [ts2vault({ wasmPath: process.env.TS2VAULT_KEY_B && "vendor/ts2vault_vm.wasm" })],
});
```

**In a TypeScript app, add the following file. It gives `?vault` imports their types.** The same goes
for React, Vue and Svelte.

<!-- smoke: types -->
```ts
// src/ts2vault.d.ts
/// <reference types="@ts2vault/vite/client" />
```

<!-- smoke: quiz-vanilla -->
```ts
// src/main.ts
import { loadVm, VaultController } from "@ts2vault/runtime";
import logic from "./logic/score.ts2?vault";

document.querySelector("#app")!.innerHTML = `
  <form>
    <label>How high is Mount Fuji, in metres? <input type="number" required></label>
    <button>Grade</button>
    <p role="status"></p>
  </form>`;
const form = document.querySelector("form")!;
const input = document.querySelector("input")!;
const status = document.querySelector("[role=status]")!;

async function start() {
  const vm = await loadVm(logic.wasm);
  const quiz = new VaultController(vm, logic);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    quiz.set("guess", Number(input.value));
    const result = quiz.tick(); // "ok", or the name of a trap
    status.textContent = result === "ok" ? `Score: ${quiz.get("score")}` : `trap: ${result}`;
  });
}

start().catch((error) => {
  status.textContent = `Could not load: ${error.message}`;
});
```

**Call `loadVm()` once for every `.ts2` module.** One VM holds one module. Loading the same wasm again
does not download it again.

Below `VaultController` there is the lower-level `VaultModule`. The functions that draw on a canvas are
in `@ts2vault/runtime/canvas` and `@ts2vault/runtime/backends`.

## Read next

- [examples/recipes/](../examples/recipes/README.en.md) — seven practical examples that are not games (licence
  check, grading, rate limiting, fixed-point numbers, passphrase, prices, A/B assignment), each with a
  script that verifies it.
- [getting-started.en.md](getting-started.en.md) — the plugin's options, and recovering from a trap
- [integration.en.md](integration.en.md) — testing with Vitest, web workers, and server settings such as CSP
- [language.en.md](language.en.md) — the `.ts2` language
- [security.en.md](security.en.md) — what is protected, what is not, and how to handle the key
