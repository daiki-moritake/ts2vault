// ts2vault runtime — loads the VM wasm and exposes a tiny, name-free boundary.
//
// The wasm exports are single letters (c/d/e/f/g) and all data crosses as raw
// bytes in linear memory. This module wraps them into a VaultModule object. The
// *app* still thinks in named state slots, but those names live only here on the
// JS side; nothing named ever crosses into the wasm.

/**
 * Trap codes returned by the VM's tick (mirror of lib.rs trap_code()).
 */
export const TRAP = {
  0: "ok",
  1: "bad-magic",
  2: "bad-version",
  3: "truncated",
  4: "stack-underflow",
  5: "stack-overflow",
  6: "bad-global",
  7: "bad-const",
  8: "bad-jump",
  9: "div-by-zero",
  10: "unknown-opcode",
  11: "step-limit",
  12: "draw-overflow",
  13: "bad-digest",
  14: "call-overflow",
  15: "bad-frame",
  "-1": "no-module",
};

// Structured trap metadata (M23) so a host can react instead of guessing from a
// string. `kind`:
//   "load"  — the module could not be decrypted/parsed/verified. Rebuilding it
//             from the same bytes reproduces the same failure, so recover() will
//             NOT help; the module or its seed/keyB/nonce is wrong.
//   "logic" — the VM started running but a tick hit a limit or an illegal op.
//   "host"  — no module is loaded (a usage error on the JS side).
// `recoverable` is true exactly when a fresh VM reseeded from a clean state can
// reasonably continue — i.e. a per-tick logic overrun, not a corrupt module or a
// codegen-level invariant break (bad-jump/unknown-opcode/bad-frame/bad-const
// mean the bytecode itself is wrong, so a rebuild repeats it).
const TRAP_META = {
  ok: { kind: "ok", recoverable: true, message: "no trap" },
  "bad-magic": {
    kind: "load",
    recoverable: false,
    message: "not a ts2vault module (bad magic); check the seed/keyB/nonce used to decrypt",
  },
  "bad-version": {
    kind: "load",
    recoverable: false,
    message: "bytecode version mismatch; rebuild with a matching compiler/VM",
  },
  truncated: { kind: "load", recoverable: false, message: "module bytes are truncated or corrupt" },
  "bad-const": {
    kind: "load",
    recoverable: false,
    message: "constant pool is malformed (corrupt module)",
  },
  "bad-digest": {
    kind: "load",
    recoverable: false,
    message:
      "integrity digest failed; the module's bytes were altered or cut off after the build, or changed in memory while it ran",
  },
  "stack-underflow": {
    kind: "logic",
    recoverable: true,
    message: "operand stack underflow during a tick",
  },
  "stack-overflow": {
    kind: "logic",
    recoverable: true,
    message: "operand stack overflow (STACK_CAP); deep expression/recursion",
  },
  "bad-global": {
    kind: "logic",
    recoverable: true,
    message: "out-of-range state/array access during a tick",
  },
  "bad-jump": {
    kind: "logic",
    recoverable: false,
    message: "jump target out of range (corrupt bytecode)",
  },
  "div-by-zero": {
    kind: "logic",
    recoverable: true,
    message: "division or modulo by zero during a tick",
  },
  "unknown-opcode": {
    kind: "logic",
    recoverable: false,
    message: "unknown opcode (corrupt bytecode)",
  },
  "step-limit": {
    kind: "logic",
    recoverable: true,
    message: "tick exceeded STEP_LIMIT (runaway loop); the tick was rolled back",
  },
  "draw-overflow": {
    kind: "logic",
    recoverable: true,
    message: "tick emitted more than DRAW_CAP draw words",
  },
  "call-overflow": {
    kind: "logic",
    recoverable: true,
    message: "call depth exceeded CALL_CAP (deep/infinite recursion)",
  },
  "bad-frame": {
    kind: "logic",
    recoverable: false,
    message: "call-frame invariant broken (corrupt bytecode)",
  },
  "no-module": { kind: "host", recoverable: false, message: "no module is loaded" },
};

