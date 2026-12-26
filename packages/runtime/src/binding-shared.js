// Framework-agnostic helpers shared by the ts2vault framework bindings
// (React/Vue/Svelte). None of this touches a framework — it is the plain logic
// each binding wraps in that framework's reactivity, kept in one place so the
// behavior stays identical. The canvas loop is in canvas-driver.js.

import { VaultModule, classifyTrap, formatTrapFrame } from "./index.js";

// Both binding entry points accept the single `logic` object the @ts2vault/vite
// plugin emits (module/seed/globalIndex/wasm together), plus per-call extras
// (initial, width, height, loop, backend, callbacks) as an optional second arg.
// The legacy single-object form (everything in one object) still works:
// `normalize` detects which shape it was given.
export function normalize(logicOrOpts, extra) {
  const o = logicOrOpts || {};
  if (extra === undefined && ("initial" in o || "width" in o || "loop" in o)) {
    return o;
  }
  return { ...o, ...(extra || {}) };
}

// Instructions one tick may execute: STEP_LIMIT in crates/ts2vault-vm/src/vm.rs. A
// test compares it with what the VM does.
const STEP_LIMIT = 1_000_000;

/** The counters of a controller that has not run yet. */
export const noStats = () => ({
  ticks: 0,
  traps: 0,
  lastTrap: null,
  fps: 0,
  lastSteps: 0,
  peakSteps: 0,
  stepLimit: STEP_LIMIT,
});

// How many steps the same source takes differs between builds, by a factor of four
// and more. A program that is well within the limit here can be over it after the next
// build, so in dev a module that comes close is reported, once.
const warned = new WeakSet();
function warnOfSteps(steps, module, file) {
  if (warned.has(module)) return;
  warned.add(module);
  const n = (x) => x.toLocaleString("en-US");
  console.warn(
    `[ts2vault] ${file}: a tick took ${n(steps)} steps, and the VM stops a tick after ` +
      `${n(STEP_LIMIT)}. Another build of the same source can take several times as many, so ` +
      "it may stop with a step-limit trap in production. Do less in one tick, or spread the " +
      "work over several. getStats().peakSteps shows the highest count so far.",
  );
}

// Read the VM's state as a name->value object when a globalIndex is present,
// else as the raw slot array.
export function readState(m, globalIndex) {
  const snap = m.snapshot();
  if (!globalIndex) return snap;
  const obj = {};
  for (const [name, idx] of globalIndex) obj[name] = snap[idx];
  return obj;
}

// Enrich a classified trap (classifyTrap result) with a ready-to-print `frame`
// (M37), the `.ts2` source position the module resolved for the faulting pc (M36),
// and — when a dev build attached the source line — `srcText`, logging the frame
// to console.error so a trap is visible without any app wiring. A production
// build resolves no `text`, so nothing is logged and no source text is exposed.
//
// By default it resolves no position either. `frame` is there all the same, with
// just the trap's name, so that an app which prints it needs no second case.
//
// `file` is the path of the .ts2 source, which the plugin adds in dev, so that an app
// with several modules shows which one trapped.
export function enrichTrap(info, m, file) {
  const pos = m && m.lastTrapPos;
  const pc = m ? m.lastTrapPc : -1;
  const frame = formatTrapFrame(info.name, pos, { file });
  if (!pos) return { ...info, pc, frame };
  if (typeof pos.text === "string" && typeof console !== "undefined" && console.error) {
    console.error(frame);
  }
  const out = {
    ...info,
    pc,
    line: pos.line,
    col: pos.col,
    src: { line: pos.line, col: pos.col },
    frame,
  };
  if (typeof pos.text === "string") out.srcText = pos.text;
  return out;
}

