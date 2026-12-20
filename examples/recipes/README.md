# ts2vault レシピ集（非ゲームの実用例）

守りたい**計算ロジック**を `.ts2` に封じ込める、コピペで動く実例集です。
同梱の [demo-react](../demo-react) はリアルタイムゲームですが、ts2vault の本質は
**ロジック保護基盤**なので、ここではゲーム以外の代表的な用途を集めています。

各レシピは「正しさの証明」として Node 検証スクリプト（`verify.mjs`）を同梱して
います。実コンパイラでビルドし、実 VM にロードして、期待どおりの判定になることを
`assert` します。

English: **[README.en.md](README.en.md)** ／ 使い方の全体像は
[../../docs/quickstart.md](../../docs/quickstart.md)。

## 先に VM wasm をビルド

レシピはビルド済みの VM wasm を読み込みます。一度だけ:

```bash
npm install        # ルートで（このリポジトリ内）
npm run build:vm   # VM を wasm32 にビルド
```

## レシピを動かす

```bash
node examples/recipes/license-check/verify.mjs
node examples/recipes/quiz-grading/verify.mjs
node examples/recipes/rate-limit/verify.mjs
```

各スクリプトは成功時に `OK` の 1 行を出力します（`assert` で検証）。

## 一覧

| レシピ | 隠すもの | 状態 |
| --- | --- | --- |
| [license-check](license-check/) | ライセンスキーのチェックサム・有効期限・ティア別機能フラグ | ステートレス |
| [quiz-grading](quiz-grading/) | 正解データと採点アルゴリズム（ストリーク・速度ボーナス） | ステートレス |
| [rate-limit](rate-limit/) | トークンバケットの容量・補充レート・不正検知のしきい値 | **ステートフル** |

---

### 1. license-check — ライセンス／エンタイトルメント検証

ライセンスキー（i32 スロットに詰めた 4 ワード）・当日・要求機能を VM に渡すと、
**チェックサム検証・有効期限・ティア別の機能解放**を VM 内で判定します。検証式・
しきい値・「秘密の pepper」はクライアントに平文で出ません。

ホスト側（抜粋）:

```js
import { loadVm, VaultModule } from "@ts2vault/runtime";
import logic from "./license.ts2?vault"; // Vite プラグイン経由

const vm = await loadVm(logic.wasm);
const m = VaultModule.create(vm, logic.module, logic.seed, logic.globalIndex, logic.nonce, logic.srcMap);

m.set("key0", key0); m.set("key1", key1); m.set("key2", key2); m.set("key3", key3);
m.set("today", currentDay);
m.set("wantFeature", FEAT_API);
m.tick();
if (m.get("ok") && m.get("allowed")) unlock();
```

> ⚠️ これは**多層防御の一枚**です。本丸の検証はサーバーに置いてください。
> クライアント側保護は「鍵の偽造とパッチを高コストにする」ためのものです。

### 2. quiz-grading — 隠した正解データで採点

正解データ（`keyAt` 関数）と採点式（ストリーク加点・満点かつ高速時のボーナス）を
VM 内に封じ込めます。クライアントは回答（`answers[0..7]`）と所要秒を渡し、**スコア
だけ**を読み出します。どの問題が正解かも配点式も露出しません。

> 言語サブセットに**配列リテラルは無い**ため、正解データは `const KEY = [...]` ではなく
> `keyAt(i)`（`switch`）で表現し、`answers` は固定長配列をホストが 1 要素ずつ
> `answers[0]`, `answers[1]`… と埋めます。

### 3. rate-limit — レート制限／不正検知（トークンバケット）

容量・補充レート・連打しきい値を隠したトークンバケット。アクション試行ごとに
現在時刻を渡して呼ぶと、VM が補充・許可判定・連打検知（`abuse`）を行います。
パラメータが JS に無いので、利用者が上限ギリギリを狙ったりしきい値をパッチしたり
しにくくなります。

> 他の 2 つと違い**ステートフル**です。バケット残量やタイムスタンプが tick をまたいで
> 保持されるので、**1 つの `VaultModule` インスタンス = 1 セッション**です。開始時に
> ホストが `tokens` を容量までシードします。

## このレシピ群の位置づけ

- どれも「整数演算に落とせるロジック」です（ts2vault の適用範囲。[../../docs/concepts.md](../../docs/concepts.md)）。
- 配列リテラル・文字列・浮動小数は使えません。金額などは最小単位の i32 で扱います。
- 難読化は**不可能化ではなく解析コストの引き上げ**です。脅威モデルは
  [../../docs/security.md](../../docs/security.md)。
