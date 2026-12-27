# @ts2vault/vite

The Vite plugin of [ts2vault](https://github.com/daiki-moritake/ts2vault). It compiles a
`.ts2` module (a strict subset of TypeScript, with 32-bit integers and booleans) to encrypted, obfuscated bytecode
at build time, and ships the WebAssembly VM that runs it. A production
build does not contain the source.

Obfuscation raises the cost of analysis; it does not make analysis impossible. Read the
[threat model](https://github.com/daiki-moritake/ts2vault/blob/main/docs/security.en.md)
before you rely on it.

## Use

Install it with
[`@ts2vault/runtime`](https://github.com/daiki-moritake/ts2vault/tree/main/packages/runtime),
as the
[quickstart](https://github.com/daiki-moritake/ts2vault/blob/main/docs/quickstart.en.md) shows
([日本語](https://github.com/daiki-moritake/ts2vault/blob/main/docs/quickstart.md)).

```js
// vite.config.js
import { defineConfig } from "vite";
import ts2vault from "@ts2vault/vite";

export default defineConfig({ plugins: [ts2vault()] });
```

```js
import logic from "./score.ts2?vault"; // pass it to useVault() or createVault()
```

In a TypeScript app, add `/// <reference types="@ts2vault/vite/client" />` to a `.d.ts` file so
that `?vault` imports have types.

## Before a release

The VM in this package is built with a public default key, so a production build with it fails
unless you allow it. For a release, build the VM with a private `TS2VAULT_KEY_B` (this needs
Rust) and point `wasmPath` at it:
[quickstart, section 5](https://github.com/daiki-moritake/ts2vault/blob/main/docs/quickstart.en.md).

MIT