/**
 * All trap names with their code, so a host can enumerate/table them. Frozen.
 * @type {ReadonlyArray<{ code: number, name: string, kind: string, recoverable: boolean, message: string }>}
 */
export const TRAP_INFO = Object.freeze(
  Object.entries(TRAP).map(([code, name]) =>
    Object.freeze({
      code: Number(code),
      name,
      kind: TRAP_META[name].kind,
      recoverable: TRAP_META[name].recoverable,
      message: TRAP_META[name].message,
    }),
  ),
);

/**
 * Classify a trap name (what VaultModule.tick() returns) into structured info a
 * host can branch on: `{ name, code, kind, recoverable, message }`. Unknown or
 * synthetic names (e.g. "trap-99") return a conservative, non-recoverable
 * "unknown" record rather than throwing, so a host callback is always safe.
 * @param {string} name
 * @returns {{ name: string, code: number|null, kind: string, recoverable: boolean, message: string }}
 */
export function classifyTrap(name) {
  const meta = TRAP_META[name];
  if (!meta) {
    return Object.freeze({
      name: String(name),
      code: null,
      kind: "unknown",
      recoverable: false,
      message: `unknown trap: ${name}`,
    });
  }
  const code = TRAP_INFO.find((t) => t.name === name)?.code ?? null;
  return Object.freeze({
    name,
    code,
    kind: meta.kind,
    recoverable: meta.recoverable,
    message: meta.message,
  });
}

/**
 * M37: format a trap into a developer-facing diagnostic, mirroring the M35
 * compile-error overlay but for a RUNTIME trap. Given the trap name and the
 * position {@link VaultModule#resolveSrc} resolved for the faulting pc, it
 * returns a single string:
 *
 *   [ts2vault] runtime trap: div-by-zero
 *     at <file>:5:14
 *
 *       5 |   return speed / divisor;
 *         |                 ^
 *
 * The header line (name) is always present. `at <file>:line:col` is added when a
 * position resolved; `file` is the source path if the caller passes one, else
 * `<ts2>`. The code frame (source line + caret) is added only when the position
 * carries `text` — i.e. a DEV build, where the plugin attached the source line;
 * a production build resolves `{line, col}` with no `text`, so the frame is
 * omitted and no source is ever shown. Pure; never throws.
 *
 * @param {string} name  the trap name (e.g. "div-by-zero")
 * @param {{ line: number, col: number, text?: string } | null} [pos]
 *   the resolved source position, or null when nothing mapped
 * @param {{ file?: string }} [opts]
 * @returns {string}
 */
export function formatTrapFrame(name, pos, opts = {}) {
  const file = opts.file || "<ts2>";
  const header = `[ts2vault] runtime trap: ${name}`;
  if (!pos) return header;
  const at = `  at ${file}:${pos.line}:${pos.col}`;
  if (typeof pos.text !== "string") return `${header}\n${at}`;
  // Code frame: the source line, then a caret under column `col` (1-based).
  // The gutter width tracks the line-number string so the caret lines up.
  const num = String(pos.line);
  const gutter = " ".repeat(num.length);
  const srcLine = `  ${num} | ${pos.text}`;
  // Caret column: each char of `pos.text` before the target column is kept as-is
  // only for width (tabs count as one here — a best-effort pointer). The prefix
  // is `  <num> | ` then (col-1) spaces.
  const caretPad = " ".repeat(Math.max(0, pos.col - 1));
  const caretLine = `  ${gutter} | ${caretPad}^`;
  return `${header}\n${at}\n\n${srcLine}\n${caretLine}`;
}

// Compiled VM modules, so that mounting a component again, or using one .ts2 in
// two places, neither downloads nor compiles the VM twice. Only the immutable
// compiled code is shared: every loadVm() call still gets its own Instance, and
// with it its own linear memory. A Response, a promise or a function is keyed by
// identity; a URL is keyed by its absolute form, so two .ts2 modules that point
// at the same wasm share one download.
const compiledBySource = new WeakMap();
const compiledByUrl = new Map();

