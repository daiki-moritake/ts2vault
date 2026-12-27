# ts2vault レシピ集（非ゲームの実用例）

守りたい**計算ロジック**を `.ts2` に封じ込める、コピペで動く実例集です。
同梱の [demo-react](../demo-react) はリアルタイムゲームですが、ts2vault の本質は
**ロジック保護基盤**なので、ここではゲーム以外の代表的な用途を集めています。

各レシピには、動作を確かめる Node 検証スクリプト（`verify.mjs`）を同梱して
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
node examples/recipes/secret-code/verify.mjs
node examples/recipes/pricing-rules/verify.mjs
node examples/recipes/ab-bucketing/verify.mjs
```

各スクリプトは `assert` で検証し、成功すると最後の行に `OK`（fixed-point は `PASS`）と出力します。

### 等価性証明書（難読化がロジックを壊していないか）

quiz-grading には**等価性証明書**も同梱しています。`verify.mjs` が「特定入力で正しい」
ことを示すのに対し、このスクリプトは測定三部作③と同じ 2 本立て（別に書いた
AST 解釈器との差分 + SMT）で「難読化後もソースと同じ結果か」を検査し、結果と**限界**を表示します。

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
| [secret-code](secret-code/) | 合言葉そのもの（平文を残さずハッシュ還元で一致判定） | ステートレス |
| [pricing-rules](pricing-rules/) | 割引ティア・クーポン表・税率（整数セントの価格計算） | ステートレス |
| [ab-bucketing](ab-bucketing/) | ハッシュ・ソルト・ロールアウト率（決定論的な A/B 振り分け） | ステートレス |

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
スコア・正解数・全問正解かどうかを読み出します。正解データと配点式は、バンドルにそのままの形では
入りません。

> ⚠️ 回答を何度も変えてスコアを比べれば、正解は推測できます。練習用のクイズに使い、試験の採点は
> サーバーで行ってください。

> 正解データは `const KEY: i32[] = [...]` ——**TypeScript とまったく同じ書き方**です。
> `const` 配列はイミュータブルなコンパイル時データで、定数添字はその値へ畳み込まれ、
> 動的添字は境界チェック付きの選択に展開されます。だから平文の配列はメモリ上に残らない
> のに、ソースは普通の TS として読めます（M42。以前は手書きの `keyAt()` スイッチが必要
> でした）。`answers` は可変の固定長配列で、ホストが 1 要素ずつ
> `answers[0]`, `answers[1]`… と埋めます。

### 3. rate-limit — レート制限／不正検知（トークンバケット）

容量・補充レート・連打しきい値を隠したトークンバケット。アクション試行ごとに
現在時刻を渡して呼ぶと、VM が補充・許可判定・連打検知（`abuse`）を行います。
パラメータが JS に無いので、利用者が上限をコードから読み取ったり、しきい値をパッチしたり
しにくくなります。ただし、何回まで許可されるかは、実際に試せば数えられます。

> ほかのレシピと違い**ステートフル**です。バケット残量やタイムスタンプが tick をまたいで
> 保持されるので、**1 つの `VaultModule` インスタンス = 1 セッション**です。バケットは最初の
> 呼び出しで VM が満タンにします。ホストが `tokens` に初期値を書くと、その値（＝隠したい容量）が
> バンドルに残ってしまうからです。

### 4. fixed-point — 小数を使う計算（固定小数点）

`.ts2` に浮動小数はありません。複利・イージング・比率など**小数が要る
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
if (len === 11 && hash(buf, 11) === hash("OPEN-SESAME")) {
  ok = true;   // 普通の TS として書ける
}
```

> 文字列を VM に持たせず**判定ロジックだけ**を封じ込める発想です。`hash()` は FNV-1a +
> triple32 を既存の `MUL`/`XOR`/`SHR` 命令へ脱糖するので VM 命令追加はなく、難読化層に溶け込みます。
> **ただし難読化であって暗号ではありません**: クライアントでハッシュ関数が見えるので、低エントロピーの
> 合言葉は総当たりで破れます。真の鍵判定はサーバーで。設計の全文は
> [../../docs/design/hash-reduction.md](../../docs/design/hash-reduction.md)。

### 6. pricing-rules — 割引・税の価格計算エンジン（整数セント）

