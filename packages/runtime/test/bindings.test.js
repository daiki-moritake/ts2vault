// Real-VM behavior tests for the framework bindings.
//
// The React binding is already exercised end-to-end via the demo's Playwright
// suite; these cover the new shared core and the Vue/Svelte bindings by running
// them against the REAL compiled wasm VM:
//   - VaultController (the framework-agnostic core): tick/set/get/recover/trap.
//   - Vue useVault: mounted under jsdom via createApp, asserting the reactive
//     refs update after a real tick.
//   - Svelte createVault: driven through the store contract (no DOM needed),
//     asserting subscribers receive the updated view and recover clears a trap.
//
// Build the VM wasm first (npm run build:vm) — CI does this before test:js.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { compile } from "../../compiler/src/index.js";
import { loadVm } from "../src/index.js";
import { noStats, VaultController } from "../src/binding-shared.js";

const here = dirname(fileURLToPath(import.meta.url));
const WASM_PATH = resolve(
  here,
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
);

// A tiny program: score = answer==guess ? 100 : 0, plus a div we can force to
// trap for the recover tests.
const SRC = `
  let answer: i32;
  let guess: i32;
  let score: i32;
  let divisor: i32;
  let quot: i32;
  export function tick(): void {
    score = answer === guess ? 100 : 0;
    quot = 10 / divisor;
  }
`;

let WASM_BYTES;
before(async () => {
  WASM_BYTES = new Uint8Array(await readFile(WASM_PATH));
});

async function buildLogic(seed = 1) {
  const prog = compile(SRC, { seed, srcMap: false });
  // The bindings call loadVm(opts.wasm); raw bytes are accepted.
  return { ...prog, wasm: WASM_BYTES };
}

// ---- Shared core: VaultController ------------------------------------------

test("VaultController ticks, reads state, and recovers from a trap in the real VM", async () => {
  const logic = await buildLogic();
  const vm = await loadVm(WASM_BYTES);
  const traps = [];
  const ctl = new VaultController(vm, logic, { onTrap: (i) => traps.push(i) });

  // Healthy tick: divisor nonzero, answer matches.
  ctl.set("answer", 7).set("guess", 7).set("divisor", 2);
  assert.equal(ctl.tick(), "ok");
  assert.equal(ctl.get("score"), 100);
  assert.equal(ctl.snapshot().score, 100);
  assert.equal(ctl.getStats().ticks, 1);

  // Force a div-by-zero trap; the controller records it and halts.
  ctl.set("divisor", 0);
  assert.equal(ctl.tick(), "div-by-zero");
  assert.equal(ctl.trap, "div-by-zero");
  assert.equal(ctl.getStats().traps, 1);
  assert.equal(traps.length, 1);
  assert.equal(traps[0].kind !== undefined, true, "onTrap gets a classified trap");
  // A trapped controller stays trapped until recover().
  assert.equal(ctl.tick(), "div-by-zero");

  // recover() rebuilds, reseeds from the original initial (none here → zeros),
  // and clears the trap.
  assert.equal(ctl.recover(), "ok");
  assert.equal(ctl.trap, null);
  ctl.set("answer", 3).set("guess", 4).set("divisor", 5);
  assert.equal(ctl.tick(), "ok");
  assert.equal(ctl.get("score"), 0, "3 !== 4");
});

// A production build has no position table by default. Whatever an app does with
// `frame` in dev has to go on working there.
test("a trap has a printable frame, and a position only if the module has the table", async () => {
  assert.deepEqual((await buildLogic()).srcMap, []);
  // The table must come from the same build as the module: `seed` fixes only one of the
  // build seeds, so a second compile() puts the code at other offsets.
  const { srcMap, ...prog } = compile(SRC, { seed: 1 });
  const logic = { ...prog, wasm: WASM_BYTES };
  const trapWith = async (table) => {
    let info;
    const cbs = { onTrap: (i) => (info = i) };
    new VaultController(await loadVm(WASM_BYTES), { ...logic, srcMap: table }, cbs).tick();
    return info;
  };

  const bare = await trapWith([]);
  assert.equal(bare.frame, "[ts2vault] runtime trap: div-by-zero");
  assert.ok(bare.pc >= 0);
  for (const key of ["line", "col", "src", "srcText"]) assert.ok(!(key in bare), key);

  const located = await trapWith(srcMap);
  assert.equal(located.line, 9);
  assert.match(located.frame, /^\[ts2vault\] runtime trap: div-by-zero\n {2}at <ts2>:9:\d+$/);
});

