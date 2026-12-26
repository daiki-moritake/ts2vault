// The real-time canvas loop shared by the React, Vue and Svelte bindings.
//
// One driver owns one VM, at most one backend and at most one
// requestAnimationFrame loop. It holds no framework state: a binding creates a
// driver when its component mounts, attaches the <canvas> when there is one,
// mirrors `change` events into its own reactive layer, and calls destroy() on
// unmount. Because every mount gets its own driver, a mount that was torn down
// while its wasm or its WebGPU device was still loading cannot come back to life
// and start a second loop next to its successor (what React StrictMode provokes
// on every development mount).
//
// Internal: not part of the package's exports map.

import { loadVm } from "./index.js";
import { createBackend as createDefaultBackend } from "./backends/index.js";
import { noStats, VaultController } from "./binding-shared.js";

// Work on one canvas is done strictly in turn. Creating a WebGPU backend is
// async, so a torn-down mount can still be holding the canvas when the next one
// arrives; letting both proceed would leave the second one drawing into a
// context that the first one's late destroy() unconfigures.
const turns = new WeakMap();
function inTurn(canvas, job) {
  const run = (turns.get(canvas) ?? Promise.resolve()).then(job);
  turns.set(
    canvas,
    run.catch(() => {}),
  );
  return run;
}

// What is known about a canvas across drivers: the size its markup asks for, and
// the backend that claimed it, because a canvas keeps its first context type.
//
// A backend overwrites the markup's size with device pixels, so that size is read
// before the first resize. If the app changes the attributes later, the browser
// clears the canvas and resets its context, whatever the new value is, so
// comparing sizes would not be enough to notice. An observer sees every write;
// the backend's own are taken out of its queue by `resizing`.
const facts = new WeakMap();
function factsOf(canvas) {
  let f = facts.get(canvas);
  if (f) return f;
  let observer = null;
  const note = (records) => {
    for (const { attributeName } of records) f[attributeName] = canvas[attributeName];
    return records.length > 0;
  };
  f = {
    width: canvas.width,
    height: canvas.height,
    backend: null,
    /** set by the driver that is painting: the app has changed the markup */
    onMarkup: null,
    /** Take in changes not reported yet. Returns whether there were any. */
    refresh: () => (observer ? note(observer.takeRecords()) : false),
    /** Run a backend's resize without mistaking it for a change by the app. */
    resizing(job) {
      try {
        job();
      } finally {
        observer?.takeRecords();
      }
    },
  };
  if (typeof MutationObserver === "function") {
    observer = new MutationObserver((records) => {
      if (note(records)) f.onMarkup?.();
    });
    observer.observe(canvas, { attributeFilter: ["width", "height"] });
  }
  facts.set(canvas, f);
  return f;
}

// A browser takes a drawing context away when the GPU driver crashes or is updated, or
// when a page has too many of them. The picture then comes back by itself: the driver
// builds the renderer again, after these waits. They are also the limit, because a GPU
// that fails every time must not be asked forever. Once a renderer has lasted LASTED_MS,
// its next loss is a new one: a phone may cause one whenever somebody switches apps.
const REBUILD_MS = [0, 250, 1000, 4000];
const LASTED_MS = 5000;
// How long the browser may take to give a WebGL context back before the app is told.
const RESTORE_MS = 10_000;

/**
 * @param {object} opts  normalized options: the logic object's fields plus
 *   initial / width / height / loop / backend.
 * @param {{ change?: (view: object) => void, attached?: (backendName: string) => void,
 *           trap?: (info: object) => void, error?: (e: Error) => void,
 *           fallback?: (info: object) => void }} on
 *   `change` gets { ready, error, trap, backendName } after each change;
 *   `attached` fires when a backend is up, just before the first frame. It does not
 *   fire again when a lost backend has been replaced.
 * @param {typeof createDefaultBackend} [createBackend]
 */
