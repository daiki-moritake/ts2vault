# CLI — `ts2vault compile`

> 日本語版: [cli.md](cli.md)

The Vite plugin is the smoothest path, but it only works under Vite. The
`ts2vault compile` CLI removes that constraint: it compiles a `.ts2` module to a
**portable artifact** (a JSON file) that any toolchain can consume — Next.js /
webpack, esbuild, a plain `<script>`, or a server. It emits the exact same
encrypted module the plugin produces; it changes no bytes and weakens nothing.

The CLI ships with `@ts2vault/compiler` (its `bin`), so it is available as
`npx ts2vault` once that package is installed, or `node packages/compiler/bin/ts2vault.js`
in a monorepo checkout.

## Usage

```bash
# Compile logic.ts2 -> logic.vault.json, and copy the VM wasm next to it.
ts2vault compile src/logic.ts2 -o public/logic.vault.json --copy-wasm

# A reproducible (byte-identical) build for tests: --seed fixes ALL obfuscation seeds.
# Not for a public build: they can be computed from the artifact (see below).
ts2vault compile src/logic.ts2 -o logic.vault.json --seed 0x2024

# A real build with your own split-key secret (must match the VM wasm's keyB).
TS2VAULT_KEY_B=0x... ts2vault compile src/logic.ts2 -o logic.vault.json --require-key-b
```

Run `ts2vault compile --help` for the full option list. Highlights:

| Option | Meaning |
| --- | --- |
| `-o, --out <file>` | Output artifact path (default: `<input>.vault.json`). |
| `--copy-wasm` | Copy the VM wasm next to the artifact so the pair is self-contained. |
| `--wasm <file>` | Point at a specific VM wasm (else `@ts2vault/vite`'s bundled copy, else the monorepo crate build). |
| `--seed <n>` | Fix the build for a byte-reproducible artifact (derives at-rest/layout/flatten/hash seeds). For tests only: the number is in the artifact, so anyone can derive the same seeds, and they undo much of the obfuscation. The CLI warns about it. |
| `--key-b <n>` | Split-key secret; must equal the value baked into the VM wasm. |
| `--require-key-b` | Fail closed if `keyB` would be the public default (the same M39 hardening the plugin applies to a production build). |
| `--no-flatten` | Disable control-flow flattening (smaller, less obfuscated). |
| `--weave-rate <r>`, `--fuse-rate <r>` | The shares of dummy ops and of fused arithmetic: numbers between 0 and 1 (default 0.0625 and 0.5). Lower ones make a smaller, faster and less obfuscated module ([measurements](design/deobf-cost-metric.en.md#2-what-decides-the-amount-and-what-it-costs)). |
| `--src-map` | Include the table that turns a runtime trap into a `.ts2` line. It also tells real code from decoys, so leave it out of public builds ([why](security.en.md#7-limits-stated-honestly)). |
| `--diagnostics` | Include the layout, flatten and hash seeds and the protection report. The seeds undo much of the obfuscation: keep such an artifact private. |

## The artifact

```jsonc
{
  "format": 1,
  "module": "<base64 of the encrypted bytecode>",
  "seed": 8228,
  "nonce": 0,
  "globals": ["a", "b", "sum"],
  "globalIndex": [["a", 0], ["b", 1], ["sum", 2]],
  "srcMap": [], // with --src-map: pc -> {line,col} for trap reporting
  "wasm": "ts2vault_vm.wasm",
  // information only (not needed to run):
  "bytecodeVersion": 9, "plaintextSize": 123
  // with --diagnostics also: "build": { ... }, "report": { ... }
}
```

The secret split-key half (`keyB`) is **never** written to the artifact — it
lives in the VM wasm, not the shippable bundle.

## Rebuilding a public artifact

Do not use `--seed` for this. The artifact has to contain the `seed` it is loaded with, and
`--seed` derives the layout, flatten and hash seeds from that same number. Choose four
independent random 32-bit numbers instead, keep them private, and build with a small script:

```js
import { readFileSync, writeFileSync } from "node:fs";
import { compile, serializeArtifact } from "@ts2vault/compiler";

// Your private record: { seed, layoutSeed, flattenSeed, hashSeed, keyB }
const secrets = JSON.parse(readFileSync("build-seeds.json", "utf8"));
const result = compile(readFileSync("src/logic.ts2", "utf8"), secrets);
writeFileSync("public/logic.vault.json", JSON.stringify(serializeArtifact(result)));
```

The same record, source and ts2vault version give the same bytes. Of the four seeds only
`seed` ends up in the artifact. The Vite plugin keeps such a record for you, without the
key, with `rotateSeed: true` ([security.en.md](security.en.md#5-key-rotation)).

## Consuming it in any bundler

```js
// The /artifact entry does not pull the compiler (and TypeScript) into the bundle.
import { deserializeArtifact } from "@ts2vault/compiler/artifact";
import { loadVm, VaultController } from "@ts2vault/runtime";

// 1. Read the JSON however your bundler exposes assets (import, fetch, fs...).
const logic = deserializeArtifact(await (await fetch("/logic.vault.json")).json());

// 2. Load the VM wasm the artifact points at.
const vm = await loadVm(fetch(new URL(logic.wasm, location.href)));

// 3. Drive it. VaultController is framework-agnostic.
const ctrl = new VaultController(vm, logic, {
  onTrap: (info) => console.warn("trap", info),
});
ctrl.set("a", 6).set("b", 7);
ctrl.tick();
console.log(ctrl.get("sum")); // 13
```

`deserializeArtifact` turns the base64 `module` back into a `Uint8Array` and the
`globalIndex` entries back into a `Map`, so the returned object is also drop-in
for the lower-level `VaultModule.create(vm, logic.module, logic.seed,
logic.globalIndex, logic.nonce, logic.srcMap)`.

## Honest limits

The artifact is the same obfuscated, encrypted module the plugin ships; the CLI
is just a different delivery path. Everything in [security.en.md](security.en.md)
applies unchanged — obfuscation raises the cost of static analysis but does not
make dynamic tracing impossible, and the CLI never claims otherwise. Keep the
real trust boundary (the authoritative check) on the server.
