# 導入 — ts2vault を使い始める

English: **[getting-started.en.md](getting-started.en.md)**

`.ts2` の書き方、ビルドエラーの読み方、プラグインの設定、ランタイムの使い方、VM が止まったときの
回復方法を、小さな例で順に説明します。

**自分のアプリに入れて動かすまでの手順は [quickstart.md](quickstart.md) にあります。** パッケージは
まだ npm にないので、インストール方法もそちらを見てください（Rust が必要な場面も、そこの表に
まとめています）。

## 最小の例

守りたい計算だけを `.ts2` に書きます。モジュール直下の `let x: i32;` が**状態スロット**（外から
`set` / `get` できる値）、`tick()` が**1 回ぶんの実行**です。次の例は、値引きが始まる金額と
値引き率を隠した料金計算です。

```ts
// src/logic/price.ts2
const THRESHOLD: i32 = 12000; // 値引きが始まる金額（円）
const PERCENT_OFF: i32 = 8;

let subtotal: i32; // 入力: 小計（円）
let total: i32; // 出力: 値引き後の金額

export function tick(): void {
  total = subtotal;
  if (subtotal >= THRESHOLD) total -= Math.floor(subtotal * PERCENT_OFF / 100);
}
```

- **隠したい値は `const` に書きます。** 状態スロットの値は、アプリの JS から読み書きできるので
  秘密にはなりません。
