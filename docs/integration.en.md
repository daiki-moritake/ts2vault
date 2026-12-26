# Testing, web workers and deployment

What you need once the first `.ts2` module works: how to test it, how to run it in a web worker, and
what your server has to allow. How to set up the plugin is in [quickstart.en.md](quickstart.en.md).

日本語: **[integration.md](integration.md)**

## Testing your `.ts2`

`?vault` imports work in [Vitest](https://vitest.dev/) without further configuration, because Vitest
reads your `vite.config.js`. The tests run the real VM and the real, obfuscated bytecode. Take this
module as an example.

```ts
// src/score.ts2
const ANSWER: i32 = 42;

let guess: i32;
let score: i32;

export function tick(): void {
  score = max(100 - abs(ANSWER - guess), 0);
}
```

**To test the logic**, no browser is needed. `VaultController` reads and writes the slots by name.

```js
// src/score.test.js
import { expect, test } from "vitest";
import { loadVm, VaultController } from "@ts2vault/runtime";
import logic from "./score.ts2?vault";

test("a guess that is off by two scores 98", async () => {
  const vault = new VaultController(await loadVm(logic.wasm), logic);
  vault.set("guess", 40);
  expect(vault.tick()).toBe("ok"); // or the name of a trap
  expect(vault.get("score")).toBe(98);
});
```

**To test a component**, use an environment with a DOM (`npm i -D jsdom`).

```jsx
// src/Grader.jsx
import { useVault } from "@ts2vault/runtime/react";
import logic from "./score.ts2?vault";

export function Grader() {
  const { ready, error, state, set, tick } = useVault(logic);
  const grade = () => {
    set("guess", 40);
    tick();
  };

  if (error) return <p>Could not load: {error.message}</p>;
  if (!ready) return <p>Loading…</p>;
  return <button onClick={grade}>Score: {state.score}</button>;
}
```

```jsx
// src/Grader.test.jsx
// @vitest-environment jsdom
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { Grader } from "./Grader.jsx";

test("the button shows the score", async () => {
  const page = document.createElement("div");
  createRoot(page).render(<Grader />);

  // The VM loads asynchronously, so wait for the button. (findByRole() of
  // Testing Library does the same.)
  const button = await vi.waitUntil(() => page.querySelector("button"));
  button.click();
  await vi.waitUntil(() => button.textContent === "Score: 98");
});
```

- Every build is obfuscated differently, and so is every test run. A test should compare results, not
  bytes or step counts.
- jsdom cannot draw, so test a component with a canvas in a real browser, for example with
  [Playwright](https://playwright.dev/).
- Svelte's `createVault` stays at "not ready" where there is no browser, as it does on a server. Test
  it in jsdom too.

## Web workers

A `?vault` module also works in a web worker, in development and in production. The plugin applies
itself to the bundles that Vite makes for workers, so `worker.plugins` in `vite.config.js` does not
need it. This goes for every supported major version of Vite, 4 to 8.

```js
// src/score.worker.js
import { loadVm, VaultController } from "@ts2vault/runtime";
import logic from "./score.ts2?vault";

const vault = loadVm(logic.wasm).then((vm) => new VaultController(vm, logic));

self.onmessage = async (event) => {
  const v = await vault;
  v.set("guess", event.data);
  const result = v.tick();
  self.postMessage(result === "ok" ? v.get("score") : `VM trap: ${result}`);
};
```

```js
// src/main.js
const worker = new Worker(new URL("./score.worker.js", import.meta.url), { type: "module" });
worker.onmessage = (event) => console.log(event.data); // 98
worker.postMessage(40);
```

- If you do list the plugin in `worker.plugins`, for example to give workers other options, your
  instance is the one that is used.
- An inline worker (`?worker&inline`) needs a `base` that is not relative. It is not loaded from a
  file, so it has no address from which a relative path to the VM could start.

## Deployment

A build puts the VM next to your scripts as a file of its own, `ts2vault_vm-<hash>.wasm`. Deploy it with
the other assets.

If your site sends a **Content-Security-Policy**, its `script-src` has to allow WebAssembly:

```text
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'
```

- `'wasm-unsafe-eval'` allows only WebAssembly. `'unsafe-eval'` is not needed, although a browser may
  suggest it; it would allow `eval()` as well.
- Without it, the VM does not load, and `error`/`onError` says so.
- The browser downloads the VM with `fetch()`. If the assets are on another host, `connect-src` has to
  list that host.
- A web worker that is loaded from a file has the policy sent with **that file**, not the policy of the
  page.
