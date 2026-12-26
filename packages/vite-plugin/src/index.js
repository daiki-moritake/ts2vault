// @ts2vault/vite — the one piece of wiring an app needs.
//
// With this plugin installed, an app writes its game logic in a typed .ts2
// module and imports it with the `?vault` query:
//
//     import logic from "./game.ts2?vault";
//     const vm = useVaultCanvas(logic, { width, height, initial });
//
// The returned `logic` object carries EVERYTHING the runtime needs — the
// encrypted bytecode, the build seed, the state-slot name map, AND a URL to the
// VM wasm — so the app never hand-wires `fetch(wasmUrl)` or threads the seed by
// hand. The plaintext .ts2 never reaches the browser; only the encrypted bytes
// (base64 in the emitted JS) and the opaque wasm do.
//
// Options (all optional):
//   wasm        "plain" | "obfuscated" | "<absolute-or-cwd-relative path>"
//               Which VM wasm to ship. "plain" (default) uses the prebuilt wasm
//               SHIPPED inside this package (resolved relative to the package,
//               so it works with no crate checkout; in this monorepo it falls
//               back to the crate build if the bundled copy isn't there yet).
//               "obfuscated" uses the crate/Docker build output. A string path
//               uses that file verbatim. Default: "plain".
//   wasmPath    Explicit override for where to find the wasm, regardless of the
//               `wasm` mode's default location. Useful for custom build dirs.
//   rotateSeed  If true, pick fresh random seeds PER BUILD (crypto + layout +
//               flatten) so two builds of the same source are different blobs,
//               and a manifest of the seeds is written (see `manifest`). If
//               false (default), the compiler still randomizes per invocation.
//   manifest    Path to write a JSON seed ledger to when rotateSeed is on.
//               Default: "ts2vault-build-manifest.json" in the project root.
//   flatten     Passed through to the compiler (default true). false emits
//               straight-line bytecode for debugging.

import { readFile, writeFile, access } from "node:fs/promises";
import { constants as FS, existsSync } from "node:fs";
import { resolve, isAbsolute, basename } from "node:path";
import { fileURLToPath } from "node:url";
// The compiler is a sibling package. We import it by relative path so the
// plugin works in this monorepo without a root npm workspace / symlink; when
// published, "@ts2vault/compiler" (declared in package.json deps) resolves
// normally. Prefer the package specifier, fall back to the relative path.
import { compile } from "./compiler.js";

// Match the `vault` query flag anywhere in the id's query string. Vite reorders
// and augments queries (e.g. a bare `?vault` import becomes `?import&vault`), so
// an exact `endsWith("?vault")` check misses it in dev. We treat any id with a
// `vault` query param as a request to compile, and strip the whole query to get
// the source file path.
function vaultTarget(id) {
  const q = id.indexOf("?");
  if (q === -1) return null;
  const file = id.slice(0, q);
  const params = new URLSearchParams(id.slice(q + 1));
  return params.has("vault") ? file : null;
}

// Turn a thrown compile error into Vite/Rollup's structured error and raise it
// via the plugin context's `this.error`, so the dev overlay and the terminal
// render file:line:column plus a code frame (and the overlay link is clickable).
// The compiler's CompileError carries `reason` (message without decoration),
// `line`, `column`, and a `frame` (source line + caret); we map those onto the
// `message`/`id`/`loc`/`frame` fields Vite reads. A non-CompileError (unexpected)
// is surfaced with its own message and the file id, with no fabricated location.
// `ctx.error(obj)` throws, so callers `throw errorFromCompile(...)` for control
// flow even though the throw happens inside; if `ctx.error` is somehow absent we
// return a decorated Error for the caller to throw.
function errorFromCompile(ctx, e, file) {
  const isCompile = e && e.name === "CompileError";
  const message = isCompile
    ? `[ts2vault] ${e.reason || e.message}`
    : `[ts2vault] ${e && e.message ? e.message : String(e)}`;
  const err = { message, id: file, plugin: "ts2vault", cause: e };
  if (isCompile && e.line != null) {
    // Vite reads loc.{file,line,column}; column is 1-based in our CompileError,
    // matching Rollup's `column` convention for code frames.
    err.loc = { file, line: e.line, column: e.column != null ? e.column : 1 };
    if (e.frame) err.frame = e.frame;
  }
  if (ctx && typeof ctx.error === "function") {
    // Rollup/Vite: this.error(obj) attaches the fields and throws.
    ctx.error(err);
    // not reached
  }
  // Defensive fallback (e.g. called with no plugin context): a decorated Error.
  const out = new Error(message);
  out.id = err.id;
  out.loc = err.loc;
  out.frame = err.frame;
  out.cause = e;
  return out;
}

