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
import { initLang, getLang, setLang, t } from "./i18n.js";

// Resolve the UI language before building the DOM (?lang= > saved > browser > en).
initLang();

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
      <strong>ts2vault</strong><span class="muted" id="brand-suffix"></span>
      <nav class="brand-links">
        <a id="docs-link" class="brand-link" href="https://github.com/daiki-moritake/ts2vault#readme" target="_blank" rel="noopener"></a>
        <a id="repo-link" class="brand-link" href="https://github.com/daiki-moritake/ts2vault" target="_blank" rel="noopener"></a>
        <button id="lang-toggle" class="btn small ghost lang-toggle"></button>
      </nav>
    </div>
    <p class="tagline" id="tagline"></p>
    <div class="examples" id="examples"></div>
  </header>

  <main>
    <section class="pane editor-pane">
      <div class="pane-head">
        <span id="source-label"></span>
        <div class="pane-head-actions">
          <button id="share" class="btn small ghost"></button>
          <button id="run" class="btn"></button>
        </div>
      </div>
      <div class="editor-wrap">
        <pre class="gutter" id="gutter" aria-hidden="true"></pre>
        <textarea id="src" spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>
      </div>
    </section>

    <section class="pane out-pane">
      <div class="pane-head tabs" id="tabs">
        <button data-tab="run" class="tab active"></button>
        <button data-tab="bytecode" class="tab"></button>
        <button data-tab="protection" class="tab"></button>
        <button data-tab="state" class="tab"></button>
      </div>

      <div class="tab-body" id="tab-run">
        <div class="run-controls">
          <button id="tick" class="btn small" disabled></button>
          <button id="loop" class="btn small" disabled></button>
          <button id="reset" class="btn small ghost" disabled></button>
          <span class="run-stats" id="run-stats"></span>
        </div>
        <canvas id="screen" class="screen" role="img"></canvas>
        <p class="hint" id="run-hint"></p>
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
const $langToggle = document.getElementById("lang-toggle");

let ctx = null; // 2D context, set up on first compile with a size

// --- i18n re-render ---------------------------------------------------------
// Translating on language switch means re-deriving every rendered string, not
// swapping the DOM text in place: dynamic lines (status, hints, the panes) hold
// interpolated values. We remember each live string by its i18n key + args and
// replay them through t() under the new language.
let statusKey = null; // [key, ...args] for the current status line, or null
let statusKind = ""; // the status severity class
let runHintKey = null; // [key, ...args] for the current run hint, or null

// applyI18n repaints all localized UI from the active language. It is called
// once at boot and again whenever the language toggles. It never changes app
// state (what compiled, which tab, which example) — only the words.
function applyI18n() {
  document.documentElement.lang = t("htmlLang");
  document.title = t("docTitle");
  const metaDesc = document.querySelector('meta[name="description"]');
  if (metaDesc) metaDesc.setAttribute("content", t("docDescription"));

  document.getElementById("brand-suffix").textContent = t("brandSuffix");
  document.getElementById("tagline").innerHTML = t("tagline");
  document.getElementById("source-label").innerHTML =
    `${escapeHtml(t("sourceLabel"))}<span class="muted">${escapeHtml(t("sourceSuffix"))}</span>`;

  $langToggle.textContent = t("langToggleLabel");
  $langToggle.title = t("langToggleTitle");

  const $docsLink = document.getElementById("docs-link");
  $docsLink.textContent = t("docsLink");
  $docsLink.title = t("docsLinkTitle");
  const $repoLink = document.getElementById("repo-link");
  $repoLink.textContent = t("repoLink");
  $repoLink.title = t("repoLinkTitle");

  // Buttons whose text can be in a transient state keep that state; only the
  // "resting" label is localized here. Share/Loop re-derive their resting text.
  $share.textContent = t("shareBtn");
  $share.title = t("shareBtnTitle");
  $run.textContent = t("runBtn");
  $tick.textContent = t("tickBtn");
  $loop.textContent = state.running ? t("pauseBtn") : t("loopBtn");
  $reset.textContent = t("resetBtn");
  document.getElementById("screen").setAttribute("aria-label", t("screenLabel"));

  // tabs (order fixed by data-tab)
  const tabLabels = {
    run: "tabRun",
    bytecode: "tabBytecode",
    protection: "tabProtection",
    state: "tabState",
  };
  for (const btn of document.querySelectorAll(".tab")) {
    btn.textContent = t(tabLabels[btn.dataset.tab]);
  }

  // example chips localize name (text) + blurb (tooltip); active state is by
  // index, so a rebuild is unnecessary — update text in place.
  const chips = document.querySelectorAll("#examples .chip");
  EXAMPLES.forEach((ex, i) => {
    const chip = chips[i];
    if (!chip) return;
    chip.textContent = t(ex.nameKey);
    chip.title = t(ex.blurbKey);
  });

  // dynamic regions: replay remembered keys, or re-render from current state.
  // The status line restores its text AND its severity class so a language
  // switch mid-error/mid-warning keeps the right color.
  if (statusKey) {
    $status.textContent = t(...statusKey);
    $status.className = "status" + (statusKind ? " " + statusKind : "");
  }
  if (runHintKey) {
    $runHint.textContent = t(...runHintKey);
  }
  renderRunStats();
  if (state.module) {
    renderBytecode(state.module);
    renderReport(state.module);
    renderState();
  }
}

