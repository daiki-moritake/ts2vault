#!/usr/bin/env node
// ts2vault — a bundler-agnostic CLI over the compiler.
//
// `ts2vault compile logic.ts2 -o logic.vault.json` emits the SAME compiled,
// encrypted module the Vite plugin produces, but as a portable JSON artifact any
// toolchain can consume (Next.js/webpack, esbuild, a plain <script>, a server) —
// base64 module bytes, the load seeds, the state-slot index, and a pointer to
// the VM wasm. `--copy-wasm` copies the VM wasm next to the artifact so the pair
// is self-contained.
//
// This CLI does NOT weaken anything: it calls compile() and serializes its
// result verbatim. The honest limits of the obfuscation are exactly as
// documented (docs/security.md); emitting an artifact changes no bytes.

import { readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { resolve, dirname, basename, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { compile, CompileError, serializeArtifact, VERSION } from "../src/index.js";
import { DEFAULT_KEY_B, parseU32 } from "../src/keys.js";

const PROG = "ts2vault";

function die(msg, code = 1) {
  process.stderr.write(`${PROG}: ${msg}\n`);
  process.exit(code);
}

function printHelp() {
  process.stdout.write(`${PROG} — compile a .ts2 module to a portable artifact

USAGE
  ${PROG} compile <input.ts2> [options]

OPTIONS
  -o, --out <file>       Output artifact path (default: <input>.vault.json)
      --wasm <file>      Path to the VM wasm (for --copy-wasm and the artifact's
                         wasm pointer). Default: resolve @ts2vault/vite's bundled
                         copy, else the monorepo crate build output.
      --copy-wasm        Copy the resolved VM wasm next to the output artifact,
                         so the two files are self-contained.
      --no-flatten       Disable control-flow flattening (smaller, less obfuscated).
      --weave-rate <r>   How densely dummy ops are woven in, between 0 and 1
                         (default 0.0625).
      --fuse-rate <r>    Share of arithmetic operations fused, between 0 and 1
                         (default 0.5). Lower rates give a smaller, faster and less
                         obfuscated module.
      --seed <n>         Fix the build (decimal or 0x-hex): derives ALL obfuscation
                         seeds (at-rest, layout, flatten, hash) deterministically,
                         so the artifact is byte-reproducible. For tests, not for
                         a release: the seed is in the artifact, and the others can
                         be computed from it. Default: random (a unique polymorphic
                         build each run).
      --key-b <n>        Split-key secret (must match the VM wasm's embedded keyB).
                         Default: TS2VAULT_KEY_B env, else the public DEFAULT_KEY_B.
      --require-key-b    Fail closed if keyB would be the public default (M39), the
                         same hardening the Vite plugin applies to a prod build.
      --src-map          Include the table that turns a trap into a .ts2 line. It
                         also tells real code from decoys: not for public builds.
      --diagnostics      Include the layout/flatten/hash seeds and the protection
                         report. The seeds undo much of the obfuscation: for your
                         own records only, never deploy such an artifact.
      --pretty           Pretty-print the JSON artifact.
  -h, --help             Show this help.
  -v, --version          Print the bytecode wire VERSION and exit.

OUTPUT
  A JSON artifact: { format, module(base64), seed, nonce, globals, globalIndex,
  srcMap (empty without --src-map), wasm, bytecodeVersion, plaintextSize }. Load it with @ts2vault/compiler's
  deserializeArtifact() + @ts2vault/runtime's loadVm()/VaultController.

Run ${PROG} compile with no input, or -h, for this help.
`);
}

// Expand one 32-bit seed into a deterministic stream (splitmix32). Used so a
// single `--seed` fixes ALL of compile()'s independent seeds (at-rest, layout,
// flatten, hash) and the whole build is reproducible — otherwise the layout and
// flatten permutations stay random even with a fixed at-rest seed.
function splitmix32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
    return (z ^ (z >>> 15)) >>> 0;
  };
}

