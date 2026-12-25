// ts2vault playground — write a `.ts2` program, compile it to encrypted custom
// bytecode, and run it on the Wasm VM, all in the browser. This is the only
// place the compiler runs client-side: the Vite plugin normally compiles at
// build time, but here the source is whatever the user just typed, so we call
// `compile()` live and feed the module straight to the runtime.
//
// Vanilla JS on purpose: it doubles as the reference for the framework-agnostic
// API (loadVm + VaultModule), the same core the React/Vue/Svelte bindings wrap.

import "./style.css";
import { compile, CompileError, VERSION as BYTECODE_VERSION } from "@ts2vault/compiler";
import { loadVm, VaultModule } from "@ts2vault/runtime";
import { setupCanvas, renderDrawBuffer } from "@ts2vault/runtime/canvas";
import { EXAMPLES } from "./examples.js";
import { shareUrl, decodeShare, tokenFromLocation } from "./share.js";

// Base-relative so a sub-path deploy (GitHub Pages serves at /<repo>/) resolves
// the VM wasm correctly. BASE_URL is "/" in dev and "/<repo>/" in a Pages build;
// it always ends in "/", so a bare filename appends cleanly.
const WASM_URL = import.meta.env.BASE_URL + "ts2vault_vm.wasm";

// --- one-time VM wasm load (shared by every compile) ------------------------
let vmPromise = null;
function getVm() {
  if (!vmPromise) vmPromise = loadVm(fetch(WASM_URL));
  return vmPromise;
}

// --- app state --------------------------------------------------------------
const state = {
  example: EXAMPLES[0],
  module: null, // last successful compile result
  vm: null, // VaultModule instance
  raf: 0, // rAF handle when the loop is running
  running: false,
  ticks: 0,
  lastSteps: 0,
  trap: null,
};

// --- DOM --------------------------------------------------------------------
const $app = document.getElementById("app");
$app.innerHTML = `
  <header>
    <div class="brand">
      <strong>ts2vault</strong><span class="muted">playground</span>
    </div>
    <p class="tagline">
      A strict-TypeScript-subset <code>.ts2</code> program compiled to encrypted
      custom bytecode and run on the Wasm VM — in your browser.
    </p>
    <div class="examples" id="examples"></div>
  </header>

  <main>
    <section class="pane editor-pane">
      <div class="pane-head">
        <span>source<span class="muted"> · .ts2</span></span>
        <div class="pane-head-actions">
          <button id="share" class="btn small ghost" title="Copy a link that reopens this exact program">Share link 🔗</button>
          <button id="run" class="btn">Compile &amp; Run ▶</button>
        </div>
      </div>
      <div class="editor-wrap">
        <pre class="gutter" id="gutter" aria-hidden="true"></pre>
        <textarea id="src" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>
      </div>
    </section>

    <section class="pane out-pane">
      <div class="pane-head tabs" id="tabs">
        <button data-tab="run" class="tab active">Run</button>
        <button data-tab="bytecode" class="tab">Bytecode</button>
        <button data-tab="protection" class="tab">Protection</button>
        <button data-tab="state" class="tab">State</button>
      </div>

      <div class="tab-body" id="tab-run">
        <div class="run-controls">
          <button id="tick" class="btn small" disabled>Tick ×1</button>
          <button id="loop" class="btn small" disabled>Loop ▶</button>
          <button id="reset" class="btn small ghost" disabled>Reset</button>
          <span class="run-stats" id="run-stats"></span>
        </div>
        <canvas id="screen" class="screen"></canvas>
        <p class="hint" id="run-hint">Compile a program to run it.</p>
      </div>

      <div class="tab-body hidden" id="tab-bytecode">
        <div id="bytecode"></div>
      </div>

      <div class="tab-body hidden" id="tab-protection">
        <div id="protection"></div>
      </div>

      <div class="tab-body hidden" id="tab-state">
        <div id="state-table"></div>
      </div>
    </section>
  </main>

  <div class="status" id="status"></div>
`;

const $src = document.getElementById("src");
const $gutter = document.getElementById("gutter");
const $status = document.getElementById("status");
const $run = document.getElementById("run");
const $share = document.getElementById("share");
const $tick = document.getElementById("tick");
const $loop = document.getElementById("loop");
const $reset = document.getElementById("reset");
const $runStats = document.getElementById("run-stats");
const $runHint = document.getElementById("run-hint");
const $canvas = document.getElementById("screen");
const $bytecode = document.getElementById("bytecode");
const $protection = document.getElementById("protection");
const $stateTable = document.getElementById("state-table");

let ctx = null; // 2D context, set up on first compile with a size

