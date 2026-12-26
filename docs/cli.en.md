# CLI — `ts2vault compile`

> 日本語版: [cli.md](cli.md)

The Vite plugin works only with Vite. For anything else, such as Next.js, webpack, esbuild, a plain
`<script>` or a server, use the CLI. It compiles a `.ts2` file to an **artifact** (one JSON file),
which you serve together with the VM's wasm. The encryption and the obfuscation are the same as in
what the plugin emits.

## Preparation

The CLI is part of `@ts2vault/compiler`, and `@ts2vault/runtime` runs the result. Make the tarballs as
in [quickstart.en.md, method A](quickstart.en.md#method-a--pack-tarballs-and-install-them-recommended),
and run this in the folder of your app.

<!-- smoke: cli-install -->
```bash
npm install ../ts2vault-pkgs/ts2vault-compiler-*.tgz ../ts2vault-pkgs/ts2vault-runtime-*.tgz
```

**Do not install the compiler with `-D` if a server reads the artifact.** The code that reads it
imports `@ts2vault/compiler/artifact` when it runs, and an install for production
(`npm ci --omit=dev`) leaves development dependencies out. If only the bundle for the browser reads
it, `-D` is fine for the compiler.

Compiling alone needs no Rust. The VM's wasm, which you serve with it, comes from `npm run build:vm`
in the `ts2vault` repository, and that does need Rust.

## Usage

As an example, take logic that only adds two numbers.

<!-- smoke: cli-logic -->
```ts
// src/logic.ts2
let a: i32;
let b: i32;
let sum: i32;

export function tick(): void {
  sum = a + b;
}
```

Build the VM, compile the logic, and copy the VM's wasm next to the artifact. `public/` is created if
it does not exist.

<!-- smoke: cli-compile -->
```bash
VM=../ts2vault/crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm
(cd ../ts2vault && npm run build:vm)
npx ts2vault compile src/logic.ts2 -o public/logic.vault.json --copy-wasm --wasm "$VM"
```

**Serve these two files together and they work as they are.** Once the VM is built, you can skip that
line until you change the key. Before copying, the CLI checks that this VM can open the module, so a pair
with different keys is an error here. In an app that also has `@ts2vault/vite` installed, and inside the
ts2vault repository, you can leave `--wasm` out.

**For production, use a key of your own.** Build both the VM and the module with the same key. With
`--require-key-b`, the command fails if you forgot to set one.

<!-- smoke: cli-release -->
```bash
export TS2VAULT_KEY_B=$(node -p '"0x" + require("crypto").randomBytes(4).toString("hex")')
echo "$TS2VAULT_KEY_B"          # store this value the way you store a password

VM=../ts2vault/crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm
(cd ../ts2vault && npm run build:vm)
npx ts2vault compile src/logic.ts2 -o public/logic.vault.json --copy-wasm --wasm "$VM" --require-key-b
```

These are the main options. For all of them, run `npx ts2vault compile --help`.

| Option | Meaning |
| --- | --- |
| `-o, --out <file>` | where the artifact goes (default: `<input path>.vault.json`). Creates the folder if needed |
| `--copy-wasm` | copy the VM's wasm next to the artifact. It is an error if that VM cannot open the module |
| `--wasm <file>` | the VM's wasm to use. Without it, the CLI looks in an installed `@ts2vault/vite` and then in the build output of the ts2vault repository |
| `--key-b <n>` | the split key; must be the value built into the VM. The environment variable `TS2VAULT_KEY_B` is safer, because it does not end up in your shell history |
| `--require-key-b` | fail if the key is still the public default |
| `--seed <n>` | produce the same bytes every time. **For tests only** (see below) |
| `--no-flatten` | turn control-flow flattening off: a smaller module with weaker protection |
| `--pretty` | format the JSON for reading |

> **Do not use `--seed` for a production build.** Without it, the random numbers of the obfuscation
> are different every time. With it, all of them are calculated from that one value. The value is
> written into the artifact, so anybody can then calculate the random numbers that would otherwise
> not be published.

## Running it

Read the artifact with `deserializeArtifact` from `@ts2vault/compiler/artifact`. That entry point does
not contain the compiler, so your app's bundle stays small.

<!-- smoke: cli-browser -->
```js
import { deserializeArtifact } from "@ts2vault/compiler/artifact";
import { loadVm, VaultController } from "@ts2vault/runtime";

// 1. Fetch the artifact
const url = new URL("/logic.vault.json", location.href);
const logic = deserializeArtifact(await (await fetch(url)).json());

// 2. Load the VM's wasm, which is next to it
const vm = await loadVm(new URL(logic.wasm, url));

// 3. Write the slots, run, and read the result
const ctrl = new VaultController(vm, logic, {
  onTrap: (info) => console.warn("trap", info),
});
ctrl.set("a", 6).set("b", 7);
ctrl.tick();
console.log(ctrl.get("sum")); // 13
```

On a server, or anywhere in Node.js, read the files instead. This is also a way to check on your
machine that the build is right.

<!-- smoke: cli-node -->
```js
// check.mjs
import { readFile } from "node:fs/promises";
import { deserializeArtifact } from "@ts2vault/compiler/artifact";
import { loadVm, VaultController } from "@ts2vault/runtime";

const logic = deserializeArtifact(await readFile("public/logic.vault.json", "utf8"));
const vm = await loadVm(await readFile(`public/${logic.wasm}`));

const ctrl = new VaultController(vm, logic);
ctrl.set("a", 6).set("b", 7);
ctrl.tick();
console.log(ctrl.get("sum"));
```

<!-- smoke: cli-check -->
```bash
node check.mjs                  # prints 13
```

The React, Vue and Svelte bindings take `logic` as well. Before you pass it to them, replace
`logic.wasm` with `new URL(logic.wasm, url).href`.

## What is in the artifact

<!-- smoke: cli-artifact -->
```json
{
  "format": 1,
  "module": "the encrypted bytecode (base64)",
  "seed": 8228,
  "nonce": 0,
  "globals": ["a", "b", "sum"],
  "globalIndex": [["a", 0], ["b", 1], ["sum", 2]],
  "srcMap": [{ "pc": 261, "line": 7, "col": 9 }],
  "wasm": "ts2vault_vm.wasm",
  "bytecodeVersion": 9
}
```

- It holds only what is needed to load the module. Like the plugin's output, it does not contain the
  other random numbers of the obfuscation or the summary of what was applied.
- **The key (`keyB`) is never written into it.** The key exists only inside the VM's wasm.
- `srcMap` is the table that says at which line and column of the `.ts2` file a trap happened (only
  its first entry is shown). It contains no source code.
- `wasm` is the file name of the VM as seen from the artifact. If the VM is not in the artifact's
  folder or below it, this field is left out, and you pass the URL of the VM to `loadVm()` yourself.

## Limits

An artifact from the CLI is as strong as the plugin's output, and [security.en.md](security.en.md)
applies to it unchanged. Obfuscation raises the cost of static analysis, but it does not prevent
dynamic tracing, which watches the program run. Keep the decision that counts on a server.
