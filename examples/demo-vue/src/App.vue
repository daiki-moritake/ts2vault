<script setup>
// ts2vault Vue demo — the same real-time Breakout as the React demo, driven by
// the official Vue binding `useVaultCanvas`. Vue only ever sees a <canvas> and
// the input slots; the game logic runs encrypted inside the Wasm VM.
import { onMounted, onUnmounted, watch } from "vue";
import { useVaultCanvas } from "@ts2vault/runtime/vue";
import logic from "./breakout.ts2?vault";

const W = 320;
const H = 180;
const START = { lives: 3 };

// A ?backend=2d|webgl|webgpu URL param can force one renderer (used by the e2e
// suite to exercise the 2D fallback); "auto" otherwise.
const forced =
  typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("backend") : null;

const { ready, error, trap, backendName, canvasRef, set, recover, getStats } = useVaultCanvas(
  logic,
  {
    width: W,
    height: H,
    initial: START,
    backend: ["2d", "webgl", "webgpu"].includes(forced) ? forced : "auto",
    onTrap: (info) =>
      console.warn(
        `[ts2vault] trap: ${info.name} (recoverable=${info.recoverable}) — ${info.message}`,
      ),
    onBackendFallback: (info) => {
      (window.__ts2vaultFallbacks ||= []).push(info);
      console.info(`[ts2vault] renderer: ${info.from} -> ${info.to}`);
    },
  },
);

// Expose the selected backend + a stats getter for the e2e suite (mirrors the
// React demo). Not game state — just which renderer is active and loop health.
watch(backendName, (b) => {
  if (b) window.__ts2vaultBackend = b;
});
onMounted(() => {
  window.__ts2vaultStats = getStats;
});
onUnmounted(() => {
  if (window.__ts2vaultStats === getStats) delete window.__ts2vaultStats;
});

// Real-time input: hold Arrow keys to move, Space (or click) to serve.
const held = { l: false, r: false };
const apply = () => {
  set("moveL", held.l ? 1 : 0);
  set("moveR", held.r ? 1 : 0);
};
const onDown = (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") {
    e.preventDefault();
    held.l = true;
    apply();
  } else if (e.code === "ArrowRight" || e.code === "KeyD") {
    e.preventDefault();
    held.r = true;
    apply();
  } else if (e.code === "Space") {
    e.preventDefault();
    set("serve", 1);
  }
};
const onUp = (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") {
    held.l = false;
    apply();
  } else if (e.code === "ArrowRight" || e.code === "KeyD") {
    held.r = false;
    apply();
  }
};
onMounted(() => {
  window.addEventListener("keydown", onDown);
  window.addEventListener("keyup", onUp);
});
onUnmounted(() => {
  window.removeEventListener("keydown", onDown);
  window.removeEventListener("keyup", onUp);
});

const serve = () => set("serve", 1);
const reset = () => {
  held.l = false;
  held.r = false;
  recover(START);
};
</script>

<template>
  <div class="shell">
    <div :style="{ width: W + 'px' }">
      <h1>
        ts2vault <span class="muted">Vue breakout demo</span>
      </h1>
      <p class="sub">
        物理・衝突・スコアはすべて Wasm VM 内で毎フレーム計算。盤面は &lt;canvas&gt; 一枚で、
        レンガやスコアは DOM として存在しません。
        <span v-if="backendName"> renderer: {{ backendName }}</span>
      </p>

      <p v-if="error" class="err">load error: {{ String(error.message) }}</p>
      <p v-if="trap" class="trap">VM trap: <b>{{ trap }}</b> — ループ停止。Reset で復帰します。</p>

      <canvas
        ref="canvasRef"
        role="img"
        aria-label="ブロック崩しの画面"
        @click="serve"
        :style="{ width: W + 'px', height: H + 'px' }"
        class="screen"
      ></canvas>

      <div class="controls">
        <button @click="serve" :disabled="!ready" class="btn">Serve ▶</button>
        <button @click="reset" class="ghost">Reset</button>
        <span class="muted">← → で移動 / Space（or クリック）でサーブ</span>
      </div>
    </div>
  </div>
</template>

<style>
body {
  margin: 0;
}
.shell {
  min-height: 100vh;
  background: #0b1120;
  color: #e2e8f0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: system-ui, sans-serif;
  padding: 24px;
}
h1 {
  font-size: 20px;
  margin: 0 0 2px;
}
.muted {
  color: #64748b;
  font-size: 13px;
}
.sub {
  color: #94a3b8;
  font-size: 12px;
  margin: 0 0 12px;
}
.err {
  color: #f87171;
}
.trap {
  color: #fbbf24;
  font-size: 12px;
  margin: 0 0 8px;
}
.screen {
  display: block;
  border-radius: 10px;
  border: 1px solid #1e293b;
  image-rendering: pixelated;
}
.controls {
  display: flex;
  gap: 10px;
  margin-top: 12px;
  align-items: center;
}
.btn {
  padding: 9px 16px;
  border-radius: 8px;
  border: none;
  background: #2563eb;
  color: #fff;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}
.btn:disabled {
  opacity: 0.6;
  cursor: default;
}
.ghost {
  padding: 9px 16px;
  border-radius: 8px;
  border: 1px solid #334155;
  background: transparent;
  color: #cbd5e1;
  font-size: 14px;
  cursor: pointer;
}
</style>
