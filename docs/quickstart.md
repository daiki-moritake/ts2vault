# クイックスタート（技術スタック別）

守りたいロジックを `.ts2` に書き、既存の Web アプリに組み込むまでの最短手順です。
概念や全体像は [concepts.md](concepts.md) を、インストールの詳細は
[getting-started.md](getting-started.md) を参照してください。

English: **[quickstart.en.md](quickstart.en.md)**

## 対応スタック

ts2vault の `@ts2vault/vite` は **Vite プラグイン**です。したがって、ビルドに
**Vite を使うスタック**に組み込めます。

| スタック                         | 対応     | 備考                                                                 |
| -------------------------------- | -------- | -------------------------------------------------------------------- |
| **React + Vite**                 | ✅ 公式  | `@ts2vault/runtime/react` の `useVaultCanvas` / `useVault` を同梱     |
| Vue + Vite                       | ✅       | フレームワーク非依存の `VaultModule` API を使う（[下記](#他スタックへの応用)） |
| Svelte / SvelteKit               | ✅       | 同上。SvelteKit は VM を **クライアントのみ**で動かす（SSR 不可）     |
| バニラ JS + Vite                 | ✅       | `loadVm` + `VaultModule.create` を直接使う最小構成                    |
| Astro（Vite ベース）             | ✅       | アイランドをクライアントで水和し、その中で VM を動かす               |
| **Next.js（既定）/ webpack 等**  | ❌       | Vite を使わないため非対応。Vite ベースへ寄せるか別経路が必要         |

> このクイックスタートは **React + Vite** を軸に、最小の手順を示します。
> 他スタックは同じ VM・同じ runtime を使い、React バインディングの代わりに
> フレームワーク非依存 API を呼ぶだけです（[他スタックへの応用](#他スタックへの応用)）。

## 0. 前提

- **Node.js ≥ 20**
- **Vite ≥ 4**（`@ts2vault/vite` の peerDependency）
- React バインディングを使う場合は **React ≥ 17**（`@ts2vault/runtime` の peerDependency）
- Rust のビルドは **不要**。VM の wasm はプラグインが配信します。

## 1. インストール

> ⚠️ **現状、パッケージは npm に未公開です**（`private: true` / version `0.0.1`）。
> そのため `npm install @ts2vault/vite` はまだ使えません。公開前の現時点で
> 組み込むには、次の 3 手段のいずれかを使ってください。公開後は手段 A が
> `npm i -D @ts2vault/vite` に置き換わります。

導入するパッケージは 2 つです。

- `@ts2vault/vite` — ビルド時プラグイン（`.ts2` → 暗号化バイトコード、VM wasm の配信）
- `@ts2vault/runtime` — 実行時ローダ／線形メモリ境界（React バインディングを含む）

### 手段 A — tarball を作って入れる（推奨 / 公開パッケージに最も近い）

ts2vault リポジトリ側で tarball を作ります。`prepack` が VM wasm を
パッケージに同梱するので、組み込み先では `wasm: "plain"`（既定）が
**箱出しで**動きます。

```bash
# ts2vault リポジトリで（crate の wasm を一度ビルドしてから）
npm install
npm run build:vm
npm pack -w @ts2vault/vite -w @ts2vault/runtime --pack-destination /tmp/ts2vault-pkgs
```

出力された 2 つの `.tgz` を、あなたのアプリ側で入れます。

```bash
# あなたの Vite アプリで
npm i -D /tmp/ts2vault-pkgs/ts2vault-vite-0.0.1.tgz
npm i    /tmp/ts2vault-pkgs/ts2vault-runtime-0.0.1.tgz
```

### 手段 B — リポジトリを clone して npm workspace に入れる

あなたのアプリを ts2vault モノレポの `examples/` 配下に置くか、ルートの
`workspaces` に自分のアプリのパスを足します。`npm install` 一発で
`@ts2vault/vite` / `@ts2vault/runtime` がシンボリックリンクされ、
`import ts2vault from "@ts2vault/vite"` がそのまま解決されます。

```bash
git clone https://github.com/daiki-moritake/ts2vault.git
cd ts2vault
# あなたのアプリを examples/my-app などに置き、ルートで:
npm install
npm run build:vm   # VM wasm を一度ビルド
```

### 手段 C — Vite の `resolve.alias` でソースを直接参照

clone したソースへ alias を張る方法です（同梱デモ `examples/demo-react` と
同じやり方）。npm install 不要ですが、VM wasm の場所を `wasmPath` で
**明示**する必要があります（ソース直参照では同梱 wasm が無いため）。

```js
// vite.config.js
import ts2vault from "../ts2vault/packages/vite-plugin/src/index.js";

export default {
  plugins: [
    ts2vault({
      // crate のビルド出力を明示（手段 A/B では不要）
      wasmPath: "../ts2vault/crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
    }),
  ],
  resolve: {
    alias: [
      // 具体的な "/react" を先に（順序が重要）
      { find: "@ts2vault/runtime/react", replacement: "/abs/path/ts2vault/packages/runtime/src/react.js" },
      { find: "@ts2vault/runtime",       replacement: "/abs/path/ts2vault/packages/runtime/src/index.js" },
    ],
  },
};
```

## 2. 守りたいロジックを `.ts2` で書く

`.ts2` は TypeScript のサブセットです。モジュール直下の `let x: i32;` が
**外から読み書きできる状態スロット**、`tick()` が **1 ステップの実行単位**です。
許容構文の正確な定義は [language.md](language.md) を参照してください。

```ts
// src/score.ts2 — 採点ロジックの一例（中身をクライアントに晒さない）
let answer: i32; // 状態スロット（外から set/get できる）
let guess: i32;
let score: i32;

function grade(a: i32, g: i32): i32 {
  return a === g ? 100 : max(100 - abs(a - g), 0);
}

export function tick(): void {
  score = grade(answer, guess);
}
```

サブセット外（浮動小数・文字列・未宣言変数など）はビルドエラーになり、
行・桁・キャレット付きで報告されます。

## 3. Vite プラグインを有効化する

```js
// vite.config.js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [
    react(),
    ts2vault(),
  ],
});
```

`.ts2` を `?vault` 付きで import すると、ビルド時に暗号化・多態化された
バイトコードと VM wasm が 1 つの `logic` オブジェクトにまとまって渡されます。
平文の `.ts2` はブラウザに一切届きません。

```ts
import logic from "./score.ts2?vault";
// logic = { module, seed, nonce, globals, globalIndex, srcMap, wasm }
```

## 4. React + Vite に組み込む

用途に応じて 2 つのフックがあります（`@ts2vault/runtime/react`）。

| フック            | 用途                                               | 実行                          |
| ----------------- | -------------------------------------------------- | ----------------------------- |
| `useVault`        | スカラー計算（採点・検証・料金計算など）           | **自分で `tick()` を呼ぶ**    |
| `useVaultCanvas`  | リアルタイム描画（ゲーム・物理・アニメーション）   | 自動で ~60fps ループ + canvas |

### 4-a. `useVault` — 計算ロジックを隠す

canvas を使わず、スロットを `set` して `tick()` を呼び、結果を `state` から
読むパターンです。採点・ライセンス検証・料金計算などに向きます。

```jsx
import { useVault } from "@ts2vault/runtime/react";
import logic from "./score.ts2?vault";

export default function Grader() {
  const { ready, error, trap, state, tick, set } = useVault(logic, {
    initial: { answer: 42 },
    onTrap: (info) => console.warn("[ts2vault] trap:", info.name, info.message),
  });

  if (error) return <p>load error: {String(error.message)}</p>;
  if (!ready) return <p>loading…</p>;

  const check = (g) => {
    set("guess", g); // スロットを書く
    tick();          // VM を 1 ステップ進める
  };

  return (
    <div>
      <button onClick={() => check(42)}>answer=42 を採点</button>
      {/* 計算式も answer の値も DOM・バンドルには現れない */}
      <p>score: {state.score ?? 0}</p>
      {trap && <p>VM trap: {trap}</p>}
    </div>
  );
}
```

### 4-b. `useVaultCanvas` — リアルタイム描画

`canvasRef` を `<canvas>` に渡すだけで、VM が毎フレーム `tick()` して
描画コマンドを canvas に反映します。バックエンドは既定で `"auto"`
（WebGL2 が使えればそれ、無ければ Canvas 2D）。

```jsx
import { useVaultCanvas } from "@ts2vault/runtime/react";
import logic from "./game.ts2?vault";

const W = 320;
const H = 180;

export default function Game() {
  const { ready, error, trap, canvasRef, set, recover } = useVaultCanvas(logic, {
    width: W,
    height: H,
    initial: { lives: 3 },
    backend: "auto", // "2d" | "webgl" | "webgpu" | "auto"
    onTrap: (info) =>
      console.warn(`[ts2vault] trap: ${info.name} — ${info.message}`),
    onBackendFallback: (info) =>
      console.info(`[ts2vault] renderer: ${info.from} -> ${info.to}`),
  });

  if (error) return <p>load error: {String(error.message)}</p>;

  return (
    <div>
      <canvas ref={canvasRef} style={{ width: W, height: H, imageRendering: "pixelated" }} />
      {trap && <p>VM trap: {trap} — Reset で復帰</p>}
      <button onClick={() => recover({ lives: 3 })} disabled={!ready}>
        Reset
      </button>
    </div>
  );
}
```

**入力の渡し方**：キー入力やポインタは `set("slotName", value)` でスロットに
書き込み、VM が毎フレームそれを読みます。完全な実装例は同梱デモ
[examples/demo-react/src/App.jsx](../examples/demo-react/src/App.jsx)
（リアルタイム Breakout）を参照してください。

### フックの戻り値

- `useVault` → `{ ready, error, trap, state, tick, set, recover, getStats }`
- `useVaultCanvas` → `{ ready, error, trap, backendName, canvasRef, set, recover, getStats }`

共通のオプション：`initial`（スロット初期値）、`onTrap`（トラップ通知）。
`recover(initial?)` は VM を作り直してトラップから復帰します。
`getStats()` は累積のティック数・トラップ数を返します（再レンダーを起こしません）。

## 5. 本番リリース前の必須設定（鍵ハードニング）

> 🔑 **本番リリース前に `TS2VAULT_KEY_B` を独自の秘密値に設定してください。**

既定の `keyB` はソースに平文で入っており、公開リポジトリでは誰でも読めます。
既定のまま本番ビルドすると分割鍵の防御が無効になるため、**本番ビルドは
既定値のままだと失敗します**（fail-closed, M39）。

同じ値を **プラグインと VM wasm ビルドの両方**に設定します。

```bash
# VM wasm を独自 keyB でビルド
TS2VAULT_KEY_B=0xＡＢＣＤ... npm run build:vm

# プラグイン側にも同じ値を渡す（例: vite.config.js の keyB オプション、
# または環境変数経由。詳細は security.md / plugin の index.d.ts）
```

意図的に既定値のまま検証用ビルドをしたい場合のみ、プラグインに
`allowDefaultKeyB: true` を渡してエラーを回避できます（本番では使わないこと）。
詳細とソース公開時の強度の整理は [security.md](security.md) を参照してください。

## 他スタックへの応用

React 以外のスタックでも、**同じ VM・同じ runtime** を使います。異なるのは
React バインディング（`useVault` / `useVaultCanvas`）の代わりに、
フレームワーク非依存の `VaultModule` API を直接呼ぶ点だけです。

```js
// どのフレームワークでも共通。Vite プラグインが渡す logic を使う。
import { loadVm, VaultModule } from "@ts2vault/runtime";
import logic from "./game.ts2?vault";

const vm = await loadVm(logic.wasm);
const m = VaultModule.create(
  vm,
  logic.module,
  logic.seed,
  logic.globalIndex,
  logic.nonce,
  logic.srcMap,
);

m.set("lives", 3);
const result = m.tick(); // "ok" またはトラップ名
const score = m.get("score");
const cmds = m.drawCommands(); // 描画コマンド（canvas に流せる）
```

canvas 描画は `@ts2vault/runtime/canvas` と `@ts2vault/runtime/backends` の
ヘルパーで行えます。

```js
import { setupCanvas, renderDrawBuffer } from "@ts2vault/runtime/canvas";
import { createBackend } from "@ts2vault/runtime/backends";
```

- **Vue + Vite**：`onMounted` で `loadVm` → `VaultModule.create`、
  `requestAnimationFrame` ループで `m.tick()` と描画。状態は `ref` に反映。
- **Svelte / SvelteKit**：`onMount`（クライアントのみ）で同様に初期化。
  SvelteKit は SSR 中に VM を触らないよう、必ず `onMount` 内で行う。
- **バニラ JS + Vite**：上記スニペットをそのまま使い、`requestAnimationFrame`
  で回すだけ。

いずれも `.ts2`・`vite.config.js`・本番の keyB 設定（§2・§3・§5）は共通です。

## 動く実例（レシピ集）

非ゲーム用途の**コピペで動く完成例**を
[examples/recipes/](../examples/recipes/) に用意しています（各レシピは Node 検証
スクリプト付きで、実コンパイラ＋実 VM で期待どおりの判定になることを確認できます）。

- **license-check** — ライセンスキー検証（チェックサム・有効期限・ティア別機能）
- **quiz-grading** — 隠した正解データでの採点（ストリーク・速度ボーナス）
- **rate-limit** — トークンバケットのレート制限／連打検知（ステートフル）

---

関連ドキュメント：
[concepts.md](concepts.md)（何を解決するか）/
[getting-started.md](getting-started.md)（インストール詳細）/
[language.md](language.md)（`.ts2` 言語仕様）/
[security.md](security.md)（脅威モデル・鍵）/
[architecture.md](architecture.md)（内部構成）
