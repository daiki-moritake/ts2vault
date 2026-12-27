# @ts2vault/compiler

The compiler of [ts2vault](https://github.com/daiki-moritake/ts2vault). It turns a `.ts2` module
(a strict subset of TypeScript, with 32-bit integers and booleans) into encrypted, obfuscated
bytecode for a WebAssembly VM, so that the logic does not ship as readable JavaScript.

With Vite, use
[`@ts2vault/vite`](https://github.com/daiki-moritake/ts2vault/tree/main/packages/vite-plugin),
which calls this package. For any other toolchain, use the command line:

```bash
npx ts2vault compile src/score.ts2 -o public/score.vault.json --copy-wasm
```

`--copy-wasm` takes the VM from an installed `@ts2vault/vite`, or from the file you name with
`--wasm`. How to load the result:
[CLI guide](https://github.com/daiki-moritake/ts2vault/blob/main/docs/cli.en.md)
([日本語](https://github.com/daiki-moritake/ts2vault/blob/main/docs/cli.md)).

- [The `.ts2` language](https://github.com/daiki-moritake/ts2vault/blob/main/docs/language.en.md),
  with the editor set-up
- [Threat model](https://github.com/daiki-moritake/ts2vault/blob/main/docs/security.en.md):
  obfuscation raises the cost of analysis; it does not make analysis impossible

MIT
