// @ts2vault/vite — the one piece of wiring an app needs.
//
// With this plugin installed, an app writes its game logic in a typed .ts2
// module and imports it with the `?vault` query:
//
//     import logic from "./game.ts2?vault";
//     const vm = useVaultCanvas(logic, { width, height, initial });
//
// The returned `logic` object carries EVERYTHING the runtime needs — the
// encrypted bytecode, the build seed, the state-slot name map, AND where to get
// the VM wasm — so the app never hand-wires `fetch(wasmUrl)` or threads the seed by
// hand. The plaintext .ts2 never reaches the browser; only the encrypted bytes
// (base64 in the emitted JS) and the opaque wasm do.
//
// Options (all optional):
//   wasm        "plain" | "obfuscated" | "<absolute-or-cwd-relative path>"
//               Which VM wasm to ship. "plain" (default) uses the prebuilt wasm
//               SHIPPED inside this package (resolved relative to the package,
//               so it works with no crate checkout; in this monorepo it uses
//               the crate build if the bundled copy isn't there or was built
//               with another key). "obfuscated" uses the crate/Docker build
//               output. A string path uses that file verbatim. Default: "plain".
//               Whichever it is, the build loads what it compiled into it and
//               fails if that does not work (see vm.js).
//   wasmPath    Explicit override for where to find the wasm, regardless of the
//               `wasm` mode's default location. Useful for custom build dirs.
//   rotateSeed  If true, pick fresh random seeds PER BUILD (crypto + layout +
//               flatten + hash) so two builds of the same source are different
//               blobs, and a manifest of the seeds is written (see `manifest`).
//               If false (default), the compiler still randomizes per invocation.
//   manifest    Path to write a JSON seed ledger to when rotateSeed is on.
//               Default: "ts2vault-build-manifest.json" in the project root. It
//               is private build output: the seeds in it help an analyst.
//   profile     Build-wide protection-STRENGTH preset: "none" | "light" |
//               "balanced" (default) | "max". Expands to the obfuscation dials
//               below. A strength dial on the one VM, not a different VM/cipher.
//   overrides   Per-file profile selection: an array of
//               { include?, exclude?, profile?, ...dials } where include/exclude
//               are Vite createFilter patterns (glob/RegExp) matched on the .ts2
//               path; the first match wins. Lets a sensitive core be "max" while
//               the rest stays "light" — the honest "role-based VM".
//   flatten     Passed through to the compiler. Overrides the profile's choice.
//               false emits straight-line bytecode for debugging.
//   weave, weaveRate, fuse, fuseRate, splitDepth
//               Passed through to the compiler; each overrides the profile's
//               value. Lower rates / shallower split mean a smaller and faster
//               module with less obfuscation in it.
//   srcMap      Whether the module carries the table that turns a trap into a
//               .ts2 line. Default: in dev only. The table tells the code that
//               came from the source apart from the decoys, so a production
//               build leaves it empty unless this is true.

import { readFile, writeFile } from "node:fs/promises";
import { resolve, isAbsolute, basename, posix, relative } from "node:path";
import { createFilter } from "vite";
import { compile, parseU32, DEFAULT_KEY_B, resolveProfile, PROFILE_NAMES } from "./compiler.js";
import { selectVm, opens } from "./vm.js";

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

// The VM wasm in development, as a module of its own: `export default` its bytes.
// No URL is involved, so it does not matter who is asking. Vitest runs modules
// without serving any URL, and on a page rendered by another server a path like
// "/vm.wasm" would lead to that server.
const DEV_VM = "virtual:ts2vault/vm";
const DEV_VM_ID = `\0${DEV_VM}`;

// JS source for the bytes of a base64 string held in the variable `name`.
const decoded = (name) => `(typeof atob === "function"
  ? Uint8Array.from(atob(${name}), c => c.charCodeAt(0))
  : Uint8Array.from(Buffer.from(${name}, "base64")))`;

/**
 * Stands for the URL of the VM until the names of the output files are known. What
 * follows it is Rollup's reference to the file.
 */