// Parse a keyB from a decimal or 0x-hex string; undefined if absent/blank.
function parseKeyB(s, name) {
  try {
    return parseU32(s, name);
  } catch (e) {
    return die(e.message);
  }
}

// Resolve the VM wasm the same way the Vite plugin does: an explicit path wins,
// then @ts2vault/vite's bundled copy (works for an installed package), then the
// monorepo crate build output (works in a checkout before publishing).
function resolveWasm(explicit) {
  if (explicit) {
    const p = resolve(explicit);
    if (!existsSync(p)) die(`--wasm not found: ${p}`);
    return p;
  }
  // 1) @ts2vault/vite's bundled wasm (shipped in that package's files).
  try {
    const require = createRequire(import.meta.url);
    const viteEntry = require.resolve("@ts2vault/vite/package.json");
    const bundled = resolve(dirname(viteEntry), "wasm/ts2vault_vm.wasm");
    if (existsSync(bundled)) return bundled;
  } catch {
    // @ts2vault/vite not installed — fall through to the crate path.
  }
  // 2) Monorepo crate build output (needs `npm run build:vm` once).
  const here = dirname(fileURLToPath(import.meta.url));
  const crate = resolve(
    here,
    "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
  );
  if (existsSync(crate)) return crate;
  return null; // not found; only fatal if --copy-wasm was requested
}

function parseArgs(argv) {
  const opts = {
    input: null,
    out: null,
    wasm: null,
    copyWasm: false,
    flatten: true,
    weaveRate: undefined,
    fuseRate: undefined,
    seed: undefined,
    keyB: undefined,
    requireKeyB: false,
    srcMap: false,
    diagnostics: false,
    pretty: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) die(`missing value for ${a}`);
      return v;
    };
    switch (a) {
      case "-h":
      case "--help":
        printHelp();
        process.exit(0);
        break;
      case "-o":
      case "--out":
        opts.out = next();
        break;
      case "--wasm":
        opts.wasm = next();
        break;
      case "--copy-wasm":
        opts.copyWasm = true;
        break;
      case "--no-flatten":
        opts.flatten = false;
        break;
      case "--weave-rate":
        opts.weaveRate = Number(next());
        break;
      case "--fuse-rate":
        opts.fuseRate = Number(next());
        break;
      case "--seed":
        opts.seed = Number(next());
        if (!Number.isFinite(opts.seed)) die("invalid --seed");
        opts.seed >>>= 0;
        break;
      case "--key-b":
        opts.keyB = parseKeyB(next(), a);
        break;
      case "--require-key-b":
        opts.requireKeyB = true;
        break;
      case "--src-map":
        opts.srcMap = true;
        break;
      case "--diagnostics":
        opts.diagnostics = true;
        break;
      case "--pretty":
        opts.pretty = true;
        break;
      default:
        if (a.startsWith("-")) die(`unknown option: ${a}`);
        if (opts.input) die(`unexpected extra argument: ${a}`);
        opts.input = a;
    }
  }
  return opts;
}