const LOOP = `
  let turns: i32; let sum: i32;
  export function tick(): void {
    for (let i: i32 = 0; i !== turns; i++) { sum = sum + i; }
  }
`;

test("stats show the last and the highest step count, and the limit of the real VM", async () => {
  const ctl = new VaultController(await loadVm(WASM_BYTES), compile(LOOP));
  assert.deepEqual(ctl.getStats(), noStats());
  const seen = [30, 90, 10].map((turns) => {
    assert.equal(ctl.set("turns", turns).tick(), "ok");
    const { lastSteps, peakSteps } = ctl.getStats();
    assert.equal(lastSteps, ctl.module.lastTickSteps);
    return [lastSteps, peakSteps];
  });
  const [[a], [b], [c]] = seen;
  assert.ok(c < a && a < b, String(seen));
  assert.deepEqual(seen, [
    [a, a],
    [b, b],
    [c, b],
  ]);

  assert.equal(ctl.set("turns", -1).tick(), "step-limit");
  const { lastSteps, peakSteps, stepLimit } = ctl.getStats();
  assert.deepEqual([lastSteps, peakSteps], [stepLimit, stepLimit]);
  ctl.recover();
  assert.equal(ctl.getStats().peakSteps, stepLimit, "kept, like the other counters");
});

test("in dev a module that comes near the step limit is reported once", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const vm = await loadVm(WASM_BYTES);
  // What one turn costs differs between builds, so measure this one.
  const heavy = (logic) => {
    const ctl = new VaultController(vm, logic);
    const cost = (turns) => (ctl.set("turns", turns).tick(), ctl.getStats().lastSteps);
    const perTurn = (cost(200) - cost(100)) / 100;
    cost(Math.floor(240_000 / perTurn));
    const quiet = warn.mock.callCount();
    cost(Math.ceil(260_000 / perTurn));
    cost(Math.ceil(260_000 / perTurn));
    return { quiet, ...ctl.getStats() };
  };

  const production = compile(LOOP);
  assert.ok(heavy(production).peakSteps > 250_000);
  assert.equal(warn.mock.callCount(), 0, "a module from a production build says nothing");

  const dev = { ...compile(LOOP), file: "src/loop.ts2" };
  const { quiet, peakSteps } = heavy(dev);
  assert.equal(quiet, 0, "240,000 steps are fine");
  heavy(dev); // the same module, mounted again
  assert.equal(warn.mock.callCount(), 1);
  const [text] = warn.mock.calls[0].arguments;
  assert.match(text, /^\[ts2vault\] src\/loop\.ts2: a tick took 2[56]\d,\d{3} steps/);
  assert.ok(text.includes(peakSteps.toLocaleString("en-US")), text);
  assert.match(text, /after 1,000,000\./);
  // An edited file is a new module.
  heavy({ ...compile(LOOP), file: "src/loop.ts2" });
  assert.equal(warn.mock.callCount(), 2);
});

test("VaultController seeds from `initial` and recover(init) overrides it", async () => {
  const logic = await buildLogic();
  const vm = await loadVm(WASM_BYTES);
  const ctl = new VaultController(vm, { ...logic, initial: { answer: 9, guess: 9, divisor: 1 } });
  assert.equal(ctl.tick(), "ok");
  assert.equal(ctl.get("score"), 100, "seeded answer==guess");

  // recover with no arg → back to the original initial.
  ctl.recover();
  assert.equal(ctl.tick(), "ok");
  assert.equal(ctl.get("score"), 100);

  // recover(init) → a per-call override.
  ctl.recover({ answer: 1, guess: 2, divisor: 1 });
  assert.equal(ctl.tick(), "ok");
  assert.equal(ctl.get("score"), 0);
});

// ---- Vue binding (mounted under jsdom) -------------------------------------