// --- editor: line-number gutter + tab-to-indent -----------------------------
function syncGutter() {
  const lines = $src.value.split("\n").length;
  let s = "";
  for (let i = 1; i <= lines; i++) s += i + "\n";
  $gutter.textContent = s;
}
$src.addEventListener("input", syncGutter);
$src.addEventListener("scroll", () => {
  $gutter.scrollTop = $src.scrollTop;
});
$src.addEventListener("keydown", (e) => {
  if (e.key === "Tab") {
    e.preventDefault();
    const s = $src.selectionStart;
    const end = $src.selectionEnd;
    $src.value = $src.value.slice(0, s) + "  " + $src.value.slice(end);
    $src.selectionStart = $src.selectionEnd = s + 2;
  }
});

// --- examples row -----------------------------------------------------------
const $examples = document.getElementById("examples");
EXAMPLES.forEach((ex, i) => {
  const b = document.createElement("button");
  b.className = "chip" + (i === 0 ? " active" : "");
  b.textContent = ex.name;
  b.title = ex.blurb;
  b.addEventListener("click", () => loadExample(ex, b));
  $examples.appendChild(b);
});
function loadExample(ex, btn) {
  state.example = ex;
  $src.value = ex.source;
  syncGutter();
  document.querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
  btn.classList.add("active");
  stopLoop();
  setStatus("", "");
  // Switching to an example drops any shared-program fragment so the address bar
  // no longer points at the old shared source.
  if (location.hash) {
    try {
      history.replaceState(null, "", location.pathname + location.search);
    } catch {
      // non-fatal (sandboxed context)
    }
  }
}

// --- tabs -------------------------------------------------------------------
document.getElementById("tabs").addEventListener("click", (e) => {
  const tab = e.target.dataset.tab;
  if (!tab) return;
  document
    .querySelectorAll(".tab")
    .forEach((t) => t.classList.toggle("active", t.dataset.tab === tab));
  for (const name of ["run", "bytecode", "protection", "state"]) {
    document.getElementById("tab-" + name).classList.toggle("hidden", name !== tab);
  }
});

// --- status bar -------------------------------------------------------------
function setStatus(msg, kind) {
  $status.textContent = msg;
  $status.className = "status" + (kind ? " " + kind : "");
}

// --- compile + run ----------------------------------------------------------
async function compileAndRun() {
  stopLoop();
  state.trap = null;
  let result;
  try {
    // srcMap on so a runtime trap maps back to the .ts2 line.
    result = compile($src.value, { srcMap: true });
  } catch (err) {
    showCompileError(err);
    return;
  }
  state.module = result;
  renderBytecode(result);
  renderReport(result);

  // Load the module into a fresh VM instance.
  let vm;
  try {
    vm = await getVm();
  } catch (err) {
    setStatus(String(err.message || err), "err");
    return;
  }
  try {
    state.vm = VaultModule.create(
      vm,
      result.module,
      result.seed,
      result.globalIndex,
      result.nonce,
      result.srcMap,
    );
  } catch (err) {
    setStatus("load failed: " + String(err.message || err), "err");
    return;
  }

  // Apply the example's initial slot values, if any.
  const init = state.example.initial || {};
  for (const [k, v] of Object.entries(init)) {
    if (result.globalIndex.has(k)) state.vm.set(k, v);
  }

  state.ticks = 0;
  state.lastSteps = 0;

  // Size the canvas from the example (draw-based programs) or hide it.
  const size = state.example.screen;
  if (size) {
    $canvas.style.display = "block";
    $canvas.style.width = size.w + "px";
    $canvas.style.height = size.h + "px";
    ctx = setupCanvas($canvas, size.w, size.h);
    $runHint.textContent = "Running. Use Tick / Loop to advance frames.";
  } else {
    $canvas.style.display = "none";
    $runHint.textContent = "This program has no draw() output — watch the State tab.";
  }

  $tick.disabled = false;
  $loop.disabled = false;
  $reset.disabled = false;

  setStatus(
    `compiled ✓  ${result.globals.length} state slot(s), ${result.plaintextSize} bytecode bytes` +
      ` (VERSION ${BYTECODE_VERSION})`,
    "ok",
  );

  // One tick immediately so there is something to see.
  doTick();
}

function doTick() {
  if (!state.vm) return;
  const trap = state.vm.tick();
  state.ticks++;
  state.lastSteps = state.vm.lastTickSteps;
  if (trap !== "ok") {
    state.trap = trap;
    stopLoop();
    const line = state.vm.lastTrapLine;
    setStatus(
      `VM trap: ${trap}${line > 0 ? ` at .ts2:${line}` : ""} — loop stopped. Reset to recover.`,
      "warn",
    );
  }
  if (ctx) renderDrawBuffer(ctx, state.vm.drawCommands());
  renderState();
  renderRunStats();
}

