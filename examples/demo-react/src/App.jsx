import { useEffect, useRef } from "react";
import { useVaultCanvas } from "@ts2vault/runtime/react";

// Game logic — a real-time Breakout, compiled + encrypted + polymorphized at
// build time by the Vite plugin. The single `logic` object carries the
// encrypted bytecode, the build seed, the state-slot name map AND the VM wasm.
// The plaintext .ts2 and the logic itself live inside the Wasm VM and never
// reach the browser. tick() runs ~60x/second: it integrates the ball's
// velocity, reflects off walls/paddle, tests 40 bricks for collision, scores,
// and draws the whole board. React is only a <canvas> plus key handlers that
// poke input slots.
import logic from "./breakout.ts2?vault";

const W = 320;
const H = 180;

// The VM builds its own board on the first tick (bricks, docked ball, paddle);
// the host only seeds the scalars it cares about. `lives` gives the run its
// starting lives; everything else the VM initializes.
const START = {
  lives: 3,
};

export default function App() {
  // backend defaults to "auto" (WebGL2 when available, else Canvas 2D). A
  // ?backend=2d|webgl URL param can force one — handy for the e2e suite to
  // exercise both renderers; harmless otherwise.
  const forcedBackend =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("backend")
      : null;

  const { ready, error, trap, backendName, canvasRef, set, recover, getStats } =
    useVaultCanvas(logic, {
      width: W,
      height: H,
      initial: START,
      backend: ["2d", "webgl", "webgpu"].includes(forcedBackend)
        ? forcedBackend
        : "auto",
      // Observability (M23): a host can log traps and renderer fallbacks without
      // threading state through render. Here we just record them for the e2e
      // suite and the console.
      onTrap: (info) => {
        window.__ts2vaultLastTrap = info;
        console.warn(`[ts2vault] trap: ${info.name} (recoverable=${info.recoverable}) — ${info.message}`);
      },
      onBackendFallback: (info) => {
        (window.__ts2vaultFallbacks ||= []).push(info);
        console.info(`[ts2vault] renderer fallback: ${info.from} -> ${info.to}`);
      },
    });

  // Expose the selected backend + a stats getter for the e2e test (not game
  // state — just which renderer is active and how the loop is doing).
  useEffect(() => {
    if (backendName) window.__ts2vaultBackend = backendName;
  }, [backendName]);
  useEffect(() => {
    window.__ts2vaultStats = getStats;
    return () => {
      if (window.__ts2vaultStats === getStats) delete window.__ts2vaultStats;
    };
  }, [getStats]);

  // Real-time input: hold ArrowLeft/ArrowRight to move, Space to serve a docked
  // ball. We keep the held-state in slots (moveL/moveR) that the VM reads every
  // frame, and pulse `serve` on keydown. The VM clears `serve` itself each tick.
  const heldRef = useRef({ l: false, r: false });
  useEffect(() => {
    const apply = () => {
      set("moveL", heldRef.current.l ? 1 : 0);
      set("moveR", heldRef.current.r ? 1 : 0);
    };
    const onDown = (e) => {
      if (e.code === "ArrowLeft" || e.code === "KeyA") {
        e.preventDefault(); heldRef.current.l = true; apply();
      } else if (e.code === "ArrowRight" || e.code === "KeyD") {
        e.preventDefault(); heldRef.current.r = true; apply();
      } else if (e.code === "Space") {
        e.preventDefault(); set("serve", 1);
      }
    };
    const onUp = (e) => {
      if (e.code === "ArrowLeft" || e.code === "KeyA") {
        heldRef.current.l = false; apply();
      } else if (e.code === "ArrowRight" || e.code === "KeyD") {
        heldRef.current.r = false; apply();
      }
    };
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
    };
  }, [set]);

  const reset = () => {
    // recover rebuilds a clean VM and reseeds; `started` resets to 0 so the VM
    // rebuilds its board on the next tick. Clears any trap too.
    heldRef.current = { l: false, r: false };
    recover(START);
  };

  // Serve by clicking the canvas as well (nice for touch / no-keyboard).
  const serve = () => set("serve", 1);

  return (
    <div style={shell}>
      <div style={{ width: W }}>
        <h1 style={{ fontSize: 20, margin: "0 0 2px" }}>
          ts2vault{" "}
          <span style={{ color: "#64748b", fontSize: 13 }}>breakout demo</span>
        </h1>
        <p style={{ color: "#94a3b8", fontSize: 12, margin: "0 0 12px" }}>
          リアルタイム物理・衝突・スコアはすべて Wasm VM 内で毎フレーム計算。
          盤面は &lt;canvas&gt; 一枚で、要素検証タブにレンガ・ボール・座標・
          スコアは一切 DOM として存在しません。
        </p>

        {error && (
          <p style={{ color: "#f87171" }}>load error: {String(error.message)}</p>
        )}
        {trap && (
          <p style={{ color: "#fbbf24", fontSize: 12, margin: "0 0 8px" }}>
            VM trap: <b>{trap}</b> — ループ停止。Reset で復帰します。
          </p>
        )}

        <canvas
          ref={canvasRef}
          role="img"
          aria-label="ブロック崩しの画面"
          onClick={serve}
          style={{
            display: "block",
            borderRadius: 10,
            border: "1px solid #1e293b",
            cursor: ready ? "pointer" : "default",
            imageRendering: "pixelated",
            width: W,
            height: H,
          }}
        />

        <div
          style={{ display: "flex", gap: 10, marginTop: 12, alignItems: "center" }}
        >
          <button onClick={serve} style={btn} disabled={!ready}>
            Serve ▶
          </button>
          <button onClick={reset} style={ghost}>
            Reset
          </button>
          <span style={{ color: "#64748b", fontSize: 12 }}>
            ← → で移動 / Space（or クリック）でサーブ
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
  padding: "9px 16px",
  borderRadius: 8,
  border: "none",
  background: "#2563eb",
  color: "#fff",
  fontSize: 14,
  fontWeight: 600,
  cursor: "pointer",
};
const ghost = {
  padding: "9px 16px",
  borderRadius: 8,
  border: "1px solid #334155",
  background: "transparent",
  color: "#cbd5e1",
  fontSize: 14,
  cursor: "pointer",
};