カート（小計セント・点数・クーポンコード）を VM に渡すと、**割引・税・最終合計**を
返します。割引ティアのしきい値・クーポン表・税率はクライアントに平文で出ません。
買い手が「あと $X で次のティア」を読み取ったり、バンドルからクーポンを拾ったりでき
なくなります。

```ts2
// 金額は整数セント、割合は basis point（1 bp = 0.01%。15% は 1500、8.8% は 880）。
function pctOf(cents: i32, bps: i32): i32 {
  return Math.round(cents * bps / 10000);   // 普通の TS として書ける
}
```

> **金額は浮動小数で持たない**のが鉄則です（サブセットにもありません）。割合も basis point の
> 整数で持てば、誤差がありません。[fixed-point](fixed-point/) のような 2 進の固定小数点では
> 15% を正確に表せず、同じ計算を Q16 と切り捨てで書くと、$1,000 までのカートの約半分で、合計が
> 1〜2 セントずれました。`cents * bps` だけなら、15% のとき約 $14,316 で i32 を溢れますが、
> `Math.round()` の中で割る積は 64 ビットで計算します。i32 に入る金額なら、**どれもセント単位で
> 正確**です。端数は最も近いセントに丸め、ちょうど半分なら切り上げます。
>
> クーポンとティアの割引はスタックし、合計 50% で頭打ちになります（出荷時の率では最大でも
> 15% + 12% = 27% なので、率を上げたときの歯止めです）。`verify.mjs` は、割引・税・合計・ティアの
> 4 つを、別の式で書いた BigInt の参照実装と突き合わせます。対象は、$300 までの全金額とクーポン
> 3 通りの組み合わせ（9 万件）と、境界や最大の金額です。上限は、率を上げた版で確かめます。
>
> ⚠️ これは**多層防御**であって課金の正ではありません。実際に請求する価格はサーバーで
> 計算し、これは表示価格を正直に保ち、ルールを秘匿するために使ってください。

### 7. ab-bucketing — 決定論的な A/B（フィーチャーフラグ）振り分け

安定したユーザー ID と実験 ID を渡すと、**安定したバケット 0..99 とバリアント**を返します。
ハッシュ・ソルト・ロールアウト率は、バンドルからは読めません。同じユーザーは毎回同じバケットに
入ります（リロードでちらつかず、判定にサーバー往復も不要）。バケットとバリアントはページが読む
値なので、利用者にも見えます。ページを書き換えれば好きなバリアントも選べるので、課金や権限の
判定はサーバーで行ってください。

```ts2
// 組み込み hash() は文字列リテラル／名前付き配列専用なので、スカラ id は自前で撹拌する。
// （license-check と同じ MurmurHash 風の 1 ステップ。純 i32・決定論的）
const h: i32 = mix(userId, SALT ^ experiment);
const bucket: i32 = (h & 0x7fffffff) % 100;   // 符号ビットを落としてから剰余
```

> `%` は i32 が負だと負を返すので、先に符号ビットを落として 0..99 に正規化します。実験 ID で
> ソルトするので、同じユーザーでも実験ごとに独立に振り分きます。`verify.mjs` は VM のバケットを
> i32 参照実装と突き合わせ（負値・INT_MIN/MAX 含む）、決定論性・境界・おおむね均等な分布
> （設定した 60% 付近に着地）まで検証します。
>
> ⚠️ これは**多層防御**であってエンタイトルメントの正ではありません。実際に効くもの（課金・
> アクセス）はサーバーで判定してください。

## このレシピ群の位置づけ

- どれも「整数演算に落とせるロジック」です（ts2vault の適用範囲。[../../docs/concepts.md](../../docs/concepts.md)）。
- `const` 配列リテラル（`const K: i32[] = [...]`）は使えます＝不変のルックアップ表。
  書き換え可能な配列はまだ固定長宣言（`let a: i32[N]`）のみです。文字列・浮動小数は
  使えません。金額などは最小単位の i32 で扱うか、小数が要るなら固定小数点
  （[fixed-point](fixed-point/) レシピ）を使います。
- 難読化は**不可能化ではなく解析コストの引き上げ**です。脅威モデルは
  [../../docs/security.md](../../docs/security.md)。
