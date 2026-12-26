# 導入 — ts2vault を使い始める

English: **[getting-started.en.md](getting-started.en.md)**

守りたいロジックを `.ts2` で書き、`@ts2vault/vite` で暗号化バイトコード＋VM wasm
として配線し、フレームワークにつなぐまでの最短手順です。言語の全仕様は
[language.md](language.md)、鍵管理と脅威モデルは [security.md](security.md) を参照してください。

## インストール

npm workspace です。**ルートで一度 `npm install`** すれば全パッケージが連携します。

```bash
npm install                  # 依存を一括インストール（このリポジトリ内）
```

> **自分のアプリに追加する場合:** パッケージは npm 未公開（`private: true`）のため、
> 公開されるまで `npm i -D @ts2vault/vite` は使えません。現状は tarball か
> npm workspace で導入します（3 手段は
> [quickstart.md](quickstart.md#1-インストール)）。公開後は
> `npm i -D @ts2vault/vite` だけで入ります。

VM の wasm は `@ts2vault/vite` に同梱されて配布されるため、Rust のビルドなしに
導入できます（`wasm: "obfuscated"` を使うときだけ別途 crate/Docker ビルドが要ります）。

## 最小の例

守りたい計算コアだけを `.ts2` に書きます。モジュール直下の `let x: i32;` が
**状態スロット**（外から `set`/`get` できる記憶領域）、`export function tick()` が
**1 ステップの実行単位**です。

```ts
// license.ts2 — ライセンスキー検証ロジック（中身をクライアントに晒さない）
let key: i32;      // 状態スロット（入力）
let today: i32;    // 現在日（整数エポック等）
let valid: i32;    // 状態スロット（出力）

function checksum(k: i32): i32 {
  return ((k ^ (k >>> 16)) * 2654435761) & 0x7fffffff;
}

export function tick(): void {
  let expiry: i32 = (key >>> 8) & 0xffff;        // キーに埋めた有効期限
  valid = (checksum(key) === 0 && today <= expiry) ? 1 : 0;
}
```

ビルド時に TypeScript Compiler API が AST を検証し、サブセット外（浮動小数・
文字列・未宣言変数など）は**ビルドエラー**になります。エラーは**行・列**と
該当行の**キャレット付き抜粋**で位置を示します。

```text
ts2vault: only integer literals are allowed (no floats) (line 4:22)

4 |   valid = score(key, 0.5);
                         ^
```

`.ts2` は本物の TypeScript サブセットなので、エディタ補完も効きます。プロジェクトの
`tsconfig`/`jsconfig` から同梱設定を継承してください。

```jsonc
{ "extends": "@ts2vault/compiler/tsconfig.ts2.json" }
```

> i32 整数のみ（浮動小数・文字列・オブジェクトなし）です。金額などは最小単位や
> 固定小数点で扱います。制約の詳細は [concepts.md](concepts.md)、許容構文の
> source of truth は [language.md](language.md) を参照してください。

## Vite プラグインの配線

`vite.config` にプラグインを足すと、`import logic from "./license.ts2?vault"` の
**戻り 1 つ**に、暗号化バイトコード・ビルド seed・状態スロット名マップ・そして
**VM wasm のフェッチ**まで含まれます。アプリ側で `fetch(wasmUrl)` したり seed を
手渡ししたりする配線は不要で、**平文の `.ts2` はブラウザに一切届きません**。

```js
// vite.config.js
import ts2vault from "@ts2vault/vite";
export default {
  plugins: [
    ts2vault({
      wasm: "plain",      // "plain" | "obfuscated" | wasm へのパス文字列
      rotateSeed: true,   // ビルドごとに全 seed を乱択し台帳(JSON)を出力
    }),
  ],
};
```

主なオプション:

| オプション | 役割 |
| --- | --- |
| `wasm` | 配信する VM。`"plain"`（同梱）／`"obfuscated"`（難読化ビルド成果物）／パス文字列 |
| `wasmPath` | wasm の明示パス |
| `rotateSeed` | ビルドごとに全 seed をローテーション |
| `manifest` | seed 台帳（JSON）の出力先 |
| `flatten` | `false` で直線バイトコード（デバッグ用。既定は平坦化有効） |
| `weaveRate` / `fuseRate` | ダミー命令と演算の融合の割合（既定は `1/16` と `1/2`）。下げるとモジュールが小さく、1 tick が速くなる代わりに、難読化は薄くなる。何が増減するかは[実測](design/deobf-cost-metric.md#2-量は何で決まり何を代償にするか)を参照 |
| `srcMap` | 実行時トラップを `.ts2` の行に対応づける表を出力する（既定は開発時のみ。`true` にする前に [security.md](security.md#7-限界正直に) を参照） |
| `keyB` | 分割鍵の秘密（→ [security.md](security.md)） |
| `nonce` | セッション／ビルド単位の鍵ローテーション（既定 `0`＝無効。→ [security.md](security.md)） |

`.ts2` を保存すると HMR で再コンパイルされます。コンパイルエラーは Vite/Rollup の
構造化エラー（`file:line:column` ＋コードフレーム）として surface され、エラー
オーバーレイのリンクから該当箇所へ直接ジャンプできます。

## フレームワーク連携

### まず知っておくこと: ランタイムコアは非依存

React や canvas は**連携パスの一つ**にすぎません。ランタイムの中核は
`VaultModule`（`@ts2vault/runtime` の `loadVm` が返す）で、これ自体は
**フレームワーク非依存**です。`tick()` で 1 ステップ進め、`get(name)`/`set(name, v)`
（または `getSlot(i)`/`setSlot(i, v)`）で状態スロットを読み書きするだけなので、
React も canvas も使わない純粋な計算用途でそのまま利用できます。

```js
import { loadVm } from "@ts2vault/runtime";
import logic from "./license.ts2?vault";

const vm = await loadVm(logic);
vm.set("key", userKey);
vm.set("today", epochDay);
vm.tick();
const ok = vm.get("valid");   // 計算結果だけを読み出す
```

### React: DOM に状態を表示する

`useVault(logic, { initial })` は `{ state, tick, set }` を返します（ほかに
`ready`・`error`・`trap`・`recover`・`getStats` も返ります）。`state.<スロット名>`
を表示し、`tick()` で 1 ステップ進めます。

```jsx
import { useVault } from "@ts2vault/runtime/react";
import logic from "./license.ts2?vault";

const { state, tick, set } = useVault(logic, { initial: { key: 0, today: 0 } });
// set("key", input) で入力、tick() で検証、state.valid を表示
```

### React: canvas に描画する

`useVaultCanvas(logic, { width, height, initial, backend })` は
`{ canvasRef, set, trap, recover }` を返します（ほかに `ready`・`error`・
`backendName`・`getStats`）。`<canvas ref={canvasRef} />` をマウントすると、
`requestAnimationFrame` ループが毎フレーム `tick()` して VM が emit した描画
コマンドを描きます。`backend` は `"auto"`（既定）｜`"webgpu"`｜`"webgl"`｜`"2d"`。
`"auto"` は WebGPU → WebGL → 2D の順に試します。GPU を使わない WebGPU
（ソフトウェア実装）は選びません。

```jsx
import { useVaultCanvas } from "@ts2vault/runtime/react";
import logic from "./demo.ts2?vault";

const { canvasRef, set, trap, recover } = useVaultCanvas(logic, {
  width: 320, height: 180, initial: { lives: 3 },
});
// <canvas ref={canvasRef} onClick={() => set("serve", 1)} />
// {trap && <Overlay onRestart={() => recover({ lives: 3 })}>VM trap: {trap}</Overlay>}
```

### trap からの回復と観測性

VM が trap（`step-limit`・`div-by-zero` など）すると、両フックは `trap` に
その名前をセットし、それ以上ティックを進めません（canvas 版は rAF ループを停止）。
`recover(initial?)` が同じモジュールから新しい VM を作り直し、状態を再シードして
trap を解除・ループを再開します。

- `classifyTrap(name)`（`@ts2vault/runtime`）で trap 名を
  `{ name, code, kind, recoverable, message }` に分類できます。`recoverable` は
  `recover()` で復帰が見込めるか（論理 trap は `true`、モジュール破損・非互換は
  `false`）を示します。
- `onTrap(info)` コールバックで trap を観測できます。
- `getStats()` は再レンダーを起こさない pull 型で `{ ticks, traps, lastTrap, fps }`
  を返します。

canvas・React 連携や描画バックエンドの詳細は実装デモ（`examples/demo-react`）を、
鍵（`keyB`／`nonce`）のローテーション運用は [security.md](security.md) を参照してください。