const VM_URL = "__TS2VAULT_VM_URL__";

const NAME = "vite-plugin-ts2vault";

// Vite bundles every web worker apart, with plugins of its own, but the seed ledger
// and the report are about the whole app. So the instance of a worker adds to the
// lists of the one that builds the page, found by the page's config.
const listsOf = new WeakMap();

function rnd() {
  return (Math.random() * 0xffffffff) >>> 0;
}

/**
 * @param {{
 *   wasm?: "plain"|"obfuscated"|string,
 *   wasmPath?: string,
 *   rotateSeed?: boolean,
 *   manifest?: string,
 *   profile?: "none"|"light"|"balanced"|"max",
 *   overrides?: Array<{ include?: string|RegExp|Array<string|RegExp>,
 *     exclude?: string|RegExp|Array<string|RegExp>,
 *     profile?: "none"|"light"|"balanced"|"max",
 *     flatten?: boolean, weave?: boolean, weaveRate?: number,
 *     fuse?: boolean, fuseRate?: number, splitDepth?: number }>,
 *   flatten?: boolean,
 *   weave?: boolean,
 *   weaveRate?: number,
 *   fuse?: boolean,
 *   fuseRate?: number,
 *   splitDepth?: number,
 *   srcMap?: boolean,
 *   keyB?: number|string,
 *   nonce?: number|string,
 *   allowDefaultKeyB?: boolean,
 *   report?: boolean,
 *   reportFile?: string,
 * }} [opts]
 *   `profile` (M83, default "balanced") is the build-wide protection-STRENGTH
 *   preset — "none" | "light" | "balanced" | "max" — expanding to the obfuscation
 *   dials (flatten/weave/fuse/split). It is a strength dial on the one VM, not a
 *   different VM or cipher (docs/security.md §10). `overrides` applies a different
 *   profile (or dials) to .ts2 files matched by path, so a sensitive core can get
 *   `max` while the rest stays light: each entry is
 *   `{ include?, exclude?, profile?, ...dials }`, include/exclude are Vite
 *   createFilter patterns (glob or RegExp) matched against the absolute .ts2 path,
 *   and the FIRST matching override wins. An unknown profile or a malformed
 *   override fails the build. Any individual dial (flatten/weave/weaveRate/fuse/
 *   fuseRate/splitDepth), build-wide or per-override, still wins over the profile.
 *   `keyB` is the split-key secret (M7-A) that must match the value baked into
 *   the VM wasm (its build.rs `TS2VAULT_KEY_B`). Resolution order: this option,
 *   else `process.env.TS2VAULT_KEY_B` (decimal or 0x-hex), else the compiler's
 *   shared default. For a hardened release, set the SAME value in the env for
 *   both the wasm build and this plugin; the build fails if they differ. A value
 *   that is not a whole u32 is an error, never rounded or truncated.
 *   `allowDefaultKeyB` (default false): the built-in default keyB is PUBLIC, so
 *   a production build that leaves keyB at the default, or sets it to that same
 *   value, fails closed (M39) — the split-key protection would otherwise be
 *   disabled. Set this to `true` to acknowledge the default is fine for a demo /
 *   CI / learning build. In dev (serve) the default keyB only warns, never
 *   blocks, regardless of this flag.
 *   `nonce` is the per-session key rotation (M12); it is baked into the module
 *   here and emitted on the `logic` object so the runtime applies it
 *   automatically. Default 0 (no rotation). A true per-session scheme needs a
 *   server that re-encrypts per session; this build-time option supports a
 *   per-build/per-release nonce. Resolution: this option, else
 *   `process.env.TS2VAULT_NONCE` (decimal or 0x-hex), else 0.
 *   `srcMap` (default: true in dev, false in a production build): emit the table
 *   from VM code offsets to `.ts2` line and column. It lists only code that came
 *   from the source, never decoys or woven filler, so whoever has decoded the
 *   bytecode can use it to separate the two. Without it a trap still reports its
 *   name and VM offset (`pc`), but no line. `true` ships positions in production
 *   too (never source text); `false` leaves the table out in dev as well.
 *   `report` (default false): emit a protection report. When on, each compiled
 *   module logs a summary of the obfuscation actually applied to it (VM ops,
 *   MBA, FUSE, const splits, pool size, surviving plaintext immediates) to
 *   stderr, and an aggregated JSON file is written to `reportFile` in buildEnd.
 *   It is a pure side channel — enabling it does NOT change the emitted bytes —
 *   and it counts what was applied: not a measure of how hard the result is to
 *   break, no asserted de-obfuscation cost, and dynamic per-instruction tracing is
 *   not prevented.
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
    profile,
    overrides = [],
    flatten,
    weave,
    weaveRate,
    fuse,
    fuseRate,
    splitDepth,
    srcMap: wantSrcMap,
    keyB,
    nonce,
    allowDefaultKeyB = false,
    report = false,
    reportFile = "ts2vault-protection-report.json",
  } = opts;

  // M83: resolve the protection shape per .ts2 file. `profile` (default
  // "balanced") is the build-wide baseline; `overrides` lets a file match a
  // heavier or lighter profile by path (the honest "role-based VM": a strength
  // dial per role, on the one VM). Each override is
  //   { include, exclude, profile?, flatten?, weave?, weaveRate?, fuse?, fuseRate?, splitDepth? }
  // where include/exclude are Vite createFilter patterns (glob or RegExp) matched
  // against the absolute .ts2 path. The FIRST override whose filter matches wins;
  // its explicit dials override its (or the base) profile. Validate everything up
  // front so a typo in a profile name or a malformed override fails the build
  // immediately, not silently.
  if (profile !== undefined && !PROFILE_NAMES.includes(profile)) {
    throw new Error(
      `[ts2vault] unknown { profile }: ${JSON.stringify(profile)}; expected one of ${PROFILE_NAMES.join(", ")}`,
    );
  }
  if (!Array.isArray(overrides)) {
    throw new Error(
      "[ts2vault] { overrides } must be an array of { include/exclude, profile, ... }",
    );
  }
  const compiledOverrides = overrides.map((ov, i) => {
    if (!ov || typeof ov !== "object") {
      throw new Error(`[ts2vault] overrides[${i}] must be an object`);
    }
    if (ov.include === undefined && ov.exclude === undefined) {
      throw new Error(
        `[ts2vault] overrides[${i}] needs an { include } or { exclude } pattern (glob or RegExp)`,
      );
    }
    if (ov.profile !== undefined && !PROFILE_NAMES.includes(ov.profile)) {
      throw new Error(
        `[ts2vault] overrides[${i}].profile is ${JSON.stringify(ov.profile)}; expected one of ${PROFILE_NAMES.join(", ")}`,
      );
    }
    // createFilter(include, exclude): with include undefined it matches everything
    // not excluded; so require include when there is no exclude (checked above).
    return { filter: createFilter(ov.include, ov.exclude), ov };
  });

  // Resolve the obfuscation dials for one .ts2 file: the first matching override's
  // profile (else the build-wide `profile`), then that override's explicit dials,
  // then the build-wide explicit dials (so a top-level `fuseRate` still applies
  // unless an override sets its own). resolveProfile() lives in the compiler, so
  // the plugin and compile() agree on exactly what a profile means.
  const shapeFor = (file) => {
    const hit = compiledOverrides.find(({ filter }) => filter(file));
    const name = hit?.ov.profile ?? profile; // may be undefined -> compiler default
    const dials = {};
    for (const dial of ["flatten", "weave", "weaveRate", "fuse", "fuseRate", "splitDepth"]) {
      // build-wide explicit dial first, then the override's own (override wins)
      const buildWide = { flatten, weave, weaveRate, fuse, fuseRate, splitDepth }[dial];
      if (buildWide !== undefined) dials[dial] = buildWide;
      if (hit && hit.ov[dial] !== undefined) dials[dial] = hit.ov[dial];
    }
    // Resolve here too, so the ledger/report records the concrete shape; compile()
    // resolves again from (profile + dials), landing on the same values.
    const resolved = resolveProfile(name, dials);
    return { name: name ?? "balanced", resolved };
  };

  // Resolve keyB and nonce once: explicit option > env > default. An invalid
  // value stops the build here. Going on with a mangled key would ship modules
  // the VM cannot open, and going on with nonce 0 would silently drop the key
  // rotation somebody asked for.
  const { TS2VAULT_KEY_B, TS2VAULT_NONCE } = process.env;
  const optionKeyB = parseU32(keyB, "[ts2vault] the { keyB } option");
  const resolvedKeyB =
    optionKeyB ?? parseU32(TS2VAULT_KEY_B, "[ts2vault] TS2VAULT_KEY_B") ?? DEFAULT_KEY_B;
  const usesDefaultKeyB = resolvedKeyB === DEFAULT_KEY_B;
  const resolvedNonce =
    parseU32(nonce, "[ts2vault] the { nonce } option") ??
    parseU32(TS2VAULT_NONCE, "[ts2vault] TS2VAULT_NONCE") ??
    0;

  let root = process.cwd();
  let isBuild = false;
  /** the resolved config of the bundle this instance works on */
  let bundle = {};
  /**
   * Filled as modules compile: the seed ledger of this build and (M54) the
   * protection reports of its modules (report: true). `written` is when the last
   * write to their files is done.
   */
  let lists = { ledger: [], reports: [], written: Promise.resolve() };
  let notice = (msg) => console.warn(msg);
  /** the checked VM wasm this build ships, as a promise (chosen once) */
  let vmP = null;
  /** id of a .ts2 imported without ?vault -> the path as written, and the importing file */
  const bareImports = new Map();
  const getVm = () => {
    vmP ??= selectVm(
      { wasm, wasmPath, root },
      {
        keyB: resolvedKeyB,
        keySource: usesDefaultKeyB
          ? "the public default key"
          : optionKeyB !== undefined
            ? "the key from the { keyB } option"
            : "the key from TS2VAULT_KEY_B",
        notice: (msg) => notice(`[ts2vault] ${msg}`),
      },
    );
    vmP.catch(() => {}); // reported by whoever awaits it
    return vmP;
  };

  /** A path as developers know it: from the project root, with "/". */
  const fromRoot = (file) => relative(root, file).replaceAll("\\", "/");
  const explainBareImport = (file) => {
    const { source, importer } = bareImports.get(file) ?? {};
    let path = source;
    // An alias has already been replaced by a full path here, which nobody would write.
    // Vite also takes a path from the project root.
    if (!source || isAbsolute(source)) path = `/${fromRoot(file)}`;
    const where = importer ? ` in ${fromRoot(importer)}` : "";
    return (
      `[ts2vault] ${basename(file)} is imported without "?vault"${where}, so it is not compiled.\n` +
      `  Write the import like this:\n\n    import logic from "${path}?vault";\n`
    );
  };

  // Several workers can finish at the same moment, so the instances write in turn.
  const save = (file, contents) => {
    const write = () => writeFile(file, JSON.stringify(contents(), null, 2));
    lists.written = lists.written.then(write, write);
    return lists.written;
  };

  return {
    name: NAME,
    enforce: "pre",

    // Vite does not use an app's plugins for its web workers. If the app does list
    // this one in worker.plugins, that instance comes first and does the work.
    config: () => ({ worker: { plugins: () => [ts2vault(opts)] } }),

    configResolved(config) {
      bundle = config;
      if (config.isWorker) lists = listsOf.get(config.mainConfig) ?? lists;
      else listsOf.set(config, lists);
      // Vite 4 has a plain array here, made before it asked config() above.
      const workerPlugins = config.worker?.plugins;
      if (!config.isWorker && Array.isArray(workerPlugins)) {
        if (!workerPlugins.some((p) => p.name === NAME)) {
          const forWorkers = ts2vault(opts);
          forWorkers.configResolved({ ...config, isWorker: true, mainConfig: config });
          workerPlugins.unshift(forWorkers);
        }
      }
      root = config.root || root;
      isBuild = config.command === "build";
      if (config.logger) notice = (msg) => config.logger.warn(msg);
      vmP = null; // the location depends on root
    },

    async buildStart() {
      // Fail early and clearly if the VM wasm can't be found, or can't open what
      // this build encrypts: the first is what a new user gets wrong, the second
      // what goes wrong when the key is changed on one side only. An app that
      // builds fine and then fails for every visitor is far worse. (Again on
      // each rebuild in watch mode, because the VM may have been rebuilt too.)
      vmP = null;
      try {
        await getVm();
      } catch (e) {
        this.error(`[ts2vault] ${e.message}`);
      }

      // Split-key hardening (M39): `keyB` (M7-A) is the secret half of the key,
      // embedded in the VM wasm. When it is left at the compiler's shared
      // DEFAULT_KEY_B, that value is PUBLIC (it ships in the open-source tree),
      // so the split-key defense is effectively disabled — an attacker who has
      // the bundle can reconstruct the key. That is just as true when somebody set
      // the default value explicitly (say, from a copied .env template).
      //
      // In a PRODUCTION build we fail closed: refuse to emit a release that
      // silently has no split-key secret. `allowDefaultKeyB: true` opts out
      // (CI, demos, learning). In dev (serve) we only warn, so the inner loop is
      // never blocked. Setting TS2VAULT_KEY_B (here AND in the wasm build) or
      // passing { keyB } satisfies the check.
      if (usesDefaultKeyB && !allowDefaultKeyB) {
        const given = optionKeyB !== undefined || TS2VAULT_KEY_B?.trim();
        const msg =
          `[ts2vault] keyB is ${given ? "set to" : "left at"} the built-in default, which is PUBLIC — the split-key\n` +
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

    async resolveId(source, from) {
      if (source === DEV_VM) return DEV_VM_ID;
      if (!from || !source.endsWith(".ts2")) return null;
      // Not for us, but load() can only show the right import if it knows this one.
      const found = await this.resolve(source, from, { skipSelf: true });
      // In dev Vite asks again, by the full path. It then says index.html for want of
      // an importer.
      const known = resolve(from) !== resolve(root, "index.html");
      if (found && known) bareImports.set(found.id, { source, importer: from.split("?")[0] });
      return found;
    },

    async load(id) {
      if (id === DEV_VM_ID) {
        const { bytes } = await getVm();
        const b64 = Buffer.from(bytes).toString("base64");
        return `const _b64 = "${b64}";\nexport default ${decoded("_b64")};\n`;
      }
      const file = vaultTarget(id);
      if (!file) {
        // It would go on to a JavaScript parser, which stops at the first type with a
        // message that does not say what is wrong. (An import with another query, such
        // as ?raw, is meant for somebody else.)
        if (id.endsWith(".ts2")) this.error({ message: explainBareImport(id), id });
        return null;
      }
      // Rollup only knows the id with its query, which is not a file on disk, so
      // `vite build --watch` would not notice an edit.
      this.addWatchFile?.(file);
      const source = await readFile(file, "utf8");

      // Per-build seed selection. When rotateSeed is on we choose the seeds here
      // (and record them) so the whole build uses a known, logged set; otherwise
      // we let the compiler randomize (still different every build). It has to be
      // EVERY seed compile() would otherwise draw: with one missing, the ledger
      // cannot reproduce the module.
      const seeds = rotateSeed
        ? { seed: rnd(), layoutSeed: rnd(), flattenSeed: rnd(), hashSeed: rnd() }
        : {};

      // M83: resolve this file's protection profile + dials (base profile or a
      // matching override). The resolved concrete dials are recorded in the ledger
      // so a build is reproducible, and passed to compile() alongside the profile
      // name (the dials win in compile(), so the two always agree).
      const { name: profileName, resolved } = shapeFor(file);
      const shape = { profile: profileName, ...resolved };
      const compileOpts = { ...seeds, ...shape, keyB: resolvedKeyB, nonce: resolvedNonce };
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
        nonce: usedNonce,
        globals,
        globalIndex,
        srcMap,
        report: moduleReport,
      } = compiled;

      // The key is known to match by now, so this should never fail. Loading the
      // module takes a fraction of a millisecond, and it is the difference between
      // "should work" and "was seen to load".
      const { path: vmPath, bytes: vmBytes, vm } = await getVm();
      if (!opens(vm, compiled)) {
        this.error({
          message:
            "[ts2vault] the VM cannot load the module compiled from this file, although it did " +
            "load a small test module with the same key. That is a bug in ts2vault, please report it.",
          id: file,
        });
      }

      // The pc→source table is a development aid, so a production build leaves it
      // empty unless asked: only instructions lowered from the source have an
      // entry, which makes the table a list of what is NOT a decoy arm or woven
      // filler. In dev each entry also gets the text of its source line, so that a
      // trap can be shown as a code frame like a compile error (M37); a production
      // build never contains source text, even with `srcMap: true`.
      const outSrcMap = (wantSrcMap ?? !isBuild) ? emitSrcMap(srcMap, source, isBuild) : [];

      if (rotateSeed) {
        // Named like compile()'s options, so that an entry can be passed to it.
        lists.ledger.push({
          source: file,
          ...seeds,
          ...shape,
          nonce: usedNonce >>> 0,
          // Not the key itself: together with `seed`, which is in the bundle, it
          // decrypts the module. (No hash of it either; all 32-bit values are tried
          // in seconds.)
          defaultKeyB: usesDefaultKeyB,
        });
      }

      // M54: protection report — surface WHAT the obfuscator applied so a
      // developer can ship with confidence and defend the choice. The numbers are
      // a side channel (never in the module bytes). Print a per-module summary and
      // collect it; buildEnd writes the JSON. Honest by construction: it reports
      // what was applied and ALWAYS prints the dynamic-tracing caveat — it never
      // estimates a de-obfuscation cost in time or money.
      if (report && moduleReport) {
        lists.reports.push({ source: file, ...moduleReport });
        // stderr, so machine-readable stdout (e.g. `npm pack --json`) stays clean.
        console.error(formatReport(file, moduleReport));
      }

      // In a build the VM wasm goes through Rollup's asset pipeline (hashed file
      // name), and the app gets a URL it can fetch. In dev it gets the bytes.
      let wasmRef;
      if (isBuild) {
        const refId = this.emitFile({
          type: "asset",
          name: basename(vmPath),
          source: vmBytes, // the very bytes that were checked
        });
        // import.meta.ROLLUP_FILE_URL_<ref> is rewritten to the final URL. In the format
        // Vite gives workers by default, that URL is computed from `document`, which a
        // worker does not have: there renderChunk() below writes it. From 8.3 on Vite
        // does so itself, and knows about more options.
        const viteDoes = () =>
          bundle.plugins.some((p) => p.name === "vite:asset" && p.resolveFileUrl);
        if (bundle.isWorker && !viteDoes()) {
          wasmRef = VM_URL + refId;
        } else {
          wasmRef = `import.meta.ROLLUP_FILE_URL_${refId}`;
        }
      } else {
        wasmRef = "_vm";
      }

      const b64 = Buffer.from(module).toString("base64");
      const indexEntries = [...globalIndex.entries()];
      return `${isBuild ? "" : `import _vm from "${DEV_VM}";`}
const _b64 = "${b64}";
const _bin = ${decoded("_b64")};
export const module = _bin;
export const seed = ${seed >>> 0};
// Per-session key rotation (M12). The runtime passes this to the VM's loader so
// decryption uses key_schedule3(seed, keyB, nonce). 0 = no rotation.
export const nonce = ${usedNonce >>> 0};
export const globals = ${JSON.stringify(globals)};
export const globalIndex = new Map(${JSON.stringify(indexEntries)});
// VM code offset -> .ts2 position, for trap reports. Empty in a production build
// unless the plugin was given { srcMap: true }.
export const srcMap = ${JSON.stringify(outSrcMap)};
// Which .ts2 this is, for messages. A production build does not say, but it has the
// export, because importing one that is missing would stop the build.
export const file = ${isBuild ? "undefined" : JSON.stringify(fromRoot(file))};
// The VM wasm, as a function returning its URL (in dev, its bytes): nothing is
// fetched or even resolved until loadVm() calls it, so importing this module is
// safe on a server, and it can be loaded again for every mount. Passing the whole
// logic object to useVault/useVaultCanvas wires this automatically.
export const wasm = () => ${wasmRef};
export default { module, seed, nonce, globals, globalIndex, srcMap, wasm${isBuild ? "" : ", file"} };
`;
    },

    // The URL of the VM in a worker.
    renderChunk(code, chunk, { format }) {
      if (!code.includes(VM_URL)) return null;
      // Only the references in this chunk: one instance can serve several workers, and
      // Rollup does not know the files of another bundle.
      code = code.replace(new RegExp(`${VM_URL}([\\w$]+)`, "g"), (_, ref) => {
        const fileName = this.getFileName(ref);
        // With an absolute base, say where the file is, as Vite does for other assets. An
        // inline worker has no address that a relative path could start from.
        if (/^(\/|https?:)/.test(bundle.base)) return JSON.stringify(bundle.base + fileName);
        const path = JSON.stringify(posix.relative(posix.dirname(chunk.fileName), fileName));
        const from = format === "es" ? "import.meta.url" : "self.location.href";
        return `new URL(${path}, ${from}).href`;
      });
      return { code, map: null }; // nothing after it on its line that a map could be about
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
      if (rotateSeed && lists.ledger.length) {
        await save(isAbsolute(manifest) ? manifest : resolve(root, manifest), () => ({
          generatedAt: new Date().toISOString(),
          note:
            "Private build output: do not deploy it. The split key (keyB) is not recorded; " +
            "to reproduce a module, call compile() of the same ts2vault version on the same " +
            "source, with its entry below and your own keyB as the options.",
          modules: lists.ledger,
        }));
      }
      // M54: write the protection report (what obfuscation was applied per
      // module) when report:true. The limits note travels WITH the data so the
      // file can't be read as an over-claim.
      if (report && lists.reports.length) {
        const out = isAbsolute(reportFile) ? reportFile : resolve(root, reportFile);
        await save(out, () => ({
          generatedAt: new Date().toISOString(),
          metric: "obfuscation applied per module (counts, not a de-obfuscation cost)",
          limits:
            "Obfuscation raises the cost of STATIC analysis; it does not make analysis " +
            "impossible. Runtime dynamic tracing (observing the VM instruction by " +
            "instruction) is NOT prevented. See docs/security.md §7.",
          modules: lists.reports,
        }));
        console.error(`[ts2vault] wrote protection report: ${out}`);
      }
    },

    // Vitest keeps transformed modules on disk and reuses them while the file is
    // the same. What these two contain depends on the key, the options and the VM as
    // well, and a module encrypted with one key does not open in a VM with another.
    configureVitest(context) {
      const define =
        context.defineCacheKeyGenerator ?? context.experimental_defineCacheKeyGenerator;
      define?.(({ id }) => (id === DEV_VM_ID || vaultTarget(id) ? false : undefined));
    },
  };
}

// M37: produce the srcMap to emit into the virtual module, once it has been
// decided that there is one. In a production build the table is passed through
// verbatim (`{pc, line, col}` only — no source text ever ships). In DEV, each entry is augmented with `text`: the raw .ts2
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
    // With flattening on, realOps includes the dispatcher and the decoy arms.
    `[ts2vault] ${name} — protection report (${r.realOps} VM ops${r.flattenEnabled ? ", dispatcher and decoys included" : ""})`,
    row("profile", r.profile),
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