// Where the crate build writes the VM wasm. The obfuscated Docker build writes
// back to the SAME path, so "obfuscated" and the monorepo-dev fallback share
// this location; `wasmPath` or a string `wasm` lets you point elsewhere.
const DEFAULT_WASM_REL =
  "crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm";

// The plain VM wasm SHIPPED inside this package (copied from the crate build at
// pack time; see scripts/copy-wasm.mjs). Resolved relative to THIS file, so an
// installed `@ts2vault/vite` finds its VM regardless of the app's cwd — the
// default `wasm: "plain"` works out of the box with no crate checkout (M24).
const BUNDLED_WASM = fileURLToPath(new URL("../wasm/ts2vault_vm.wasm", import.meta.url));

function rnd() {
  return (Math.random() * 0xffffffff) >>> 0;
}

// Parse a keyB from an env string (decimal or 0x-hex). Returns undefined when
// unset/invalid, so the compiler applies its shared default.
function parseKeyB(s) {
  if (s === undefined || s === null || s === "") return undefined;
  const t = String(s).trim();
  const n = /^0[xX]/.test(t) ? parseInt(t, 16) : parseInt(t, 10);
  return Number.isFinite(n) ? n >>> 0 : undefined;
}

/**
 * @param {{
 *   wasm?: "plain"|"obfuscated"|string,
 *   wasmPath?: string,
 *   rotateSeed?: boolean,
 *   manifest?: string,
 *   flatten?: boolean,
 *   keyB?: number,
 *   nonce?: number,
 *   allowDefaultKeyB?: boolean,
 *   report?: boolean,
 *   reportFile?: string,
 * }} [opts]
 *   `keyB` is the split-key secret (M7-A) that must match the value baked into
 *   the VM wasm (its build.rs `TS2VAULT_KEY_B`). Resolution order: this option,
 *   else `process.env.TS2VAULT_KEY_B` (decimal or 0x-hex), else the compiler's
 *   shared default. For a hardened release, set the SAME value in the env for
 *   both the wasm build and this plugin.
 *   `allowDefaultKeyB` (default false): the built-in default keyB is PUBLIC, so
 *   a production build that leaves keyB at the default fails closed (M39) — the
 *   split-key protection would otherwise be disabled. Set this to `true` to
 *   acknowledge the default is fine for a demo / CI / learning build. In dev
 *   (serve) the default keyB only warns, never blocks, regardless of this flag.
 *   `nonce` is the per-session key rotation (M12); it is baked into the module
 *   here and emitted on the `logic` object so the runtime applies it
 *   automatically. Default 0 (no rotation). A true per-session scheme needs a
 *   server that re-encrypts per session; this build-time option supports a
 *   per-build/per-release nonce. Resolution: this option, else
 *   `process.env.TS2VAULT_NONCE` (decimal or 0x-hex), else 0.
 *   `report` (default false): emit a protection report. When on, each compiled
 *   module logs a summary of the obfuscation actually applied to it (real ops,
 *   MBA, FUSE, const splits, pool size, surviving plaintext immediates) to
 *   stderr, and an aggregated JSON file is written to `reportFile` in buildEnd.
 *   It is a pure side channel — enabling it does NOT change the emitted bytes —
 *   and it reports STRUCTURAL obfuscation strength only: not a claim of
 *   unbreakability, no asserted de-obfuscation cost, and dynamic per-instruction
 *   tracing is not prevented.
 *   `reportFile` (default "ts2vault-protection-report.json"): where the
 *   aggregated report JSON is written (relative to the project root) when
 *   `report` is on.
 */
