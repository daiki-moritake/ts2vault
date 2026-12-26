<script>
  // ts2vault Svelte demo — the same real-time Breakout as the React/Vue demos,
  // driven by the official Svelte binding `vaultCanvas` (an action). Svelte only
  // sees a <canvas> and the input slots; the game logic runs encrypted in the VM.
  import { vaultCanvas } from "@ts2vault/runtime/svelte";
  import logic from "./breakout.ts2?vault";

  const W = 320;
  const H = 180;
  const START = { lives: 3 };

  let ready = false;
  let trap = null;
  let error = null;
  let backendName = null;
  let handle = null; // { set, recover, getStats } from onReady

  const held = { l: false, r: false };
  const apply = () => {
    handle?.set("moveL", held.l ? 1 : 0);
    handle?.set("moveR", held.r ? 1 : 0);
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
      handle?.set("serve", 1);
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

  const serve = () => handle?.set("serve", 1);
  const reset = () => {
    held.l = false;
    held.r = false;
    handle?.recover(START);
    trap = null;
  };

  // A ?backend=2d|webgl|webgpu URL param forces one renderer (used by the e2e
  // suite to exercise the 2D fallback); "auto" otherwise.
  const forced =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("backend")
      : null;

  const params = {
    logic,
    width: W,
    height: H,
    initial: START,
    backend: ["2d", "webgl", "webgpu"].includes(forced) ? forced : "auto",
    onReady: (h) => {
      handle = h;
      backendName = h.backendName;
      ready = true;
      // Expose for the e2e suite (mirrors the React/Vue demos).
      window.__ts2vaultBackend = h.backendName;
      window.__ts2vaultStats = h.getStats;
    },
    onTrap: (info) => {
      trap = info.name;
      console.warn(`[ts2vault] trap: ${info.name} — ${info.message}`);
    },
    // The module could not be loaded (or drawing failed); a trap is not an error.
    onError: (e) => {
      error = e.message;
    },
    onBackendFallback: (info) => {
      (window.__ts2vaultFallbacks ||= []).push(info);
      console.info(`[ts2vault] renderer: ${info.from} -> ${info.to}`);
    },
  };
</script>

<svelte:window on:keydown={onDown} on:keyup={onUp} />

<div class="shell">
  <div style="width: {W}px">
    <h1>ts2vault <span class="muted">Svelte breakout demo</span></h1>
    <p class="sub">
      物理・衝突・スコアはすべて Wasm VM 内で毎フレーム計算。盤面は &lt;canvas&gt; 一枚で、
      レンガやスコアは DOM として存在しません。
      {#if backendName}<span> renderer: {backendName}</span>{/if}
    </p>

    {#if error}
      <p class="trap">エラー: {error}</p>
    {/if}
    {#if trap}
      <p class="trap">VM trap: <b>{trap}</b> — ループ停止。Reset で復帰します。</p>
    {/if}

    <!-- svelte-ignore a11y-no-interactive-element-to-noninteractive-role -->
    <canvas
      use:vaultCanvas={params}
      role="img"
      aria-label="ブロック崩しの画面"
      on:click={serve}
      style="width: {W}px; height: {H}px"
      class="screen"
    ></canvas>

    <div class="controls">
      <button on:click={serve} disabled={!ready} class="btn">Serve ▶</button>
      <button on:click={reset} class="ghost">Reset</button>
      <span class="muted">← → で移動 / Space（or クリック）でサーブ</span>
    </div>
  </div>
</div>

<style>
  :global(body) {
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
