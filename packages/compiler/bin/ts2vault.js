#!/usr/bin/env node
// ts2vault — a bundler-agnostic CLI over the compiler.
//
// `ts2vault compile logic.ts2 -o logic.vault.json` emits the SAME compiled,
// encrypted module the Vite plugin produces, but as a portable JSON artifact any
// toolchain can consume (Next.js/webpack, esbuild, a plain <script>, a server) —
// base64 module bytes, the load seeds and the state-slot index. `--copy-wasm`
// copies the VM wasm next to the artifact so the pair is self-contained.
//
// This CLI does NOT weaken anything: it calls compile() and stores the module
// bytes unchanged, with only what is needed to load them. The honest limits of the
// obfuscation are exactly as documented (docs/security.md).

import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname, basename, relative, isAbsolute, sep } from "node:path";
import { compile, CompileError, serializeArtifact, VERSION } from "../src/index.js";
import { DEFAULT_KEY_B, parseU32 } from "../src/keys.js";
import { candidates, opens } from "./vm.js";

const PROG = "ts2vault";

function die(msg, code = 1) {
  process.stderr.write(`${PROG}: ${msg}\n`);
  process.exit(code);
}

// File-system errors are the user's to fix (a typo, a directory, a permission), so
// name the file in one line instead of ending in a stack trace.
function attempt(what, action) {
  try {
    return action();
  } catch (err) {
    if (err && err.syscall) die(`${what}: ${err.message}`);
    throw err;
  }
}

function printHelp() {
  process.stdout.write(`${PROG} — compile a .ts2 module to a portable artifact

USAGE
  ${PROG} compile <input.ts2> [options]

OPTIONS
  -o, --out <file>       Output artifact path (default: <input>.vault.json).
                         Its folder is created if it does not exist.
      --copy-wasm        Copy the VM wasm next to the output artifact, so the two
                         files are self-contained, after checking that this VM can
                         open the module.
      --wasm <file>      The VM wasm to use. Default: the copy in an installed
                         @ts2vault/vite, else the build output of this checkout.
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
      --diagnostics      Include the layout/flatten/hash seeds, the protection
                         report and the size before encryption. The seeds undo much
                         of the obfuscation: for your own records only, never deploy
                         such an artifact.
      --pretty           Pretty-print the JSON artifact.
  -h, --help             Show this help.
  -v, --version          Print the bytecode wire VERSION and exit.

OUTPUT
  A JSON artifact: { format, module(base64), seed, nonce, globals, globalIndex,
  srcMap (empty without --src-map), wasm, bytecodeVersion }. "wasm" is there only if
  the VM is next to the artifact. Load it with deserializeArtifact() from
  @ts2vault/compiler/artifact and loadVm() + VaultController from @ts2vault/runtime
  (docs/cli.md has the code).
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

// Parse a decimal or 0x-hex u32; undefined if absent/blank.
function parseOption(s, name) {
  try {
    return parseU32(s, name);
  } catch (e) {
    return die(e.message);
  }
}

// The VM wasm to copy: the one the user names, else the first that opens the
// module. Several can be around (one in the package with the default key, one built
// here with a private key), and only the key decides which is right.
function chooseWasm(explicit, result) {
  const paths = explicit ? [explicit] : candidates();
  if (paths.length === 0) {
    die(
      "--copy-wasm: could not find the VM wasm. Pass --wasm <path>, install " +
        "@ts2vault/vite, or run `npm run build:vm` in a ts2vault checkout.",
    );
  }
  const match = paths.find((p) => attempt(`cannot read ${p}`, () => opens(p, result)));
  if (match) return match;
  // With the default key, the VM of an installed @ts2vault/vite fits every compiler of
  // the same version.
  const versions =
    explicit || result.keyB !== DEFAULT_KEY_B
      ? ""
      : "\n  If you installed the packages: @ts2vault/compiler, @ts2vault/vite and @ts2vault/runtime have\n" +
        "  to be the same version. This shows which ones you have:\n" +
        "    npm ls @ts2vault/compiler @ts2vault/vite @ts2vault/runtime";
  return die(
    "--copy-wasm: the VM wasm cannot open this module, so the pair would not work:\n" +
      paths.map((p) => `    ${p}\n`).join("") +
      "  It was built with another TS2VAULT_KEY_B, or by another ts2vault version. Build the VM\n" +
      "  with the key used here (`npm run build:vm` in a ts2vault checkout of the same version as\n" +
      "  this compiler) and pass it with --wasm." +
      versions,
  );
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
        opts.seed = parseOption(next(), a) ?? die("invalid --seed: it is empty");
        break;
      case "--key-b":
        opts.keyB = parseOption(next(), a);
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
    opts.keyB !== undefined ? opts.keyB : parseOption(process.env.TS2VAULT_KEY_B, "TS2VAULT_KEY_B");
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

  const source = attempt(`cannot read ${inPath}`, () => readFileSync(inPath, "utf8"));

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

  // Work out everything that can fail before the first file is written.
  const wasmGiven = opts.wasm && resolve(opts.wasm);
  if (wasmGiven && !existsSync(wasmGiven)) die(`--wasm not found: ${wasmGiven}`);
  const wasmSrc = opts.copyWasm ? chooseWasm(wasmGiven, result) : wasmGiven;

  attempt(`cannot create ${outDir}`, () => mkdirSync(outDir, { recursive: true }));

  // The artifact names the wasm only if it is in or below its own folder, where a
  // consumer can fetch it. Anywhere else the path would mean something on this
  // machine only, and would publish part of its directory layout.
  let wasmPath = null;
  if (opts.copyWasm) {
    wasmPath = basename(wasmSrc);
    const wasmDest = resolve(outDir, wasmPath);
    if (wasmDest !== wasmSrc) {
      attempt(`cannot copy the VM wasm to ${wasmDest}`, () => copyFileSync(wasmSrc, wasmDest));
    }
    process.stderr.write(`${PROG}: copied VM wasm -> ${relative(process.cwd(), wasmDest)}\n`);
  } else {
    const rel = wasmSrc && relative(outDir, wasmSrc);
    if (rel && !isAbsolute(rel) && !rel.startsWith("..")) wasmPath = rel.split(sep).join("/");
    else {
      process.stderr.write(
        `${PROG}: note: the artifact does not say where the VM wasm is. Pass --copy-wasm to put ` +
          "it next to the artifact, or deploy it yourself and give its URL to loadVm().\n",
      );
    }
  }

  const { srcMap, diagnostics } = opts;
  const artifact = serializeArtifact(result, { wasmPath, srcMap, diagnostics });
  const json = opts.pretty ? JSON.stringify(artifact, null, 2) : JSON.stringify(artifact);
  attempt(`cannot write ${outPath}`, () => writeFileSync(outPath, json + "\n"));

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
