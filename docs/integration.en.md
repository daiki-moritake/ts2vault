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
