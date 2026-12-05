import { useVault } from "@ts2vault/runtime/react";

// The game logic — compiled + encrypted at build time by the Vite plugin.
// What ships to the browser is the encrypted `module` bytes, nothing readable.
import logic from "./game.ts2?vault";

// The VM wasm, as a URL Vite will serve/fingerprint.
import wasmUrl from "./ts2vault_vm.wasm?url";

const START = {
  playerHp: 100,
  enemyHp: 80,
  playerAtk: 22,
  enemyAtk: 18,
  playerDef: 8,
  enemyDef: 6,
  over: 0,
};

export default function App() {
  const { ready, error, state, tick, set } = useVault({
    wasm: fetch(wasmUrl),
    module: logic.module,
    seed: logic.seed,
    globalIndex: logic.globalIndex,
    initial: START,
  });

  if (error) return <Shell><p style={{ color: "#f87171" }}>load error: {String(error.message)}</p></Shell>;
  if (!ready) return <Shell><p>loading VM…</p></Shell>;

  const over = state.over;
  const reset = () => { for (const [k, v] of Object.entries(START)) set(k, v); };

  return (
    <Shell>
      <div style={{ display: "grid", gap: 20 }}>
        <Fighter name="Player" hp={state.playerHp} max={START.playerHp} color="#60a5fa" />
        <Fighter name="Enemy"  hp={state.enemyHp}  max={START.enemyHp}  color="#f87171" />

        <div style={{ display: "flex", gap: 10, marginTop: 8 }}>
          <button onClick={tick} disabled={over !== 0} style={btn(over !== 0)}>
            Attack ▶ (1 tick)
          </button>
          <button onClick={reset} style={btn(false, true)}>Reset</button>
        </div>

        {over === 1 && <Banner text="💀 Player defeated" color="#f87171" />}
        {over === 2 && <Banner text="🏆 Enemy defeated" color="#4ade80" />}

        <details style={{ marginTop: 8, fontSize: 13, color: "#94a3b8" }}>
          <summary style={{ cursor: "pointer" }}>raw state window (what React sees)</summary>
          <pre style={{ fontSize: 12, overflowX: "auto" }}>
{JSON.stringify(state, null, 2)}
          </pre>
          <p>
            これは線形メモリ上の i32 スロットの写し。ダメージ計算式・分岐は
            すべて Wasm VM 内の暗号化バイトコードにあり、ここには存在しません。
          </p>
        </details>
      </div>
    </Shell>
  );
}

function Fighter({ name, hp, max, color }) {
  const pct = Math.max(0, Math.min(100, (hp / max) * 100));
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
        <strong>{name}</strong>
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{hp} / {max}</span>
      </div>
      <div style={{ background: "#1e293b", borderRadius: 6, height: 16, overflow: "hidden" }}>
        <div style={{ width: `${pct}%`, height: "100%", background: color, transition: "width .25s" }} />
      </div>
    </div>
  );
}

function Banner({ text, color }) {
  return (
    <div style={{ padding: "10px 14px", borderRadius: 8, background: "#0b1220", border: `1px solid ${color}`, color }}>
      {text}
    </div>
  );
}

function btn(disabled, ghost) {
  return {
    padding: "10px 16px",
    borderRadius: 8,
    border: ghost ? "1px solid #334155" : "none",
    background: ghost ? "transparent" : disabled ? "#334155" : "#2563eb",
    color: ghost ? "#cbd5e1" : "#fff",
    cursor: disabled ? "not-allowed" : "pointer",
    fontSize: 14,
    fontWeight: 600,
  };
}

function Shell({ children }) {
  return (
    <div style={{
      minHeight: "100vh", background: "#0f172a", color: "#e2e8f0",
      display: "flex", alignItems: "center", justifyContent: "center",
      fontFamily: "system-ui, sans-serif", padding: 24,
    }}>
      <div style={{ width: 420, maxWidth: "100%" }}>
        <h1 style={{ fontSize: 22, marginBottom: 4 }}>ts2vault <span style={{ color: "#64748b", fontSize: 14 }}>demo</span></h1>
        <p style={{ color: "#94a3b8", fontSize: 13, marginTop: 0, marginBottom: 20 }}>
          ロジックは暗号化バイトコード → Wasm VM の中。React は薄い表示層。
        </p>
        {children}
      </div>
    </div>
  );
}
