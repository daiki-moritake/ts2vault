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
| `--weave-rate <r>`, `--fuse-rate <r>` | the shares of dummy ops and of fused arithmetic (numbers between 0 and 1; default 0.0625 and 0.5). Lower ones give a smaller, faster and less obfuscated module ([measurements](design/deobf-cost-metric.en.md#2-what-decides-the-amount-and-what-it-costs)) |
| `--src-map` | include the table that turns a trap into a `.ts2` line. It also helps to tell real code from decoys, so **leave it out of a public build** ([why](security.en.md#7-limits-stated-honestly)) |
| `--diagnostics` | include the other seeds, the protection report and the size before encryption. The seeds undo much of the obfuscation, so **do not publish such an artifact** |
| `--pretty` | format the JSON for reading |

> **Do not use `--seed` for a production build.** Without it, the random numbers of the obfuscation
> (the seeds) are different every time. With it, all of them are calculated from that one value. The
> value is written into the artifact, so anybody can then calculate the seeds that would otherwise not
> be published. The CLI warns about it. To make the same artifact again later, there is
> [another way](#rebuilding-a-public-artifact).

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
  "srcMap": [],
  "wasm": "ts2vault_vm.wasm",
  "bytecodeVersion": 10
}
```

- It holds only what is needed to load the module, plus `bytecodeVersion`, which says which VM it
  needs. Like a production build of the plugin, it does not list the other seeds of the obfuscation
  or what was applied.
- **The key (`keyB`) is never written into it.** The key exists only inside the VM's wasm.
- `srcMap` is empty unless you pass `--src-map`. On a trap, `onTrap` still receives the name and the
  position in the code (`pc`). With the option you also learn the line and column in the `.ts2` file
  (the table contains no source code).
- `--diagnostics` adds `plaintextSize` (the size before encryption), `build` (the other seeds) and
  `report` (the protection report).
- `wasm` is the file name of the VM as seen from the artifact. If the VM is not in the artifact's
  folder or below it, this field is left out, and you pass the URL of the VM to `loadVm()` yourself.

## Rebuilding a public artifact

You may want to make the exact bytes you shipped again later. Do not use `--seed` for that either
([why](#usage)). Instead, choose four independent random numbers, keep a record of them, and build with
a small script.

<!-- smoke: cli-rebuild -->
```js
// rebuild.mjs
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { compile, serializeArtifact } from "@ts2vault/compiler";
import { parseU32 } from "@ts2vault/compiler/keys";

// Without this check, a forgotten key would silently mean the public default
const keyB = parseU32(process.env.TS2VAULT_KEY_B, "TS2VAULT_KEY_B");
if (keyB === undefined) throw new Error("set TS2VAULT_KEY_B to the key of the VM you shipped");

// The first run chooses the seeds and records them; later runs use the record
const RECORD = "build-seeds.json";
if (!existsSync(RECORD)) {
  const [seed, layoutSeed, flattenSeed, hashSeed] = crypto.getRandomValues(new Uint32Array(4));
  writeFileSync(RECORD, JSON.stringify({ seed, layoutSeed, flattenSeed, hashSeed }));
}

const seeds = JSON.parse(readFileSync(RECORD, "utf8"));
const result = compile(readFileSync("src/logic.ts2", "utf8"), { ...seeds, keyB });
writeFileSync("public/logic.vault.json", JSON.stringify(serializeArtifact(result)));
```

<!-- smoke: cli-rebuild-run -->
```bash
node rebuild.mjs                # copy the VM's wasm next to it with --copy-wasm first
```

Set `TS2VAULT_KEY_B` to the same value as when you built the VM. If it is not set, the script stops
and writes nothing. The same record, key, source and ts2vault version give the same bytes. Of the four
seeds, only `seed` can be read in the artifact. **Do not publish or commit `build-seeds.json`.** The
Vite plugin keeps a ledger that does the same job for you with `rotateSeed: true`
([security.en.md](security.en.md#5-key-rotation)).

## Limits

An artifact from the CLI is as strong as the plugin's output, and [security.en.md](security.en.md)
applies to it unchanged. Obfuscation raises the cost of static analysis, but it does not prevent
dynamic tracing, which watches the program run. Keep the decision that counts on a server.