function loopFrame() {
  doTick();
  if (state.running && !state.trap) state.raf = requestAnimationFrame(loopFrame);
}
function startLoop() {
  if (state.running || !state.vm || state.trap) return;
  state.running = true;
  $loop.textContent = "Pause ⏸";
  state.raf = requestAnimationFrame(loopFrame);
}
function stopLoop() {
  if (state.raf) cancelAnimationFrame(state.raf);
  state.raf = 0;
  state.running = false;
  $loop.textContent = "Loop ▶";
}

function resetRun() {
  if (!state.module) return;
  stopLoop();
  state.trap = null;
  compileAndRun();
}

$run.addEventListener("click", compileAndRun);
$tick.addEventListener("click", doTick);
$loop.addEventListener("click", () => (state.running ? stopLoop() : startLoop()));
$reset.addEventListener("click", resetRun);

// --- share link -------------------------------------------------------------
// Build a link that carries the current source in the URL fragment (never sent
// to a server), put it on the clipboard, and reflect it in the address bar so a
// manual copy works too. The fragment is updated without reloading the page.
let shareResetTimer = 0;
async function copyShareLink() {
  let url;
  try {
    url = await shareUrl($src.value);
  } catch (err) {
    setStatus("could not build a share link: " + String(err.message || err), "err");
    return;
  }
  // Reflect it in the address bar (history.replaceState avoids a reload / new
  // history entry and does not trigger our hashchange guard).
  try {
    history.replaceState(null, "", url);
  } catch {
    // Non-fatal (e.g. sandboxed about:blank); the clipboard copy still works.
  }
  let copied = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(url);
      copied = true;
    }
  } catch {
    copied = false; // clipboard blocked (permissions / insecure context)
  }
  $share.textContent = copied ? "Copied ✓" : "Link in address bar";
  setStatus(
    copied
      ? "Share link copied to the clipboard — it reopens this exact program."
      : "Share link is in the address bar (clipboard was blocked) — copy it from there.",
    "ok",
  );
  clearTimeout(shareResetTimer);
  shareResetTimer = setTimeout(() => {
    $share.textContent = "Share link 🔗";
  }, 2000);
}
$share.addEventListener("click", copyShareLink);

// --- renderers --------------------------------------------------------------
// BYTECODE_VERSION is imported from the compiler (its real VERSION), so the
// Bytecode pane never shows a stale hardcoded number when a new opcode bumps it.

function renderRunStats() {
  $runStats.textContent = `ticks ${state.ticks} · ${state.lastSteps} VM steps/tick`;
}

