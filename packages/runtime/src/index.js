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
    message: "integrity digest failed; the bytecode was altered or the key is wrong",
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
 * Instantiate the VM wasm.
 * @param {BufferSource | Response | Promise<Response>} wasmSource
 *   Either the wasm bytes (ArrayBuffer/Uint8Array) or a fetch Response.
 * @returns {Promise<{ exports: any, memory: WebAssembly.Memory }>}
 */
export async function loadVm(wasmSource) {
  let instance;
  if (typeof Response !== "undefined" && wasmSource instanceof Response) {
    ({ instance } = await WebAssembly.instantiateStreaming(wasmSource, {}));
  } else if (wasmSource && typeof wasmSource.then === "function") {
    ({ instance } = await WebAssembly.instantiateStreaming(wasmSource, {}));
  } else {
    const bytes = wasmSource instanceof Uint8Array ? wasmSource : new Uint8Array(wasmSource);
    ({ instance } = await WebAssembly.instantiate(bytes, {}));
  }
  return { exports: instance.exports, memory: instance.exports.memory };
}

/**
 * A loaded, running logic module. Create with VaultModule.create().
 */
export class VaultModule {
  #exports;
  #memory;
  #statePtr;
  #numGlobals;
  #globalIndex; // Map<string, number> | null

  /** Count of successful ("ok") ticks run through this module (M23). */
  ticks = 0;
  /** Count of traps observed (non-"ok" tick results) (M23). */
  trapCount = 0;
  /** The most recent non-"ok" trap name, or null (M23). */
  lastTrap = null;

  constructor(exports, memory, statePtr, numGlobals, globalIndex) {
    this.#exports = exports;
    this.#memory = memory;
    this.#statePtr = statePtr;
    this.#numGlobals = numGlobals;
    this.#globalIndex = globalIndex || null;
  }

  /**
   * Load an encrypted .b2v module into the VM.
   * @param {object} vm  result of loadVm()
   * @param {Uint8Array} encryptedModule
   * @param {number} seed  the compiler's per-build seed (unsigned 32-bit)
   * @param {Map<string,number>} [globalIndex]  name->slot map (JS side only)
   */
  static create(vm, encryptedModule, seed, globalIndex, nonce = 0) {
    const { exports, memory } = vm;
    const len = encryptedModule.length;

    // 1. reserve input scratch, copy bytes in
    const inPtr = exports.c(len);
    new Uint8Array(memory.buffer, inPtr, len).set(encryptedModule);

    // 2. decrypt + parse + build VM; get state window pointer. `nonce` is the
    // per-session key rotation (M12): 0 (default) reproduces the plain
    // split-key behavior; a nonzero value must match the nonce the module was
    // encrypted with, else decryption yields garbage and the digest rejects it.
    const statePtr = exports.d(inPtr, len, seed >>> 0, nonce >>> 0);
    if (statePtr === 0) {
      throw new Error("ts2vault: module failed to load (bad bytes or seed?)");
    }
    const numGlobals = exports.e();
    return new VaultModule(exports, memory, statePtr, numGlobals, globalIndex);
  }

  get numGlobals() {
    return this.#numGlobals;
  }

  /** Current i32 view over the state window. Re-created because wasm memory
   *  growth can detach the old ArrayBuffer. */
  #view() {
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
    const ptr = this.#exports.h();
    const len = this.#exports.i();
    if (len === 0) return new Int32Array(0);
    return new Int32Array(this.#memory.buffer, ptr, len);
  }

  /**
   * Run one tick of game logic. Syncs JS state in, runs, syncs out. Never
   * throws for a VM trap — it returns the trap name; callers classify it with
   * classifyTrap(). It also maintains `ticks`/`trapCount`/`lastTrap` counters
   * for observability (M23).
   * @returns {string} "ok" or a trap name.
   */
  tick() {
    // push JS-visible state into the VM; may relocate the window
    this.#statePtr = this.#exports.g();
    const code = this.#exports.f();
    const name = TRAP[code] ?? `trap-${code}`;
    if (name === "ok") {
      this.ticks++;
    } else {
      this.trapCount++;
      this.lastTrap = name;
    }
    return name;
  }
}