export function createCanvasDriver(opts, on = {}, createBackend = createDefaultBackend) {
  let { width, height, loop = true, backend = "auto" } = opts;

  let alive = true;
  let ctl = null;
  let canvas = null;
  let attachment = null; // identity of the current attach(); async work checks it
  let be = null;
  let size = null; // what `be` was last sized to
  let raf = 0;
  let announced = false; // `attached` has fired for the current canvas
  // After a loss: the renderer to build again ("auto" could pick another one, which
  // this canvas would refuse), how often that was tried, and what it waits for.
  let again = null;
  let rebuilds = 0;
  let upSince = 0; // when `be` was made
  let timer = 0;
  const fps = { last: 0, ema: 0 };
  // A copy of the last painted draw commands, so that a resize (which clears a
  // canvas) or a new canvas can be repainted without advancing the logic.
  let picture = null;
  let pictureLength = 0;

  const view = { ready: false, error: null, trap: null, backendName: null };
  const update = (patch) => {
    if (!alive) return;
    Object.assign(view, patch);
    on.change?.({ ...view });
  };
  const fail = (error, patch) => {
    if (!alive) return;
    pause();
    update({ ...patch, error });
    on.error?.(error);
  };

  const pause = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    fps.last = 0; // a pause must not count as one very slow frame
  };
  // After a trap or an error only recover() or a new canvas starts the loop
  // again, not whatever else happens to call this (setLoop() on a params update).
  const schedule = () => {
    if (alive && be && loop && !raf && !ctl.trap && !view.error) raf = requestAnimationFrame(frame);
  };

  const remember = (cmds) => {
    if (!picture || picture.length < cmds.length) picture = new Int32Array(cmds.length + 64);
    picture.set(cmds);
    pictureLength = cmds.length;
  };
  const paint = () => {
    if (be && picture) be.render(picture.subarray(0, pictureLength));
  };
  const fit = () => {
    const natural = factsOf(canvas);
    if (natural.refresh()) size = null; // the backing store is no longer ours
    const next = {
      w: width ?? natural.width,
      h: height ?? natural.height,
      dpr: (typeof window !== "undefined" && window.devicePixelRatio) || 1,
    };
    if (size && size.w === next.w && size.h === next.h && size.dpr === next.dpr) return;
    natural.resizing(() => be.resize(next.w, next.h, next.dpr));
    size = next;
    paint();
  };

  const refit = () => {
    if (!be) return;
    try {
      fit();
    } catch (e) {
      fail(e);
    }
  };

  // Advance the logic once and paint the result (if there is a canvas).
  const step = () => {
    if (!ctl) return "no-module";
    const result = ctl.tick();
    if (result !== "ok") return result;
    try {
      remember(ctl.drawCommands());
      paint();
    } catch (e) {
      fail(e);
      return "error";
    }
    return result;
  };

  const frame = () => {
    // Usually called by the frame that `raf` names. When called directly, take
    // over from one that is already pending rather than running beside it.
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (step() !== "ok") return; // trapped or failed: wait for recover()
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (fps.last && now > fps.last) {
      const inst = 1000 / (now - fps.last);
      fps.ema = fps.ema ? fps.ema * 0.9 + inst * 0.1 : inst;
      ctl.stats.fps = Math.round(fps.ema);
    }
    fps.last = now;
    schedule();
  };

  const loading = loadVm(opts.wasm)
    .then((vm) => {
      if (!alive) return;
      ctl = new VaultController(vm, opts, {
        onTrap: (info) => {
          update({ trap: info.name });
          on.trap?.(info);
        },
        onError: (e) => fail(e),
      });
      // Nothing left to wait for but a canvas. Saying "ready" here lets an app
      // that renders its <canvas> only once ready make progress.
      if (!canvas) update({ ready: true });
    })
    .catch((e) => fail(e, { ready: false }));

  // Create the backend for the current canvas and start painting.
  const begin = async () => {
    const el = canvas;
    const prefer = again ?? backend;
    const mine = (attachment = {});
    const stale = () => attachment !== mine;
    await loading;
    if (stale() || !ctl) return;
    const known = factsOf(el);
    try {
      await inTurn(el, async () => {
        if (stale()) return;
        const made = await createBackend(el, {
          prefer,
          onFallback: (info) => {
            if (!stale()) on.fallback?.(info);
          },
        });
        if (stale()) {
          made.destroy();
          return;
        }
        known.backend = made.name;
        be = made;
        upSince = Date.now();
        made.lost?.then((loss) => {
          if (be === made) rebuild(loss);
        });
        size = null;
        known.onMarkup = () => {
          size = null;
          refit();
        };
        fit();
        update({ ready: true, error: null, trap: ctl.trap, backendName: made.name });
        if (!announced) {
          announced = true;
          on.attached?.(made.name);
        }
        if (picture) schedule();
        else frame();
      });
    } catch (e) {
      if (stale()) return;
      if (again || e.restored) {
        rebuild(e);
        return;
      }
      release();
      const claimed = known.backend && prefer !== "auto" && known.backend !== prefer;
      fail(
        claimed
          ? new Error(
              `ts2vault: this canvas was already used with the "${known.backend}" renderer, and a ` +
                `canvas keeps its first context type, so it cannot switch to "${prefer}". Render ` +
                "a new <canvas> when the backend changes (in React: <canvas key={backend}>).",
              { cause: e },
            )
          : e,
        { ready: false, backendName: null },
      );
    }
  };

  // Replace a renderer that was lost, or that could not be replaced just now. The
  // logic keeps its state and waits, because nobody would see it move.
  const rebuild = async (loss) => {
    again = factsOf(canvas).backend ?? backend;
    if (be && Date.now() - upSince >= LASTED_MS) rebuilds = 0;
    release();
    const mine = (attachment = {});
    const stale = () => attachment !== mine;
    const giveUp = (message) =>
      fail(new Error(message, { cause: loss }), { ready: false, backendName: null });

    if (loss.restored) {
      // A page in the background may get it back only when it is shown again.
      const remind = () => {
        if (typeof document !== "undefined" && document.hidden) timer = setTimeout(remind, 1000);
        else
          giveUp(
            `ts2vault: the browser has taken the "${again}" context away and not given it back ` +
              "yet. The picture returns when it does.",
          );
      };
      timer = setTimeout(remind, RESTORE_MS);
      await loss.restored;
      if (stale()) return;
      clearTimeout(timer);
    }

    if (rebuilds === REBUILD_MS.length) {
      giveUp(
        `ts2vault: the "${again}" renderer was lost and could not be brought back for good, in ` +
          `${rebuilds} attempts. recover() tries again; so does rendering a new <canvas>.`,
      );
      return;
    }
    await new Promise((resolve) => (timer = setTimeout(resolve, REBUILD_MS[rebuilds++])));
    if (!stale()) begin();
  };

  const release = () => {
    pause();
    clearTimeout(timer);
    if (be) {
      factsOf(canvas).onMarkup = null;
      be.destroy();
    }
    be = null;
    size = null;
  };

  const detach = () => {
    if (!canvas) return;
    attachment = null;
    release();
    canvas = null;
    // With the logic loaded, only a canvas is missing (see `loading`).
    update({ ready: view.ready || Boolean(ctl && !view.error), backendName: null });
  };

  return {
    /**
     * Drive `el` from now on, with the given renderer; null detaches. The logic
     * keeps its state either way.
     */
    attach(el, prefer = backend) {
      if (!alive || ((el ?? null) === canvas && prefer === backend)) return;
      detach();
      backend = prefer;
      if (!el) return;
      canvas = el;
      again = null;
      announced = false;
      rebuilds = 0;
      begin();
    },
    detach,
    /** Logical size; null or undefined means the size in the canvas's markup. */
    resize(w, h) {
      width = w;
      height = h;
      refit();
    },
    setLoop(running) {
      loop = running;
      if (!running) pause();
      else if (ctl) schedule();
    },
    /** Advance once by hand, for `loop: false`. */
    tick: step,
    set(name, v) {
      if (ctl) ctl.set(name, v);
    },
    recover(init) {
      if (!ctl) return "no-module";
      ctl.recover(init);
      fps.last = 0;
      fps.ema = 0;
      if (canvas && !be) {
        // The renderer never came up (or is still coming up): recovering means
        // trying that again, not just clearing the message.
        rebuilds = 0;
        if (view.error) begin();
        return "ok";
      }
      // Without a canvas, "ready" asks the app to render one (see `loading`). It
      // may have taken the canvas away because the renderer failed on it.
      update({ ready: true, error: null, trap: null });
      schedule();
      return "ok";
    },
    getStats: () => (ctl ? ctl.getStats() : noStats()),
    get module() {
      return ctl ? ctl.module : null;
    },
    destroy() {
      alive = false;
      attachment = null;
      release();
      canvas = null;
      ctl = null;
    },
  };
}
