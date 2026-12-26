# @ts2vault/runtime

The browser side of [ts2vault](https://github.com/daiki-moritake/ts2vault). It loads the
WebAssembly VM, runs a compiled `.ts2` module in it, and connects the module's state to your
page: with bindings for React, Vue and Svelte, or with a small API that needs no framework.

| Import | Contents |
| --- | --- |
| `@ts2vault/runtime` | `loadVm`, `VaultModule`, `VaultController`, `classifyTrap` |
| `@ts2vault/runtime/react` | `useVault`, `useVaultCanvas` |
| `@ts2vault/runtime/vue` | `useVault`, `useVaultCanvas` |
| `@ts2vault/runtime/svelte` | `createVault`, `vaultCanvas` |
| `@ts2vault/runtime/canvas`, `/backends` | canvas renderers (WebGPU, WebGL2, 2D) |

## Use

The module comes from
[`@ts2vault/vite`](https://github.com/daiki-moritake/ts2vault/tree/main/packages/vite-plugin),
or from the `ts2vault compile` command of
[`@ts2vault/compiler`](https://github.com/daiki-moritake/ts2vault/tree/main/packages/compiler).

```js
import { loadVm, VaultController } from "@ts2vault/runtime";
import logic from "./score.ts2?vault";

const vm = await loadVm(logic.wasm); // one loadVm() per module
const score = new VaultController(vm, logic);
score.set("guess", 3770);
score.tick();
console.log(score.get("score"));
```

How to install it, and the same with a framework:
[quickstart](https://github.com/daiki-moritake/ts2vault/blob/main/docs/quickstart.en.md)
([日本語](https://github.com/daiki-moritake/ts2vault/blob/main/docs/quickstart.md)).

MIT