export default function ts2vault(opts = {}) {
  const {
    wasm = "plain",
    wasmPath,
    rotateSeed = false,
    manifest = "ts2vault-build-manifest.json",
    flatten = true,
    keyB,
    nonce,
    allowDefaultKeyB = false,
    report = false,
    reportFile = "ts2vault-protection-report.json",
  } = opts;

  // Resolve keyB once: explicit option > env > compiler default (undefined lets
  // compile() apply DEFAULT_KEY_B). Must equal the wasm's embedded keyB.
  const resolvedKeyB = keyB !== undefined ? keyB >>> 0 : parseKeyB(process.env.TS2VAULT_KEY_B);

  // Resolve nonce: explicit option > env > 0 (no rotation). If TS2VAULT_NONCE is
  // set but unparseable, warn loudly rather than silently shipping an unrotated
  // (nonce=0) module — a silent downgrade would defeat the intended hardening.
  const envNonceRaw = process.env.TS2VAULT_NONCE;
  const envNonce = parseKeyB(envNonceRaw);
  if (
    nonce === undefined &&
    envNonceRaw !== undefined &&
    envNonceRaw !== null &&
    String(envNonceRaw).trim() !== "" &&
    envNonce === undefined
  ) {
    console.warn(
      `[ts2vault] TS2VAULT_NONCE is set but not a valid u32 (decimal or 0x-hex): ${JSON.stringify(
        envNonceRaw,
      )}. Ignoring it — the build will use nonce=0 (NO key rotation). Fix the value to enable per-session/per-build key rotation.`,
    );
  }
  const resolvedNonce = nonce !== undefined ? nonce >>> 0 : (envNonce ?? 0);

  let root = process.cwd();
  let isBuild = false;
  /** per-build seed ledger, filled as modules compile */
  const ledger = [];
  /** M54: per-module protection reports, filled as modules compile (report:true) */
  const reports = [];
  /** cache: resolved absolute wasm path (computed once) */
  let resolvedWasmPath = null;

  function wasmLocation() {
    if (resolvedWasmPath) return resolvedWasmPath;
    let p;
    if (wasmPath) {
      p = isAbsolute(wasmPath) ? wasmPath : resolve(root, wasmPath);
    } else if (wasm === "plain") {
      // Prefer the wasm shipped inside this package (works for an installed
      // consumer with no crate checkout). Fall back to the crate build only in
      // the monorepo, where the bundled copy may be absent before `copy:wasm`.
      p = existsSync(BUNDLED_WASM) ? BUNDLED_WASM : resolve(root, DEFAULT_WASM_REL);
    } else if (wasm === "obfuscated") {
      // The obfuscated build is a crate/Docker artifact, not shipped: use the
      // crate path (or point `wasmPath` at it).
      p = resolve(root, DEFAULT_WASM_REL);
    } else {
      // treat `wasm` as a path
      p = isAbsolute(wasm) ? wasm : resolve(root, wasm);
    }
    resolvedWasmPath = p;
    return p;
  }

  return {
    name: "vite-plugin-ts2vault",
    enforce: "pre",

    configResolved(config) {
      root = config.root || root;
      isBuild = config.command === "build";
      // reset the cache in case root changed
      resolvedWasmPath = null;
    },

    async buildStart() {
      // Fail early and clearly if the VM wasm can't be found — this is the #1
      // thing a new user gets wrong (they didn't build the crate / didn't run
      // the obfuscated build). A cryptic 404 at runtime is far worse.
      const p = wasmLocation();
      try {
        await access(p, FS.R_OK);
      } catch {
        const how =
          wasm === "obfuscated"
            ? "Run the obfuscated build first (see tools/README.md: docker run ... build-obfuscated.sh)."
            : wasm === "plain"
              ? "An installed @ts2vault/vite ships this wasm; if you see this in the monorepo, build the VM with `npm run build:vm` from the repo root (or `npm run -w @ts2vault/vite copy:wasm` to copy an already-built one)."
              : 'Point { wasmPath } / { wasm: "<path>" } at an existing .wasm.';
        this.error(
          `[ts2vault] VM wasm not found at:\n    ${p}\n` +
            `  (wasm mode: "${wasm}"). ${how}\n` +
            `  Or set { wasmPath } / { wasm: "<path>" } to point at an existing .wasm.`,
        );
      }

      // Split-key hardening (M39): `keyB` (M7-A) is the secret half of the key,
      // embedded in the VM wasm. When it is left at the compiler's shared
      // DEFAULT_KEY_B, that value is PUBLIC (it ships in the open-source tree),
      // so the split-key defense is effectively disabled — an attacker who has
      // the bundle can reconstruct the key. `resolvedKeyB === undefined` means
      // no explicit keyB and no TS2VAULT_KEY_B env, i.e. the default is in use.
      //
      // In a PRODUCTION build we fail closed: refuse to emit a release that
      // silently has no split-key secret. `allowDefaultKeyB: true` opts out
      // (CI, demos, learning). In dev (serve) we only warn, so the inner loop is
      // never blocked. Setting TS2VAULT_KEY_B (here AND in the wasm build) or
      // passing { keyB } satisfies the check.
      if (resolvedKeyB === undefined && !allowDefaultKeyB) {
        const msg =
          `[ts2vault] keyB is left at the built-in default, which is PUBLIC — the split-key\n` +
          `  protection (M7-A) is then effectively disabled. Set a secret value via the\n` +
          `  TS2VAULT_KEY_B env var (the SAME value for this plugin AND the VM wasm build), or\n` +
          `  pass { keyB } to ts2vault(). For a demo / CI / learning build where this does not\n` +
          `  matter, pass { allowDefaultKeyB: true } to acknowledge it.`;
        if (isBuild) {
          this.error(msg);
        } else {
          this.warn(msg);
        }
      }
    },

    async load(id) {
      const file = vaultTarget(id);
      if (!file) return null;
      // Rollup only knows the id with its query, which is not a file on disk, so
      // `vite build --watch` would not notice an edit.
      this.addWatchFile?.(file);
      const source = await readFile(file, "utf8");

      // Per-build seed selection. When rotateSeed is on we choose the seeds here
      // (and record them) so the whole build uses a known, logged set; otherwise
      // we let the compiler randomize (still different every build).
      const seeds = rotateSeed ? { seed: rnd(), layoutSeed: rnd(), flattenSeed: rnd() } : {};

      const compileOpts = { ...seeds, flatten };
      if (resolvedKeyB !== undefined) compileOpts.keyB = resolvedKeyB;
      if (resolvedNonce) compileOpts.nonce = resolvedNonce;
      let compiled;
      try {
        compiled = compile(source, compileOpts);
      } catch (e) {
        // Surface a .ts2 compile error in Vite/Rollup's structured shape so the
        // browser overlay and terminal show the exact file:line:column and a
        // code frame (clickable), instead of a bare message string. The compiler
        // already computes line/column/frame (CompileError); we just map them to
        // the fields Vite reads: `id`, `loc`, `frame`. `this.error` throws.
        throw errorFromCompile(this, e, file);
      }
      const {
        module,
        seed,
        layoutSeed,
        flattenSeed,
        keyB: usedKeyB,
        nonce: usedNonce,
        globals,
        globalIndex,
        srcMap,
        report: moduleReport,
      } = compiled;

      // M37: in DEV only, attach the source line of each srcMap entry so the
      // runtime can render a code frame (line text + caret) on a trap, mirroring
      // the M35 compile-error overlay. This is STRICTLY a dev convenience: in a
      // production build (`isBuild`) we never emit any source text — the shipped
      // srcMap stays `{pc, line, col}` exactly as M36 decided, so build bytes and
      // behavior are unchanged. The attached `text` is the raw .ts2 line (1-based
      // `line` indexes into the source's physical lines); it is TRIMMED of a
      // trailing CR so a CRLF source frames cleanly.
      const outSrcMap = emitSrcMap(srcMap, source, isBuild);

      if (rotateSeed) {
        ledger.push({
          source: file,
          seed: seed >>> 0,
          layoutSeed: layoutSeed >>> 0,
          flattenSeed: flattenSeed >>> 0,
          keyB: usedKeyB >>> 0,
          nonce: usedNonce >>> 0,
        });
      }

      // M54: protection report — surface WHAT the obfuscator applied so a
      // developer can ship with confidence and defend the choice. The numbers are
      // a side channel (never in the module bytes). Print a per-module summary and
      // collect it; buildEnd writes the JSON. Honest by construction: it reports
      // what was applied and ALWAYS prints the dynamic-tracing caveat — it never
      // estimates a de-obfuscation cost in time or money.
      if (report && moduleReport) {
        reports.push({ source: file, ...moduleReport });
        // stderr, so machine-readable stdout (e.g. `npm pack --json`) stays clean.
        console.error(formatReport(file, moduleReport));
      }

      // Emit the VM wasm as a Vite asset so the app gets a URL it can fetch,
      // without importing the .wasm itself. In build, this goes through Rollup's
      // asset pipeline (hashed filename); in dev, we expose it via a stable
      // virtual id resolved in resolveId/load below.
      let wasmRef;
      if (isBuild) {
        const wasmBytes = await readFile(wasmLocation());
        const refId = this.emitFile({
          type: "asset",
          name: basename(wasmLocation()),
          source: wasmBytes,
        });
        // import.meta.ROLLUP_FILE_URL_<ref> is rewritten to the final URL.
        wasmRef = `import.meta.ROLLUP_FILE_URL_${refId}`;
      } else {
        // dev: the bytes are served by configureServer at a fixed URL (loaded
        // eagerly at server start, so the fetch never races the first compile).
        wasmRef = JSON.stringify(DEV_WASM_URL);
      }

      const b64 = Buffer.from(module).toString("base64");
      const indexEntries = [...globalIndex.entries()];

      return `
const _b64 = "${b64}";
const _bin = typeof atob === "function"
  ? Uint8Array.from(atob(_b64), c => c.charCodeAt(0))
  : Uint8Array.from(Buffer.from(_b64, "base64"));
export const module = _bin;
export const seed = ${seed >>> 0};
// Per-session key rotation (M12). The runtime passes this to the VM's loader so
// decryption uses key_schedule3(seed, keyB, nonce). 0 = no rotation.
export const nonce = ${usedNonce >>> 0};
export const globals = ${JSON.stringify(globals)};
export const globalIndex = new Map(${JSON.stringify(indexEntries)});
// M36: the pc→source table for runtime trap reporting (line+col only; the VM
// code offset of each span and the 1-based .ts2 position it came from). This is
// a plain JS array — it is NEVER encrypted into \`module\` and never crosses into
// wasm. The runtime hooks pass it to VaultModule.create() so a trap's onTrap
// info carries the faulting source position. Empty when the build disabled it.
// M37: in DEV (not a production build) each entry also carries \`text\`, the
// source line, so the runtime can render a code frame; a production build emits
// line+col only (no source text ever ships).
export const srcMap = ${JSON.stringify(outSrcMap)};
// Where the VM wasm is, as a function: nothing is fetched or even resolved until
// loadVm() calls it, so importing this module is safe on a server, and it can be
// loaded again for every mount. Passing the whole logic object to
// useVault/useVaultCanvas wires this automatically.
export const wasm = () => ${wasmRef};
export default { module, seed, nonce, globals, globalIndex, srcMap, wasm };
`;
    },

    // --- HMR: a .ts2 edit should invalidate its ?vault module ----------------
    handleHotUpdate(ctx) {
      if (!ctx.file.endsWith(".ts2")) return;
      // getModulesByFile returns every module for this file regardless of query,
      // so this catches the compiled `...?import&vault` module. Returning it
      // makes Vite re-run our load() and push the new bytes to the client.
      const mods = ctx.server.moduleGraph.getModulesByFile(ctx.file);
      return mods && mods.size ? [...mods] : undefined;
    },

    async buildEnd() {
      if (rotateSeed && ledger.length) {
        const out = isAbsolute(manifest) ? manifest : resolve(root, manifest);
        await writeFile(
          out,
          JSON.stringify({ generatedAt: new Date().toISOString(), modules: ledger }, null, 2),
        );
      }
      // M54: write the protection report (what obfuscation was applied per
      // module) when report:true. The limits note travels WITH the data so the
      // file can't be read as an over-claim.
      if (report && reports.length) {
        const out = isAbsolute(reportFile) ? reportFile : resolve(root, reportFile);
        await writeFile(
          out,
          JSON.stringify(
            {
              generatedAt: new Date().toISOString(),
              metric: "obfuscation applied per module (counts, not a de-obfuscation cost)",
              limits:
                "Obfuscation raises the cost of STATIC analysis; it does not make analysis " +
                "impossible. Runtime dynamic tracing (observing the VM instruction by " +
                "instruction) is NOT prevented. See docs/security.md §7.",
              modules: reports,
            },
            null,
            2,
          ),
        );
        console.error(`[ts2vault] wrote protection report: ${out}`);
      }
    },

    configureServer(server) {
      // Load the VM wasm once at server start so it is ready before the first
      // ?vault module's fetch fires (no race, no 404-until-compiled window).
      const readyP = readFile(wasmLocation())
        .then((b) => (devWasmBytes = b))
        .catch((e) => {
          server.config.logger.error(
            `[ts2vault] could not read VM wasm at ${wasmLocation()}: ${e.message}`,
          );
        });
      server.middlewares.use(async (req, res, next) => {
        if (req.url && req.url.split("?")[0] === DEV_WASM_URL) {
          await readyP;
          if (!devWasmBytes) {
            res.statusCode = 404;
            res.end("ts2vault: wasm not available");
            return;
          }
          res.setHeader("Content-Type", "application/wasm");
          res.end(devWasmBytes);
          return;
        }
        next();
      });
    },
  };
}