function toggleLang() {
  setLang(getLang() === "ja" ? "en" : "ja");
  applyI18n();
}
$langToggle.addEventListener("click", toggleLang);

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
  b.textContent = t(ex.nameKey);
  b.title = t(ex.blurbKey);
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
  setStatus(null, "");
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
    .forEach((el) => el.classList.toggle("active", el.dataset.tab === tab));
  for (const name of ["run", "bytecode", "protection", "state"]) {
    document.getElementById("tab-" + name).classList.toggle("hidden", name !== tab);
  }
});

// --- status bar -------------------------------------------------------------
// setStatus takes an i18n key (+ args) so the line re-localizes on a language
// switch. Pass null to clear. `kind` is the severity class ("ok"/"warn"/"err").
function setStatus(key, kind, ...args) {
  statusKey = key ? [key, ...args] : null;
  statusKind = kind || "";
  $status.textContent = key ? t(key, ...args) : "";
  $status.className = "status" + (kind ? " " + kind : "");
}

// setRunHint mirrors setStatus for the Run-tab hint line (also re-localizable).
function setRunHint(key, ...args) {
  runHintKey = key ? [key, ...args] : null;
  $runHint.textContent = key ? t(key, ...args) : "";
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
    setStatus("statusVmError", "err", String(err.message || err));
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
    setStatus("statusLoadFailed", "err", String(err.message || err));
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
    setRunHint("hintRunning");
  } else {
    $canvas.style.display = "none";
    setRunHint("hintNoDraw");
  }

  $tick.disabled = false;
  $loop.disabled = false;
  $reset.disabled = false;

  setStatus("statusCompiled", "ok", result.globals.length, result.plaintextSize, BYTECODE_VERSION);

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
    setStatus("statusTrap", "warn", trap, line);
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
  $loop.textContent = t("pauseBtn");
  state.raf = requestAnimationFrame(loopFrame);
}
function stopLoop() {
  if (state.raf) cancelAnimationFrame(state.raf);
  state.raf = 0;
  state.running = false;
  $loop.textContent = t("loopBtn");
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
    setStatus("statusShareFailed", "err", String(err.message || err));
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
  $share.textContent = copied ? t("shareCopied") : t("shareInBar");
  setStatus(copied ? "statusShareCopied" : "statusShareInBar", "ok");
  clearTimeout(shareResetTimer);
  shareResetTimer = setTimeout(() => {
    $share.textContent = t("shareBtn");
  }, 2000);
}
$share.addEventListener("click", copyShareLink);

// --- renderers --------------------------------------------------------------
// BYTECODE_VERSION is imported from the compiler (its real VERSION), so the
// Bytecode pane never shows a stale hardcoded number when a new opcode bumps it.