function cmdCompile(argv) {
  const opts = parseArgs(argv);
  if (!opts.input) {
    printHelp();
    process.exit(2);
  }
  const inPath = resolve(opts.input);
  if (!existsSync(inPath)) die(`input not found: ${inPath}`);

  // keyB resolution mirrors the plugin: explicit > env > compiler default.
  const resolvedKeyB =
    opts.keyB !== undefined ? opts.keyB : parseKeyB(process.env.TS2VAULT_KEY_B, "TS2VAULT_KEY_B");
  const usingDefaultKeyB = resolvedKeyB === undefined || resolvedKeyB === DEFAULT_KEY_B;
  if (usingDefaultKeyB) {
    const msg =
      "keyB is the PUBLIC default — the split-key secret provides no protection. " +
      "Set TS2VAULT_KEY_B (here AND in the VM wasm build) or pass --key-b for a real build.";
    if (opts.requireKeyB) {
      die(`${msg} (--require-key-b)`);
    }
    process.stderr.write(`${PROG}: warning: ${msg}\n`);
  }

  const source = readFileSync(inPath, "utf8");

  const { flatten, weaveRate, fuseRate } = opts;
  const compileOpts = { srcMap: opts.srcMap, flatten, weaveRate, fuseRate };
  if (resolvedKeyB !== undefined) compileOpts.keyB = resolvedKeyB;
  // A fixed --seed must make the WHOLE build reproducible, so derive all of
  // compile()'s independent seeds (at-rest, layout, flatten, hash) from it. With
  // no --seed, compile() picks each at random (a unique polymorphic build).
  //
  // The artifact has to carry the at-rest seed, so anyone who has it can repeat this
  // derivation. Mixing the seed first would not help: 32 bits are searched in seconds.
  if (opts.seed !== undefined) {
    process.stderr.write(
      `${PROG}: warning: --seed is for tests. The seed is in the artifact, and the layout, ` +
        "flatten and hash seeds can be computed from it. Leave --seed out of a public build.\n",
    );
    const nextSeed = splitmix32(opts.seed);
    compileOpts.seed = opts.seed >>> 0;
    compileOpts.layoutSeed = nextSeed();
    compileOpts.flattenSeed = nextSeed();
    compileOpts.hashSeed = nextSeed();
  }

  let result;
  try {
    result = compile(source, compileOpts);
  } catch (err) {
    if (err instanceof CompileError) {
      const loc = err.line ? ` (line ${err.line}:${err.column})` : "";
      die(`compile error${loc}: ${err.reason}`);
    }
    die(`compile failed: ${err && err.message ? err.message : err}`);
  }

  const outPath = resolve(opts.out || `${inPath.replace(/\.ts2$/i, "")}.vault.json`);
  const outDir = dirname(outPath);

  // Resolve the wasm pointer + optionally copy it next to the artifact.
  const wasmSrc = resolveWasm(opts.wasm);
  let wasmPointer = "ts2vault_vm.wasm";
  if (opts.copyWasm) {
    if (!wasmSrc) {
      die(
        "--copy-wasm: could not find the VM wasm. Pass --wasm <path>, install " +
          "@ts2vault/vite, or run `npm run build:vm` in the monorepo.",
      );
    }
    const wasmDest = resolve(outDir, basename(wasmSrc));
    copyFileSync(wasmSrc, wasmDest);
    wasmPointer = basename(wasmSrc);
    process.stderr.write(`${PROG}: copied VM wasm -> ${relative(process.cwd(), wasmDest)}\n`);
  } else if (wasmSrc) {
    // Point the artifact at the resolved wasm (relative to the output dir) so a
    // consumer in the same tree can find it without --copy-wasm.
    wasmPointer = relative(outDir, wasmSrc) || basename(wasmSrc);
  }

  const { srcMap, diagnostics } = opts;
  const artifact = serializeArtifact(result, { wasmPath: wasmPointer, srcMap, diagnostics });
  const json = opts.pretty ? JSON.stringify(artifact, null, 2) : JSON.stringify(artifact);
  writeFileSync(outPath, json + "\n");

  const slots = result.globals.length;
  process.stderr.write(
    `${PROG}: wrote ${relative(process.cwd(), outPath)} ` +
      `(${result.module.length} bytes module, ${slots} state slot(s), bytecode v${VERSION})\n`,
  );
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (cmd === "-h" || cmd === "--help" || cmd === undefined) {
    printHelp();
    process.exit(cmd === undefined ? 2 : 0);
  }
  if (cmd === "-v" || cmd === "--version") {
    process.stdout.write(`bytecode VERSION ${VERSION}\n`);
    process.exit(0);
  }
  if (cmd === "compile") {
    cmdCompile(argv.slice(1));
    return;
  }
  die(`unknown command: ${cmd} (try '${PROG} --help')`, 2);
}

main();
