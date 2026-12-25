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
node examples/recipes/fixed-point/verify.mjs
```

各スクリプトは成功時に `OK` の 1 行を出力します（`assert` で検証）。

### 等価性証明書（難読化がロジックを壊していないか）

quiz-grading には**等価性証明書**も同梱しています。`verify.mjs` が「特定入力で正しい」
ことを示すのに対し、こちらは測定三部作③と同じ 2 本立て（独立 AST オラクル差分 + SMT）で
「難読化後もソースと同じ関数か」をビルド時に検査し、PASS と**正直な限界**を表示します。

```bash
npm run build:vm   # 一度だけ（VM wasm をビルド。Z3 は devDependency）
node examples/recipes/quiz-grading/certify.mjs
```

## 一覧

| レシピ | 隠すもの | 状態 |
| --- | --- | --- |
| [license-check](license-check/) | ライセンスキーのチェックサム・有効期限・ティア別機能フラグ | ステートレス |
| [quiz-grading](quiz-grading/) | 正解データと採点アルゴリズム（ストリーク・速度ボーナス） | ステートレス |
| [rate-limit](rate-limit/) | トークンバケットの容量・補充レート・不正検知のしきい値 | **ステートフル** |
| [fixed-point](fixed-point/) | 小数が要る計算（複利・イージング・比率）の固定小数点テクニック | ステートレス |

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

正解データ（`const KEY` ルックアップ表）と採点式（ストリーク加点・満点かつ高速時の
ボーナス）を VM 内に封じ込めます。クライアントは回答（`answers[0..7]`）と所要秒を渡し、
**スコアだけ**を読み出します。どの問題が正解かも配点式も露出しません。

> 正解データは `const KEY: i32[] = [...]` ——**TypeScript とまったく同じ書き方**です。
> `const` 配列はイミュータブルなコンパイル時データで、定数添字はその値へ畳み込まれ、
> 動的添字は境界チェック付きの選択に展開されます。だから平文の配列はメモリ上に残らない
> のに、ソースは普通の TS として読めます（M42。以前は手書きの `keyAt()` スイッチが必要
> でした）。`answers` は可変の固定長配列で、ホストが 1 要素ずつ
> `answers[0]`, `answers[1]`… と埋めます。

### 3. rate-limit — レート制限／不正検知（トークンバケット）

容量・補充レート・連打しきい値を隠したトークンバケット。アクション試行ごとに
現在時刻を渡して呼ぶと、VM が補充・許可判定・連打検知（`abuse`）を行います。
パラメータが JS に無いので、利用者が上限ギリギリを狙ったりしきい値をパッチしたり
しにくくなります。

> 他の 2 つと違い**ステートフル**です。バケット残量やタイムスタンプが tick をまたいで
> 保持されるので、**1 つの `VaultModule` インスタンス = 1 セッション**です。開始時に
> ホストが `tokens` を容量までシードします。

### 4. fixed-point — 小数を使う計算（固定小数点）

`.ts2` は `i32` のみで浮動小数はありません。複利・イージング・比率など**小数が要る
計算**の定石が固定小数点（値を `値 * 2^FP` で保持し、下位 FP ビットを小数部とする）です。
乗除は専用 VM 命令 `mulfp(a, b, s)` / `divfp(a, b, s)` を使います。

```ts2
const FP: i32 = 8;              // Q8。1.0 == 256
function mul(a: i32, b: i32): i32 { return mulfp(a, b, FP); }  // (a*b) >> FP
function div(a: i32, b: i32): i32 { return divfp(a, b, FP); }  // (a<<FP) / b
```

> なぜ専用命令か: 固定小数点の乗算 `(a*b) >> FP` は、現実的な大きさの値でも中間積
> `a*b` が 32bit を溢れて壊れます（例: Q8 で 300.0 × 200.0 は 42bit 必要）。`mulfp`/`divfp`
> は中間を **64bit** で計算してから i32 へ戻すので、i32 の範囲内なら小数まで正確です。
> `divfp` は `b==0` で `div-by-zero` トラップ（復帰可能）。詳細は
> [../../docs/bytecode.md](../../docs/bytecode.md) の `MULFP`/`DIVFP`。

### 5. secret-code — 隠した合言葉の一致判定（ハッシュ還元）

秘密の合言葉 `"OPEN-SESAME"` を**平文でバンドルに残さず**、入力が一致するか判定します。
`hash("OPEN-SESAME")` はコンパイル時に i32 定数へ畳み込まれ（元の文字列はバイトコードに
残らない）、実行時は入力バッファを同じハッシュに通して比較します。

```ts2
if (len === 11) {
  good = hash(buf, 11) === hash("OPEN-SESAME") ? 1 : 0;   // 普通の TS として書ける
}
```

> 文字列を VM に持たせず**判定ロジックだけ**を封じ込める発想です。`hash()` は FNV-1a +
> triple32 を既存の `MUL`/`XOR`/`SHR` 命令へ脱糖するので VM 命令追加はなく、難読化層に溶け込みます。
> **ただし難読化であって暗号ではありません**: クライアントでハッシュ関数が見えるので、低エントロピーの
> 合言葉は総当たりで破れます。真の鍵判定はサーバーで。設計の全文は
> [../../docs/design/hash-reduction.md](../../docs/design/hash-reduction.md)。

## このレシピ群の位置づけ

- どれも「整数演算に落とせるロジック」です（ts2vault の適用範囲。[../../docs/concepts.md](../../docs/concepts.md)）。
- `const` 配列リテラル（`const K: i32[] = [...]`）は使えます＝不変のルックアップ表。
  書き換え可能な配列はまだ固定長宣言（`let a: i32[N]`）のみです。文字列・浮動小数は
  使えません。金額などは最小単位の i32 で扱うか、小数が要るなら固定小数点
  （[fixed-point](fixed-point/) レシピ）を使います。
- 難読化は**不可能化ではなく解析コストの引き上げ**です。脅威モデルは
  [../../docs/security.md](../../docs/security.md)。