function renderState() {
  const m = state.module;
  if (!m || !state.vm) {
    $stateTable.innerHTML = "";
    return;
  }
  const rows = m.globals
    .map((name) => {
      const v = state.vm.get(name);
      return `<tr><td class="k">${escapeHtml(name)}</td><td class="v">${v}</td></tr>`;
    })
    .join("");
  $stateTable.innerHTML = `
    <p class="hint">Every state slot (declared <code>let x: i32;</code>), read back live from the VM.</p>
    <table class="slots"><thead><tr><th>slot</th><th>i32 value</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderBytecode(result) {
  // Show the shape of the shipped module — what a reverse engineer would face —
  // not a plaintext disassembly (there is none at rest: it is encrypted).
  const hex = Array.from(result.module.slice(0, 64))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join(" ");
  $bytecode.innerHTML = `
    <p class="hint">
      The module is <strong>encrypted at rest</strong> (XOR keystream from a
      split key) and uses a <strong>per-build opcode permutation</strong>, so the
      bytes below differ every compile and reveal no opcodes. This is what ships
      to the client.
    </p>
    <dl class="facts">
      <div><dt>bytecode VERSION</dt><dd>${BYTECODE_VERSION}</dd></div>
      <div><dt>module size</dt><dd>${result.module.length} bytes</dd></div>
      <div><dt>plaintext size</dt><dd>${result.plaintextSize} bytes</dd></div>
      <div><dt>state slots</dt><dd>${result.globals.length}</dd></div>
      <div><dt>at-rest seed</dt><dd>0x${(result.seed >>> 0).toString(16)}</dd></div>
      <div><dt>layout seed</dt><dd>0x${(result.layoutSeed >>> 0).toString(16)}</dd></div>
      <div><dt>flatten seed</dt><dd>0x${(result.flattenSeed >>> 0).toString(16)}</dd></div>
    </dl>
    <p class="hint">first 64 bytes of the encrypted module:</p>
    <pre class="hex">${hex}</pre>`;
}

// M54/M57: the protection report — WHAT obfuscation this compile applied. The
// numbers come straight off `result.report`, which compile() always returns as a
// build-side channel (it never changes the emitted bytes). The wording mirrors the
// Vite plugin's formatReport (packages/vite-plugin/src/index.js) VERBATIM — same
// labels, same honest-limit line — so the browser and the terminal never disagree.
function renderReport(result) {
  const r = result.report;
  const on = (b) => (b ? "on" : "off");
  $protection.innerHTML = `
    <p class="hint">
      This is the <strong>measurement trilogy</strong>'s protection report: a tally
      of the obfuscation this exact compile applied. It is a build-side channel —
      reading it does <strong>not</strong> change the shipped bytes — and it reports
      WHAT was applied, never a de-obfuscation cost in time or money.
    </p>
    <dl class="facts">
      <div><dt>real ops protected</dt><dd>${r.realOps}</dd></div>
      <div><dt>control-flow flattening</dt><dd>${on(r.flattenEnabled)}</dd></div>
      <div><dt>MBA substitutions</dt><dd>${r.mbaRewrites}</dd></div>
      <div><dt>handler fusion (FUSE)</dt><dd>${r.fuseEmitted}${r.fuseEnabled ? "" : " (disabled)"}</dd></div>
      <div><dt>constants split</dt><dd>${r.constsSplit} → ${r.splitLeaves} leaf addends (depth ≤ ${r.splitDepth})</dd></div>
      <div><dt>dummy-op weave</dt><dd>${r.weaveSnippets}${r.weaveEnabled ? "" : " (disabled)"}</dd></div>
      <div><dt>constants interned</dt><dd>${r.poolSize} (masked pool)</dd></div>
      <div><dt>plaintext immediates surviving</dt><dd>${r.plaintextImmediates}</dd></div>
      <div><dt>bytecode version</dt><dd>v${r.bytecodeVersion} (code region ${r.codeBytes} bytes)</dd></div>
    </dl>
    <p class="hint">
      <strong>Honest limit:</strong> dynamic per-instruction tracing is NOT prevented
      (<a href="https://github.com/daiki-moritake/ts2vault/blob/main/docs/security.md" target="_blank" rel="noopener">security.md §7</a>).
    </p>`;
}

function showCompileError(err) {
  state.module = null;
  state.vm = null;
  $tick.disabled = $loop.disabled = $reset.disabled = true;
  stopLoop();
  // Switch to a clear error view in the Bytecode pane area is wrong; show it in
  // the status bar + a framed block in the Run tab.
  if (err instanceof CompileError) {
    const loc = err.line ? `line ${err.line}:${err.column}` : "";
    setStatus(`compile error${loc ? " (" + loc + ")" : ""}: ${err.reason}`, "err");
    $runHint.innerHTML = `<div class="error-frame"><div class="error-msg">${escapeHtml(
      err.reason,
    )}${loc ? ` <span class="muted">(${loc})</span>` : ""}</div>${
      err.frame ? `<pre class="frame">${escapeHtml(err.frame)}</pre>` : ""
    }</div>`;
  } else {
    setStatus("compile error: " + String(err.message || err), "err");
    $runHint.textContent = String(err.message || err);
  }
  // Make sure the Run tab is visible so the error shows.
  document.querySelector('.tab[data-tab="run"]').click();
}

function escapeHtml(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c],
  );
}

// --- boot -------------------------------------------------------------------
// If the URL fragment carries a shared program, restore it into the editor
// (overriding the default example); otherwise start on the first example. The
// decode is async (gzip), so booting is too.
async function boot() {
  const shared = await decodeShare(tokenFromLocation());
  if (shared !== null) {
    $src.value = shared;
    // A shared program doesn't match any example chip; clear the active state.
    document.querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
    state.example = { source: shared }; // no initial/screen: a shared snippet is standalone
    setStatus("Loaded a shared program from the link. Press Compile & Run.", "");
  } else {
    $src.value = state.example.source;
    setStatus("Ready. Press Compile & Run.", "");
  }
  syncGutter();
  renderRunStats();
}
boot();

// Expose a couple of hooks for the e2e suite (mirrors the demos).
window.__ts2vaultPlayground = {
  compileAndRun,
  doTick,
  copyShareLink,
  getSource: () => $src.value,
  getState: () => ({ ticks: state.ticks, trap: state.trap, slots: readAllSlots() }),
};
function readAllSlots() {
  if (!state.module || !state.vm) return {};
  const out = {};
  for (const name of state.module.globals) out[name] = state.vm.get(name);
  return out;
}