function memoize(cache, key, compile) {
  const hit = cache.get(key);
  if (hit) return hit;
  const pending = compile();
  cache.set(key, pending);
  // A failure must not be remembered: the next mount or a "retry" button has to
  // be able to try again.
  pending.catch(() => {
    if (cache.get(key) === pending) cache.delete(key);
  });
  return pending;
}

const isWasm = (b) =>
  b.length >= 4 && b[0] === 0x00 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d;

// Compile, and explain the error of a page whose Content-Security-Policy forbids it. The
// browser's own message is different in each browser, and says little about the remedy.
async function compiled(compile) {
  try {
    return await compile();
  } catch (e) {
    if (!/content security policy|\bCSP\b|unsafe-eval|disallowed by embedder/i.test(e?.message))
      throw e;
    throw new Error(
      "ts2vault: this page's Content-Security-Policy does not allow WebAssembly. Add " +
        "'wasm-unsafe-eval' to its script-src, for example: script-src 'self' " +
        "'wasm-unsafe-eval'. ('unsafe-eval', which also allows eval(), is not needed.)",
      { cause: e },
    );
  }
}

async function compileResponse(res) {
  const from = res.url ? ` from ${res.url}` : "";
  if (res.ok === false) {
    throw new Error(`ts2vault: could not fetch the VM wasm${from} (HTTP ${res.status})`);
  }
  // compileStreaming accepts exactly "application/wasm" (no parameters) and
  // rejects everything else. Some hosts label .wasm differently, so read the
  // bytes in that case instead of failing on a file that is perfectly valid.
  const type = (res.headers && res.headers.get("content-type")) || "";
  if (
    typeof Response !== "undefined" &&
    res instanceof Response &&
    typeof WebAssembly.compileStreaming === "function" &&
    /^application\/wasm$/i.test(type.trim())
  ) {
    return compiled(() => WebAssembly.compileStreaming(res));
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!isWasm(bytes)) {
    // Typically a single-page-app host that answers a missing file with its
    // index.html and status 200.
    throw new Error(
      `ts2vault: the response${from} is not a wasm file (content-type: ${type || "none"})`,
    );
  }
  return compiled(() => WebAssembly.compile(bytes));
}

async function fetchVm(url) {
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new Error(`ts2vault: could not fetch the VM wasm from ${url}: ${e.message}`, {
      cause: e,
    });
  }
  return compileResponse(res);
}

function absoluteUrl(url) {
  const { location } = globalThis;
  const base =
    typeof document !== "undefined"
      ? document.baseURI
      : // A worker made from inline code has a blob: address, and nothing is relative to that.
        location?.protocol === "blob:"
        ? location.origin
        : location?.href;
  try {
    return new URL(url, base).href;
  } catch {
    return String(url); // no base to resolve against; let fetch() report it
  }
}

async function compileVm(src) {
  if (typeof src === "string" || src instanceof URL) {
    const url = absoluteUrl(src);
    return memoize(compiledByUrl, url, () => fetchVm(url));
  }
  if (typeof src === "function") {
    return memoize(compiledBySource, src, async () => compileVm(await src()));
  }
  if (src && typeof src.then === "function") {
    return memoize(compiledBySource, src, async () => compileVm(await src));
  }
  if (src && typeof src.arrayBuffer === "function") {
    return memoize(compiledBySource, src, () => compileResponse(src));
  }
  // Raw bytes. Not cached: a buffer can be modified between two calls, and
  // compiling the VM takes well under a millisecond.
  const bytes = ArrayBuffer.isView(src)
    ? new Uint8Array(src.buffer, src.byteOffset, src.byteLength)
    : new Uint8Array(src ?? 0);
  if (bytes.length === 0) {
    throw new Error(
      "ts2vault: loadVm() got no wasm. Pass `logic.wasm`, a URL, a fetch Response or the wasm bytes.",
    );
  }
  return compiled(() => WebAssembly.compile(bytes));
}