- **値は 32 ビット整数（`i32`）と真偽値（`boolean`）だけです。** 小数・文字列・オブジェクトはありません。金額は円や
  セントなどの最小単位で扱い、割合は `Math.floor(x * 8 / 100)` のように書きます。四捨五入なら
  `Math.round()` です。割る前の積は 32 ビットを超えてもかまいません
  （[詳しく](language.md#math)）。
- **隠せるのは式と定数で、計算結果は隠せません。** 金額をいくつも入れて結果を比べれば、値引きの
  始まる金額は推測できます。請求額の確定はサーバーで行ってください。

使える構文は [language.md](language.md)、向いている用途は [concepts.md](concepts.md) にあります。
エディタで補完するには、[language.md の設定](language.md#エディタ補完のセットアップ)が必要です。

## ビルドエラー

サブセットにないものを書くと、ビルドが止まり、位置を**行・桁**と `^` で示します。たとえば、上の
値引きを `subtotal * 0.08` と書くと、次のようになります。

```text
ts2vault: only integer literals are allowed (no floats); write `* 0.08` as `* 8 / 100`, inside Math.round() (line 10:50)

10 |   if (subtotal >= THRESHOLD) total -= subtotal * 0.08;
                                                      ^
```

Vite の開発サーバでは同じ内容がブラウザに重ねて表示され、クリックするとファイルの該当箇所が
開きます。`.ts2` を保存すると、自動で再コンパイルされます。

## Vite プラグインの設定

`vite.config.js` にプラグインを足すと、`import logic from "./logic/price.ts2?vault"` が使えます。
`logic` には、暗号化されたバイトコード・復号に使う seed・スロット名の表・VM wasm の場所が入って
いて、ランタイムにはこれをそのまま渡します。本番ビルドに `.ts2` のソースコードは
入りません（開発サーバは、エラー表示のためにソースの行を送ります）。

```js
// vite.config.js
import { defineConfig } from "vite";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [
    ts2vault({
      // 本番用。鍵を渡したときだけ、その鍵でビルドした VM を使う
      wasmPath: process.env.TS2VAULT_KEY_B && "vendor/ts2vault_vm.wasm",
    }),
  ],
});
```

**本番ビルド（`vite build`）には、自分だけの鍵が必要です。** 環境変数 `TS2VAULT_KEY_B` に鍵を
設定し、同じ鍵でビルドした VM を `wasmPath` で指定します。鍵が公開の既定値のままだとビルドは
失敗します。手順は [quickstart.md の 5](quickstart.md#5-本番用にビルドする) にあります。

オプションはすべて省略できます。

| オプション | 既定 | 意味 |
| --- | --- | --- |
| `wasmPath` | — | 使う VM wasm のファイル（プロジェクトのルートからの相対パス） |
| `keyB` | 環境変数 `TS2VAULT_KEY_B`、なければ公開の既定値 | VM に埋め込んだ鍵。環境変数で渡すほうが安全です（設定ファイルはコミットされるため） |
| `allowDefaultKeyB` | `false` | `true` なら、公開の既定鍵のままでも本番ビルドを許す。デモや CI 用 |
| `nonce` | 環境変数 `TS2VAULT_NONCE`、なければ `0` | 鍵をリリースごとに変えるための値（→ [security.md](security.md)） |
| `rotateSeed` | `false` | `true` なら、ビルドで使った seed を台帳に記録し、同じバイト列を後から再現できるようにする。seed は `false` でも毎回ランダム |
| `manifest` | `ts2vault-build-manifest.json` | 台帳の出力先。公開フォルダには置かないこと |
| `report` | `false` | `true` なら、適用した難読化の集計（保護レポート）を出力する |
| `reportFile` | `ts2vault-protection-report.json` | 保護レポートの出力先 |
| `srcMap` | 開発時は `true`、本番ビルドは `false` | trap が起きた `.ts2` の行を引く表を出力するかどうか。本番でも `true` にする前に、[security.md の 7](security.md#7-限界正直に) を読んでください（解析の手がかりになります） |
| `profile` | `"balanced"` | 保護の強さのプリセット。`"none"`（暗号化と命令並べ替えのみ）・`"light"`（軽め・速い）・`"balanced"`（既定。プリセットを指定しないビルドと同じバイト列）・`"max"`（重め）。下の各ダイヤルはこれを上書きします |
| `overrides` | `[]` | ファイルごとに別のプリセット／ダイヤルを当てる配列。各要素は `{ include?, exclude?, profile?, ...ダイヤル }` で、`include`／`exclude` は Vite の `createFilter` パターン（glob か正規表現）で `.ts2` の絶対パスに照合します。**最初に一致した**要素が勝ちます。たとえば機密コアだけ `"max"`、残りは `"light"` にできます（正直な「役割別 VM」） |
| `flatten` | `true` | `false` なら制御フローの平坦化をやめる（デバッグ用。保護は弱くなる） |
| `weaveRate`・`fuseRate` | `1/16`・`1/2` | ダミー命令の割合と、演算を融合する割合。下げるとモジュールが小さく、`tick()` が速くなるが、難読化は薄くなる（[実測](design/deobf-cost-metric.md#2-量は何で決まり何を代償にするか)） |
| `wasm` | `"plain"` | `"obfuscated"` で、難読化ビルドした VM を使う（Docker が必要。→ [tools/README.md](../tools/README.md)） |

TypeScript のアプリでは、`?vault` の import に型が付くように、次のファイルを 1 つ置いてください。

```ts
// src/ts2vault.d.ts
/// <reference types="@ts2vault/vite/client" />
```

## ランタイムを使う

React・Vue・Svelte には専用のバインディングがあります。使い方と、そのまま動くコードは
[quickstart.md](quickstart.md#4-react-に組み込む) にあります。フレームワークを使わないときや、
Web Worker・テストで動かすときは、`VaultController` を直接使います。

```js
// src/main.js
import { loadVm, VaultController } from "@ts2vault/runtime";
import logic from "./logic/price.ts2?vault";

async function totalOf(subtotal) {
  const vm = await loadVm(logic.wasm);
  const price = new VaultController(vm, logic);

  price.set("subtotal", subtotal); // スロットに書き込む
  const result = price.tick(); // 1 回実行する。"ok" か、trap の名前が返る
  if (result !== "ok") throw new Error(`VM trap: ${result}`);
  return price.get("total"); // スロットを読み取る
}

totalOf(15000).then((total) => console.log(total)); // 13800
```

- `loadVm()` が返すのは、空の VM です。モジュールは `VaultController` が載せます。
- **1 つの VM に載るモジュールは 1 つだけ**なので、`loadVm()` は `.ts2` モジュール 1 つにつき
  1 回呼びます。同じ wasm のダウンロードは 1 回で済みます。
- 何度も計算するときは、`VaultController` を 1 つ作って使い回してください。

## VM が止まったら（trap）

ゼロ除算、終わらないループ、配列の範囲外アクセスなどが起きると、VM は安全に停止します。これを
**trap** と呼びます。`tick()` が `"ok"` の代わりに `"div-by-zero"` や `"step-limit"` といった名前を
返し、それ以降は進みません。アプリの JS が巻き込まれて落ちることはありません。

- **回復する**: `recover(initial?)` で、同じモジュールの新しい VM に入れ替わり、スロットは
  `initial` の値（省略時は最初に渡した `initial`）に戻ります。canvas の描画ループも再開します。
- **見せる**: React / Vue / Svelte では、`trap` に名前が入ります。「最初から」ボタンを出す例が
  [quickstart.md の 4-b](quickstart.md#4-b-usevaultcanvas--canvas-に描く) にあります。
- **記録する**: `onTrap(info)` に、名前・説明・`recoverable` と、コード上の位置（`pc`）が
  渡されます。開発サーバでは、起きた `.ts2` の行と桁も付きます。本番ビルドでは、`srcMap: true` を
  指定したときだけ付きます。`recoverable` が `false` なら、モジュールが壊れているか VM と合って
  いないので、`recover()` しても直りません。
- **数える**: `getStats()` が `{ ticks, traps, lastTrap, fps, lastSteps, peakSteps, stepLimit }` を
  返します。呼んでも再描画は起きません。`lastSteps` と `peakSteps` は、直近の tick と最も重かった
  tick の命令数で、`stepLimit` を超えると `"step-limit"` で止まります。

## 次に読むもの

- [security.md](security.md) — 何を守り、何を守らないか。鍵の扱い
- [cli.md](cli.md) — Vite を使わないビルド（Next.js、webpack など）
- [examples/recipes/](../examples/recipes/) — そのまま使える例