function renderRunStats() {
  $runStats.textContent = t("runStats", state.ticks, state.lastSteps);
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
    <p class="hint">${t("stateHint")}</p>
    <table class="slots"><thead><tr><th>${escapeHtml(t("stateColSlot"))}</th><th>${escapeHtml(
      t("stateColValue"),
    )}</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderBytecode(result) {
  // Show the shape of the shipped module — what a reverse engineer would face —
  // not a plaintext disassembly (there is none at rest: it is encrypted).
  const hex = Array.from(result.module.slice(0, 64))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join(" ");
  $bytecode.innerHTML = `
    <p class="hint">${t("bytecodeIntro")}</p>
    <dl class="facts">
      <div><dt>${escapeHtml(t("bcVersion"))}</dt><dd>${BYTECODE_VERSION}</dd></div>
      <div><dt>${escapeHtml(t("bcModuleSize"))}</dt><dd>${t("bcBytes", result.module.length)}</dd></div>
      <div><dt>${escapeHtml(t("bcPlaintextSize"))}</dt><dd>${t("bcBytes", result.plaintextSize)}</dd></div>
      <div><dt>${escapeHtml(t("bcStateSlots"))}</dt><dd>${result.globals.length}</dd></div>
      <div><dt>${escapeHtml(t("bcAtRestSeed"))}</dt><dd>0x${(result.seed >>> 0).toString(16)}</dd></div>
      <div><dt>${escapeHtml(t("bcLayoutSeed"))}</dt><dd>0x${(result.layoutSeed >>> 0).toString(16)}</dd></div>
      <div><dt>${escapeHtml(t("bcFlattenSeed"))}</dt><dd>0x${(result.flattenSeed >>> 0).toString(16)}</dd></div>
    </dl>
    <p class="hint">${escapeHtml(t("bytecodeHexHint"))}</p>
    <pre class="hex">${hex}</pre>`;
}

// M54/M57: the protection report — WHAT obfuscation this compile applied. The
// numbers come straight off `result.report`, which compile() always returns as a
// build-side channel (it never changes the emitted bytes). The labels and the
// honest-limit caveat are localized via i18n, but the ENGLISH wording mirrors the
// Vite plugin's formatReport (packages/vite-plugin/src/index.js) — same labels,
// same honest-limit line — so the browser and the terminal never disagree. The
// honest-limit line always keeps the exact phrase "dynamic per-instruction tracing
// is NOT prevented" in English and never invents a cost in time or money.
function renderReport(result) {
  const r = result.report;
  const on = (b) => (b ? t("protOn") : t("protOff"));
  const disabled = (enabled) => (enabled ? "" : t("protDisabledSuffix"));
  $protection.innerHTML = `
    <p class="hint">${t("protIntro")}</p>
    <dl class="facts">
      <div><dt>${escapeHtml(t("protRealOps"))}</dt><dd>${r.realOps}</dd></div>
      <div><dt>${escapeHtml(t("protFlatten"))}</dt><dd>${on(r.flattenEnabled)}</dd></div>
      <div><dt>${escapeHtml(t("protMba"))}</dt><dd>${r.mbaRewrites}</dd></div>
      <div><dt>${escapeHtml(t("protFuse"))}</dt><dd>${r.fuseEmitted}${disabled(r.fuseEnabled)}</dd></div>
      <div><dt>${escapeHtml(t("protConstsSplit"))}</dt><dd>${r.constsSplit} ${t("protSplitValue", r.splitLeaves, r.splitDepth)}</dd></div>
      <div><dt>${escapeHtml(t("protWeave"))}</dt><dd>${r.weaveSnippets}${disabled(r.weaveEnabled)}</dd></div>
      <div><dt>${escapeHtml(t("protInterned"))}</dt><dd>${t("protInternedValue", r.poolSize)}</dd></div>
      <div><dt>${escapeHtml(t("protPlaintextImm"))}</dt><dd>${r.plaintextImmediates}</dd></div>
      <div><dt>${escapeHtml(t("protBytecodeVersion"))}</dt><dd>${t("protVersionValue", r.bytecodeVersion, r.codeBytes)}</dd></div>
    </dl>
    <p class="hint">
      ${t("protHonestLimit")}
      (<a href="https://github.com/daiki-moritake/ts2vault/blob/main/docs/security.md" target="_blank" rel="noopener">${escapeHtml(
        t("protSecurityLink"),
      )}</a>).
    </p>`;
}

function showCompileError(err) {
  state.module = null;
  state.vm = null;
  $tick.disabled = $loop.disabled = $reset.disabled = true;
  stopLoop();
  // Switch to a clear error view in the Bytecode pane area is wrong; show it in
  // the status bar + a framed block in the Run tab.
  // The run hint holds a framed error (HTML), not a simple localizable line, so
  // clear runHintKey: a later language switch must not overwrite it with a plain
  // hint. The compiler's reason/frame text is technical and stays verbatim; only
  // the status prefix and location label localize.
  runHintKey = null;
  if (err instanceof CompileError) {
    // Pass raw line/column to the status key so the location re-localizes on a
    // toggle. The $runHint frame below is a one-shot snapshot (not replayed), so
    // its inline loc label is resolved here in the current language.
    const line = err.line || 0;
    const column = err.column || 0;
    const loc = line > 0 ? t("loc", line, column) : "";
    setStatus("statusCompileError", "err", line, column, err.reason);
    $runHint.innerHTML = `<div class="error-frame"><div class="error-msg">${escapeHtml(
      err.reason,
    )}${loc ? ` <span class="muted">(${escapeHtml(loc)})</span>` : ""}</div>${
      err.frame ? `<pre class="frame">${escapeHtml(err.frame)}</pre>` : ""
    }</div>`;
  } else {
    setStatus("statusCompileErrorGeneric", "err", String(err.message || err));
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
    setStatus("statusSharedLoaded", "");
  } else {
    $src.value = state.example.source;
    setStatus("statusReady", "");
  }
  syncGutter();
  renderRunStats();
  // First-run guidance for the Run tab (restored from the pre-i18n hardcoded
  // hint). Via setRunHint so it re-localizes on a language toggle.
  setRunHint("hintCompileToRun");
}

// Paint all localized UI from the resolved language, then boot (restore a shared
// program or the default example). applyI18n() must run first so the static
// labels built empty above get their text before anything renders.
applyI18n();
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