/**
 * Load the VM wasm and return a fresh, independent VM instance. Call it as often
 * as you like with the same source: the wasm is fetched and compiled once, and
 * each call gets its own memory. A failed load is not cached, so calling again
 * retries (except for a bare Response, whose body can be read only once).
 *
 * One VM holds ONE module. Call loadVm() again for each further VaultModule.
 *
 * @param {BufferSource | Response | string | URL | Promise<any> | (() => any)} wasmSource
 *   What the plugin emits as `logic.wasm` (a function returning the URL, or in dev
 *   the bytes), a URL, a fetch Response or the wasm bytes; or a promise of, or a
 *   function returning, any of these. A relative URL string is resolved against the page. The server
 *   should send `application/wasm` (it allows streaming compilation), but another
 *   content type works too.
 * @returns {Promise<{ exports: any, memory: WebAssembly.Memory }>}
 */
export async function loadVm(wasmSource) {
  const instance = await WebAssembly.instantiate(await compileVm(wasmSource), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

// The VaultModule each VM currently holds, keyed by the instance's exports. The
// wasm keeps a single program and a single state window, so loading a second
// module replaces the first one.
const loadedModule = new WeakMap();

/**
 * A loaded, running logic module. Create with VaultModule.create().
 */
export class VaultModule {
  #exports;
  #memory;
  #statePtr;
  #numGlobals;
  #globalIndex; // Map<string, number> | null
  #srcMap; // sorted-by-pc Array<{pc, line, col}> | null (M36)

  /** Count of successful ("ok") ticks run through this module (M23). */
  ticks = 0;
  /** Count of traps observed (non-"ok" tick results) (M23). */
  trapCount = 0;
  /** The most recent non-"ok" trap name, or null (M23). */
  lastTrap = null;
  /**
   * M36: diagnostics for the most recent trap. `lastTrapPc` is the VM code
   * offset of the faulting instruction (from the wasm `j()` export), or -1 when
   * no trap has occurred / the VM reports none. `lastTrapPos` is that pc mapped
   * back to a `.ts2` source position `{ line, col }` (1-based) via the build's
   * pc→source table, or null when no table was supplied or the pc can't be
   * mapped. Both are set on every non-"ok" tick and never throw.
   */
  lastTrapPc = -1;
  /** @type {{ line: number, col: number } | null} */
  lastTrapPos = null;
  /**
   * M38: number of interpreter steps (dispatched instructions) the most recent
   * tick executed, from the VM's `k()` export — a deterministic, platform-
   * independent cost measure. 0 before the first tick, and 0 if the VM predates
   * M38 (the `k()` export is optional and guarded, like `j()`). Set on every
   * tick, success or trap; reading `k()` never changes VM state.
   */
  lastTickSteps = 0;

  constructor(exports, memory, statePtr, numGlobals, globalIndex, srcMap) {
    this.#exports = exports;
    this.#memory = memory;
    this.#statePtr = statePtr;
    this.#numGlobals = numGlobals;
    this.#globalIndex = globalIndex || null;
    // M36: keep the pc→source table sorted by pc so a trap pc resolves with an
    // upper-bound binary search. compile() already emits it ascending and
    // deduped, but copy+sort defensively so a hand-built table still works.
    this.#srcMap =
      Array.isArray(srcMap) && srcMap.length > 0
        ? srcMap.slice().sort((a, b) => a.pc - b.pc)
        : null;
    // create() constructs only after the VM accepted the module, so from here on
    // the VM runs this one and any earlier VaultModule on it is out of date.
    loadedModule.set(exports, this);
  }

  // A replaced module would read, write and run the program that replaced it,
  // and report "ok" while doing so. Refuse instead of returning wrong values.
  #requireLoaded() {
    if (loadedModule.get(this.#exports) !== this) {
      throw new Error(
        "ts2vault: this VaultModule was replaced by a later VaultModule.create() on the same VM. " +
          "A VM holds one module: call loadVm() once per module.",
      );
    }
  }

  /** The 1-based `.ts2` source line of the most recent trap, or -1 (M36). */
  get lastTrapLine() {
    return this.lastTrapPos ? this.lastTrapPos.line : -1;
  }

  /**
   * M36: map a VM code offset to its `.ts2` source position using the pc→source
   * table. Returns the entry with the greatest `pc` that is ≤ the queried pc
   * (an "upper bound" search: an instruction's bytes all belong to the span its
   * first byte opened), or null when there is no table, the pc is negative, or
   * it falls before the first entry. Pure — does not touch VM state.
   *
   * M37: when the matched entry carries a `text` field (a dev build attaches the
   * source line; a production build never does), it is included so a caller can
   * render a code frame. The returned shape is therefore `{ line, col }` in
   * production and `{ line, col, text }` in dev.
   * @param {number} pc
   * @returns {{ line: number, col: number, text?: string } | null}
   */
  resolveSrc(pc) {
    const sm = this.#srcMap;
    if (!sm || pc < 0) return null;
    // Largest index whose entry.pc <= pc.
    let lo = 0;
    let hi = sm.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sm[mid].pc <= pc) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (found < 0) return null;
    const hit = sm[found];
    const pos = { line: hit.line, col: hit.col };
    // M37: a dev build attaches the source line; pass it through for framing.
    if (typeof hit.text === "string") pos.text = hit.text;
    return pos;
  }

  /**
   * Load an encrypted .b2v module into the VM. A VM holds one module: a second
   * create() on the same `vm` replaces the first (that is how recover() resets),
   * and using the replaced VaultModule then throws. Call loadVm() once for each
   * module that must stay usable.
   * @param {object} vm  result of loadVm()
   * @param {Uint8Array} encryptedModule
   * @param {number} seed  the compiler's per-build seed (unsigned 32-bit)
   * @param {Map<string,number>} [globalIndex]  name->slot map (JS side only)
   * @param {number} [nonce]  per-session key rotation (M12)
   * @param {Array<{pc:number,line:number,col:number}>} [srcMap]  M36 pc→source
   *   table from compile() (JS side only; never crosses into wasm). When given,
   *   a trap's `lastTrapPc` resolves to `lastTrapPos`/`lastTrapLine`.
   * @throws {Error}  if the VM refuses the module. The message says why, and the
   *   error's `trap` is the trap name, for classifyTrap() (undefined on a VM
   *   built before it could report the reason).
   */
  static create(vm, encryptedModule, seed, globalIndex, nonce = 0, srcMap = null) {
    const { exports, memory } = vm;
    const len = encryptedModule.length;

    // 1. reserve input scratch, copy bytes in. For a module over its size limit the VM
    // returns a null pointer. Writing there would overwrite the VM itself; d() refuses the
    // module below, like any other it cannot load.
    const inPtr = exports.c(len);
    if (inPtr !== 0) new Uint8Array(memory.buffer, inPtr, len).set(encryptedModule);

    // 2. decrypt + parse + build VM; get state window pointer. `nonce` is the
    // per-session key rotation (M12): 0 (default) reproduces the plain
    // split-key behavior; a nonzero value must match the nonce the module was
    // encrypted with, else decryption yields garbage and the VM rejects it.
    const statePtr = exports.d(inPtr, len, seed >>> 0, nonce >>> 0);
    if (statePtr === 0) {
      // `l()` says why. Like `j()` it is an additive export: a VM without it (or
      // without a reason to give) gets the general message.
      const trap = typeof exports.l === "function" ? TRAP[exports.l()] : undefined;
      if (!trap || trap === "ok") {
        throw new Error("ts2vault: module failed to load (bad bytes or seed?)");
      }
      // Decrypting with a wrong key gives noise, and the VM sees only that the
      // noise is not a module. So these causes cannot be told apart, and naming
      // one of them would send the reader the wrong way.
      const causes =
        trap === "bad-magic"
          ? ". A wrong seed, a keyB that is not the one built into the VM wasm, a wrong nonce, and bytes that are not a module all look like this"
          : "";
      const e = new Error(
        `ts2vault: module failed to load: ${trap}: ${TRAP_META[trap].message}${causes}`,
      );
      e.trap = trap;
      throw e;
    }
    const numGlobals = exports.e();
    return new VaultModule(exports, memory, statePtr, numGlobals, globalIndex, srcMap);
  }

  get numGlobals() {
    return this.#numGlobals;
  }

  /** Current i32 view over the state window. Re-created because wasm memory
   *  growth can detach the old ArrayBuffer. */
  #view() {
    this.#requireLoaded();
    return new Int32Array(this.#memory.buffer, this.#statePtr, this.#numGlobals);
  }

  /** Read a state slot by index. */
  getSlot(i) {
    return this.#view()[i];
  }

  /** Write a state slot by index. */
  setSlot(i, v) {
    this.#view()[i] = v | 0;
  }

  /** Read by declared name (requires a globalIndex map). */
  get(name) {
    const i = this.#requireIndex(name);
    return this.getSlot(i);
  }

  /** Write by declared name. */
  set(name, v) {
    const i = this.#requireIndex(name);
    this.setSlot(i, v);
    return this;
  }

  #requireIndex(name) {
    if (!this.#globalIndex) {
      throw new Error("ts2vault: no name map; use getSlot/setSlot by index");
    }
    const i = this.#globalIndex.get(name);
    if (i === undefined) throw new Error(`ts2vault: unknown state '${name}'`);
    return i;
  }

  /** Snapshot all slots as a plain array (for rendering). */
  snapshot() {
    return Array.from(this.#view());
  }

  /**
   * The draw-command buffer produced by the most recent tick, as an Int32Array
   * view over wasm memory: a flat sequence of `[tag, ...args]` records. The
   * caller (canvas driver) interprets the tags; the VM is agnostic to them.
   * Read it right after tick(); the view is re-created each call because wasm
   * memory growth can detach the old ArrayBuffer.
   */
  drawCommands() {
    this.#requireLoaded();
    const ptr = this.#exports.h();
    const len = this.#exports.i();
    if (len === 0) return new Int32Array(0);
    return new Int32Array(this.#memory.buffer, ptr, len);
  }

  /**
   * Run one tick of game logic. Syncs JS state in, runs, syncs out. Never
   * throws for a VM trap — it returns the trap name; callers classify it with
   * classifyTrap(). (It does throw when this module was replaced on its VM; see
   * create().) It also maintains `ticks`/`trapCount`/`lastTrap` counters
   * for observability (M23).
   * @returns {string} "ok" or a trap name.
   */
  tick() {
    this.#requireLoaded();
    // push JS-visible state into the VM; may relocate the window
    this.#statePtr = this.#exports.g();
    const code = this.#exports.f();
    const name = TRAP[code] ?? `trap-${code}`;
    if (name === "ok") {
      this.ticks++;
    } else {
      this.trapCount++;
      this.lastTrap = name;
      // M36: capture the faulting instruction's pc and map it to a .ts2 source
      // position. `j()` is an additive VM export; guard its presence so this
      // runtime still works against a VM built before M36 (then pc stays -1 and
      // no position is resolved). Reading j() is diagnostic — it doesn't change
      // VM state — and a thrown error here must never mask the trap, so it is
      // best-effort.
      let pc = -1;
      try {
        if (typeof this.#exports.j === "function") pc = this.#exports.j() | 0;
      } catch {
        pc = -1;
      }
      this.lastTrapPc = pc;
      this.lastTrapPos = this.resolveSrc(pc);
    }
    // M38: read the step count for this tick from the optional `k()` export.
    // Guarded (like `j()`) so a pre-M38 VM leaves `lastTickSteps` at 0 instead
    // of throwing; best-effort and diagnostic — it never affects the result.
    let steps = 0;
    try {
      if (typeof this.#exports.k === "function") steps = this.#exports.k() | 0;
    } catch {
      steps = 0;
    }
    this.lastTickSteps = steps;
    return name;
  }
}

// The framework-agnostic controller the bindings are built on, for hosts without
// one (see docs/cli.md). It lives in binding-shared.js, which imports this file;
// the cycle is harmless because neither side uses the other while loading.
export { VaultController } from "./binding-shared.js";
