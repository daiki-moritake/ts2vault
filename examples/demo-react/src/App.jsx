import { useEffect } from "react";
import { useVaultCanvas } from "@ts2vault/runtime/react";

// Game logic — compiled + encrypted + polymorphized at build time by the Vite
// plugin. The single `logic` object carries the encrypted bytecode, the build
// seed, the state-slot name map AND the VM wasm; the plaintext .ts2 and the
// logic itself live inside the Wasm VM and never reach the browser.
import logic from "./game.ts2?vault";

const W = 320;
const H = 180;

const START = {
  playerHp: 100,
  enemyHp: 80,
  playerMax: 100,
  enemyMax: 80,
  playerAtk: 22,
  enemyAtk: 18,
  playerDef: 8,
  enemyDef: 6,
  over: 0,
  attack: 0,
};

export default function App() {
  // The whole `logic` object is passed straight through; wasm/seed/globalIndex
  // are wired by the plugin + hook. Only per-view extras are spelled out here.
  // `trap` is null unless the VM traps (e.g. step-limit); `recover` rebuilds a
  // fresh VM and restarts the render loop.
  // backend defaults to "auto" (WebGL2 when available, else Canvas 2D). A
  // ?backend=2d|webgl URL param can force one — handy for the e2e suite to
  // exercise both renderers; harmless otherwise.
  const forcedBackend =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("backend")
      : null;

  const { ready, error, trap, backendName, canvasRef, set, recover } =
    useVaultCanvas(logic, {
      width: W,
      height: H,
      initial: START,
      backend: forcedBackend === "2d" || forcedBackend === "webgl"
        ? forcedBackend
        : "auto",
    });

  // Expose the selected backend for the e2e test (not game state — just which
  // renderer is active). Harmless in the browser; used to assert WebGL runs.
  useEffect(() => {
    if (backendName) window.__ts2vaultBackend = backendName;
  }, [backendName]);

  // Space bar also attacks.
  useEffect(() => {
    const onKey = (e) => {
      if (e.code === "Space") { e.preventDefault(); set("attack", 1); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [set]);

  const reset = () => {
    // recover rebuilds a clean VM and reseeds; it also clears any trap.
    recover(START);
  };

  return (
    <div style={shell}>
      <div style={{ width: W }}>
        <h1 style={{ fontSize: 20, margin: "0 0 2px" }}>
          ts2vault <span style={{ color: "#64748b", fontSize: 13 }}>canvas demo</span>
        </h1>
        <p style={{ color: "#94a3b8", fontSize: 12, margin: "0 0 12px" }}>
          盤面はすべて &lt;canvas&gt; 描画。要素検証タブに HP バー・数字・状態は
          一切 DOM として存在しません。
        </p>

        {error && <p style={{ color: "#f87171" }}>load error: {String(error.message)}</p>}
        {trap && (
          <p style={{ color: "#fbbf24", fontSize: 12, margin: "0 0 8px" }}>
            VM trap: <b>{trap}</b> — ループ停止。Reset で復帰します。
          </p>
        )}

        <canvas
          ref={canvasRef}
          onClick={() => set("attack", 1)}
          style={{
            display: "block",
            borderRadius: 10,
            border: "1px solid #1e293b",
            cursor: ready ? "pointer" : "default",
            imageRendering: "pixelated",
          }}
        />

        <div style={{ display: "flex", gap: 10, marginTop: 12, alignItems: "center" }}>
          <button onClick={() => set("attack", 1)} style={btn} disabled={!ready}>
            Attack ▶
          </button>
          <button onClick={reset} style={ghost}>Reset</button>
          <span style={{ color: "#64748b", fontSize: 12 }}>
            canvas クリック / Space でも攻撃
          </span>
        </div>
      </div>
    </div>
  );
}

const shell = {
  minHeight: "100vh",
  background: "#0b1120",
  color: "#e2e8f0",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  fontFamily: "system-ui, sans-serif",
  padding: 24,
};
const btn = {
  padding: "9px 16px", borderRadius: 8, border: "none",
  background: "#2563eb", color: "#fff", fontSize: 14, fontWeight: 600, cursor: "pointer",
};
const ghost = {
  padding: "9px 16px", borderRadius: 8, border: "1px solid #334155",
  background: "transparent", color: "#cbd5e1", fontSize: 14, cursor: "pointer",
};