/**
 * A plain, reactivity-free controller around one VaultModule instance. This is
 * the shared core the Vue composables and the Svelte action/store build on: it
 * owns the loaded wasm + the current module, counts ticks/traps, and exposes
 * tick/set/recover — but it holds NO framework state, so each binding decides
 * how to surface changes (a Vue ref, a Svelte store, a React useState). It is
 * exported from the package's main entry for hosts without a binding.
 *
 * The caller passes an already-loaded `vm` (from loadVm; one per controller,
 * since a VM holds one module) plus the logic's
 * module/seed/globalIndex/nonce/srcMap. `onTick` (optional) is invoked after
 * every tick with the controller, so a binding can push the new state into its
 * own reactive container.
 */
export class VaultController {
  #vm;
  #module;
  #seed;
  #globalIndex;
  #nonce;
  #srcMap;
  #file;
  #m = null;
  #initial;
  #onTrap;
  #onError;
  #onTick;
  stats = noStats();
  trap = null;

  constructor(vm, logic = {}, cbs = {}) {
    const { module, seed, globalIndex, nonce = 0, srcMap = null, file, initial } = logic;
    this.#vm = vm;
    this.#module = module;
    this.#seed = seed;
    this.#globalIndex = globalIndex;
    this.#nonce = nonce;
    this.#srcMap = srcMap;
    this.#file = file;
    this.#initial = initial;
    this.#onTrap = cbs.onTrap;
    this.#onError = cbs.onError;
    this.#onTick = cbs.onTick;
    this.#instantiate(initial);
  }

  #instantiate(init) {
    const m = VaultModule.create(
      this.#vm,
      this.#module,
      this.#seed,
      this.#globalIndex,
      this.#nonce,
      this.#srcMap,
    );
    // Before seeding: create() already replaced the previous module, so if a
    // name in `init` is unknown the old one must not stay in use.
    this.#m = m;
    if (init) for (const [k, v] of Object.entries(init)) m.set(k, v);
  }

  get module() {
    return this.#m;
  }

  get globalIndex() {
    return this.#globalIndex;
  }

  /** Current state as a name->value object (or the raw slot array). */
  snapshot() {
    return readState(this.#m, this.#globalIndex);
  }

  /** Write a slot by name. Returns this for chaining. */
  set(name, v) {
    if (this.#m) this.#m.set(name, v);
    return this;
  }

  get(name) {
    return this.#m ? this.#m.get(name) : undefined;
  }

  drawCommands() {
    return this.#m ? this.#m.drawCommands() : [];
  }

  /**
   * Advance the VM one tick. A trapped VM stays trapped until recover(). A
   * thrown JS error (not a VM trap) is surfaced via onError and returns
   * "error". On a trap, records it, calls onTrap, and leaves the VM halted.
   */
  tick() {
    const m = this.#m;
    if (!m) return "no-module";
    if (this.trap) return this.trap;
    let r;
    try {
      r = m.tick();
    } catch (e) {
      this.#onError?.(e);
      return "error";
    }
    const steps = m.lastTickSteps;
    this.stats.lastSteps = steps;
    this.stats.peakSteps = Math.max(this.stats.peakSteps, steps);
    if (r === "ok") {
      this.stats.ticks++;
      // Only a module from the dev server names its file.
      if (this.#file && steps > STEP_LIMIT / 4) warnOfSteps(steps, this.#module, this.#file);
    } else {
      this.stats.traps++;
      this.stats.lastTrap = enrichTrap(classifyTrap(r), m, this.#file);
      this.trap = r;
      this.#onTrap?.(this.stats.lastTrap);
    }
    this.#onTick?.(this, r);
    return r;
  }

  /**
   * Rebuild a fresh VM from the same module, reseed slots (the given `init`,
   * else the controller's original `initial`), and clear the trap. Returns
   * "ok".
   */
  recover(init) {
    this.#instantiate(init ?? this.#initial);
    this.stats.lastTrap = null;
    this.trap = null;
    this.#onTick?.(this, "ok");
    return "ok";
  }

  getStats() {
    return { ...this.stats };
  }
}