async function withJsdom(fn) {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const w = dom.window;
  const saved = {};
  const assign = (k, v) => {
    saved[k] = globalThis[k];
    globalThis[k] = v;
  };
  assign("window", w);
  assign("document", w.document);
  for (const k of ["SVGElement", "HTMLElement", "Element", "Node", "Event"]) assign(k, w[k]);
  assign("requestAnimationFrame", (cb) => setTimeout(() => cb(Date.now()), 0));
  assign("cancelAnimationFrame", (id) => clearTimeout(id));
  try {
    return await fn(w);
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete globalThis[k];
      else globalThis[k] = saved[k];
    }
    w.close();
  }
}

const tickMicro = () => new Promise((r) => setTimeout(r, 0));
async function until(pred, tries = 50) {
  for (let i = 0; i < tries; i++) {
    if (pred()) return true;
    await tickMicro();
  }
  return false;
}

test("Vue useVault: refs update after a real tick (mounted under jsdom)", async () => {
  await withJsdom(async () => {
    const logic = await buildLogic();
    const { createApp, h, onMounted } = await import("vue");
    const { useVault } = await import("../src/vue.js");

    let api = null;
    const Comp = {
      setup() {
        api = useVault(logic, { initial: { answer: 5, guess: 5, divisor: 2 } });
        onMounted(() => {});
        return () => h("div");
      },
    };
    const el = document.createElement("div");
    document.body.appendChild(el);
    const app = createApp(Comp);
    app.mount(el);

    // Wait for the async loadVm in onMounted to make it ready.
    assert.ok(await until(() => api && api.ready.value), "composable becomes ready");
    assert.equal(api.error.value, null);

    // A real tick updates the reactive state ref.
    assert.equal(api.tick(), "ok");
    assert.equal(api.state.value.score, 100, "answer==guess seeded via initial");

    // set() + tick() flow through to the ref.
    api.set("guess", 6);
    assert.equal(api.tick(), "ok");
    assert.equal(api.state.value.score, 0);

    // Force a trap; the trap ref reflects it, then recover clears it.
    api.set("divisor", 0);
    assert.equal(api.tick(), "div-by-zero");
    assert.equal(api.trap.value, "div-by-zero");
    assert.equal(api.recover({ answer: 1, guess: 1, divisor: 1 }), "ok");
    assert.equal(api.trap.value, null);
    assert.equal(api.tick(), "ok");
    assert.equal(api.state.value.score, 100);

    app.unmount();
  });
});

// ---- Svelte binding (store contract, no DOM) -------------------------------

test("Svelte createVault: subscribers get the updated view; recover clears a trap", async () => {
  const logic = await buildLogic();
  const { createVault } = await import("../src/svelte.js");
  const vault = createVault(logic, { initial: { answer: 8, guess: 8, divisor: 2 } });

  const views = [];
  const unsub = vault.subscribe((v) => views.push(v));
  // subscribe fires immediately with the current (pre-load) view.
  assert.equal(views.length >= 1, true);
  assert.equal(views[0].ready, false, "first emission is the pre-load view");

  // Wait for the async loadVm to flip ready.
  assert.ok(await until(() => views[views.length - 1].ready), "store becomes ready");

  // A real tick pushes a new view with the computed score.
  assert.equal(vault.tick(), "ok");
  assert.equal(views[views.length - 1].state.score, 100, "seeded answer==guess");

  // set + tick flows to subscribers.
  vault.set("guess", 1);
  assert.equal(vault.tick(), "ok");
  assert.equal(views[views.length - 1].state.score, 0);

  // Trap then recover; the view's trap field reflects both.
  vault.set("divisor", 0);
  assert.equal(vault.tick(), "div-by-zero");
  assert.equal(views[views.length - 1].trap, "div-by-zero");
  assert.equal(vault.recover({ answer: 2, guess: 2, divisor: 1 }), "ok");
  assert.equal(views[views.length - 1].trap, null);
  assert.equal(vault.tick(), "ok");
  assert.equal(views[views.length - 1].state.score, 100);

  unsub();
  const n = views.length;
  vault.tick(); // no subscriber now → no new view recorded
  assert.equal(views.length, n, "unsubscribe stops further emissions");
});