// M37: produce the srcMap to emit into the virtual module. In a production
// build the table is passed through verbatim (`{pc, line, col}` only — no source
// text ever ships). In DEV, each entry is augmented with `text`: the raw .ts2
// source line it points at, so the runtime can render a code frame (line + caret)
// on a trap, the way the M35 overlay shows compile errors. `line` is 1-based and
// indexes into the physical source lines; a trailing CR (CRLF source) is dropped
// so the frame renders cleanly. A line out of range (defensive) just omits text.
export function emitSrcMap(srcMap, source, isBuild) {
  const table = srcMap || [];
  if (isBuild) return table;
  const lines = String(source).split("\n");
  return table.map((e) => {
    const raw = lines[e.line - 1];
    if (raw === undefined) return e;
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    return { ...e, text };
  });
}

// M54: render a compiler protection report into a short, honest terminal summary.
// It reports WHAT the obfuscation applied (counts the compiler already computed),
// asserts the "no plaintext immediates survive" invariant, and ALWAYS prints the
// dynamic-tracing caveat — it never estimates a de-obfuscation cost in time/money.
// Exported for direct testing.
export function formatReport(file, r) {
  const name = basename(file);
  const on = (b) => (b ? "on" : "off");
  // Fixed-width labels so the colons line up in a terminal.
  const row = (label, value) => `  ${label.padEnd(24)}: ${value}`;
  const lines = [
    `[ts2vault] ${name} — protection report (${r.realOps} real ops protected)`,
    row("control-flow flattening", on(r.flattenEnabled)),
    row("MBA substitutions", String(r.mbaRewrites)),
    row("handler fusion (FUSE)", String(r.fuseEmitted) + (r.fuseEnabled ? "" : " (disabled)")),
    row(
      "constants split",
      `${r.constsSplit} → ${r.splitLeaves} leaf addends (depth ≤ ${r.splitDepth})`,
    ),
    row("dummy-op weave", String(r.weaveSnippets) + (r.weaveEnabled ? "" : " (disabled)")),
    row(
      "constants interned",
      `${r.poolSize} (masked pool); plaintext immediates surviving: ${r.plaintextImmediates}`,
    ),
    row("opcode permutation", `per-build (layout seed 0x${(r.layoutSeed >>> 0).toString(16)})`),
    row("at-rest encryption", r.encryption),
    row("bytecode version", `v${r.bytecodeVersion}  (code region ${r.codeBytes} bytes)`),
    row(
      "--- honest limit ---",
      "dynamic per-instruction tracing is NOT prevented (security.md §7)",
    ),
  ];
  return lines.join("\n");
}

// Dev-server URL for the VM wasm. A fixed path keeps the emitted JS simple; the
// bytes are served from memory by configureServer.
const DEV_WASM_URL = "/@ts2vault/vm.wasm";
let devWasmBytes = null;
