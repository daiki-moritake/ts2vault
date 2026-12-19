# ts2vault

React 製ゲームの **ロジック・状態** を、独自バイトコード + 自作 VM（WebAssembly）に
閉じ込めて、リバースエンジニアリングを極限まで困難にするビルド基盤 + ランタイム。

React は薄い表示層に徹し、ゲームの頭脳（ダメージ計算・状態遷移・分岐）は
すべて暗号化された独自命令セットの中で動きます。開発者ツールで見えるのは
「`<canvas>` または最小 DOM」と「線形メモリ上の謎の数値配列」だけです。

> ステータス: **M1–M3 実装済み**（独自 VM・オペコード多態化・TS Compiler API
> 前段・`<canvas>` ドライバ・ディスパッチ難読化・バイトコード平坦化・言語機能拡充・
> 自前 LLVM パスによるインタプリタ IR 難読化）。**M4 実装済み**（DX: `@ts2vault/vite`
> プラグイン独立化・API 簡素化／信頼性: trap 回復・診断／固定長配列／改ざん検知
> ダイジェスト／難読化ビルドの CI 検証）。**M9–M11 実装済み**（リアルタイム Breakout
> での実証・言語拡張）。**M12 実装済み**（保護強化 4 層: 実行時再検証・セッション別鍵
> ローテーション・ダミー命令注入・メモリ常時暗号化）。**M13 実装済み**（言語拡張:
> `++`/`--`・`do-while`・`~`・文字リテラル・enum）。**M14 実装済み**（言語網羅:
> `for-of`・ラベル付き `break`/`continue`・空 case フォールスルー・ローカル `const`・
> 型アサーション消去・`abs`/`sign`/`clamp`）。**M15 実装済み**（言語網羅の仕上げ:
> 定数式のべき乗 `**`・`min3`/`max3`・2 進/8 進リテラル網羅）。**M16 実装済み**（意味論の
> 正当性: `&&`/`||` の本物の短絡・`?:` の遅延評価・次元ごとの配列境界チェック・
> 要素代入の評価順序）。**M17 実装済み**（差分ファジング: 独立した参照インタプリタと
> 実 VM を突き合わせ、残る評価順序バグ 1 件を発見・修正）。**M18 実装済み**（TS の
> ブロックスコープ・TDZ、switch の `continue`／case 途中の `break`／括弧つき case 本体、
> ファジングの対象拡大）。**M19 実装済み**（ファジングで見つけた既存バグ 3 件を修正:
> `tick()` 内 `return;` の trap・評価順序 2 件。`return` の形の検査、for のカンマ区切り
> 更新・括弧つき代入先・空文）。**M20 実装済み**（ファジングの深さ: 約 8 割が tick 0 で
> trap していた生成プログラムを safe / risky に分け、完走して比較される tick を約 32% →
> 約 79% に。i32 の端の値を追加。参照インタプリタに描画上限を実装し、1 tick あたりの
> 上限を文書化）。**M21 実装済み**（平坦化の実行コスト削減: 線形連鎖だったディスパッチャを
> 二分探索（O(log n)）にし、直線の文の連鎖を 1 ブロックへマージ。Breakout の 1 tick を
> 平坦化で約 625µs → 約 128µs に。難読化は維持）。**M22 実装済み**（バイトコードの
> ピープホール最適化: 脱糖が撒く冗長命令を掃除。定数畳み込み（`/0` は温存）・余分な
> `NOT;NOT` 正規化の除去・右恒等の簡約・到達不能命令の除去で毎 tick の命令数を削減。
> デコイ・ディスパッチャには触れず難読化は不変）。**M23 実装済み**（ランタイムの堅牢性・
> 観測性: `classifyTrap` で trap を recoverable/fatal に分類、`onTrap`/`onError`/`getStats`
> （ticks・traps・fps、再レンダーなし）・描画バックエンドのフォールバック通知、tick の例外を
> ループごと握りつぶさず表面化）。**M24 実装済み**（配布: VM の plain wasm を
> `@ts2vault/vite` に同梱し、既定の `wasm:"plain"` がパッケージ相対で解決。`npm i -D
> @ts2vault/vite` だけで crate ビルドなしに箱出しで動く。インストール smoke テストで検証）。
> **M25 実装済み**（公開 3 パッケージの `.d.ts` 型定義: `@ts2vault/compiler`・
> `@ts2vault/runtime`（`./react`・`./backends`・`./canvas` を含む）・`@ts2vault/vite` に
> 手書きの宣言を同梱。TypeScript 消費側で `any` ではなく本物の型・補完が効く。各パッケージの
> テストが実際に `tsc --noEmit` で宣言を検証）。**M26 実装済み**（難読化強化: 不透明述語で
> デコイ遷移を「生きた」ものに。従来デコイは「どの実遷移も decoy id を push しない」ため
> 到達可能性解析で静的に枝刈りできたが、M26 は一部の実 arm を全 i32 で恒真な不透明述語に通し、
> その常に通らない枝から decoy id を push。実行時は必ず実コード側＝挙動不変だが、decoy id が
> 静的に到達可能な分岐上に現れるため枝刈りが効かず、解析者は述語の恒真性を証明する必要が生じる。
> VM・オペコード変更なし）。**M27 実装済み**（データ難読化: プログラムの数値リテラルを
> すべて定数プールへ interning し、各定数を `layout_seed` 由来のインデックス別キーストリームで
> XOR マスクして格納。復号後のモジュールにも生の i32（マジックナンバー・しきい値・色）が
> 現れず、VM は PUSHC 実行時にのみ一時的にアンマスクする＝常駐配列に平文が載らない。
> コンパイラ↔VM のマスク関数は既知ベクタで byte 一致を担保。VERSION=5 のまま）。
> **M28 実装済み**（命令置換/MBA: 加減算の一部を seed で選び、i32 完全等価な
> `a+b == a-(-b)`（`NEG;SUB`）・`a-b == a+(-b)`（`NEG;ADD`）へ書き換え。オペコードだけでは
> 加算か減算か判別できなくなる。全 i32 で wrapping 一致・スタック中立・純粋に位置的な置換なので
> 平坦化や定数 interning と合成可能。VM 変更なし・v5 のまま）。
> **M29 実装済み**（XOR の MBA: `a^b == (a+b)-2*(a&b)` を seed で選んで書き換え。二項演算の MBA 化に
> 要るオペランド複製のため、スタックシャッフル `OVER`/`SWAP` を VM 末尾スロットに追加＝バイトコード **v6**。
> 列は `OVER OVER SWAP BAND DUP ADD SUB ADD` で一時スロット不要・全 i32 で厳密）。
> **M30 実装済み**（定数の算術分割: seed で選んだ即値 `PUSHI k` を `k1 op k2`（`k=k1^k2 / k1+k2 / k1-k2`）へ
> 展開。interning 前に行うのでプールにも `k` が現れず、現れるのは意味を持たない `k1`・`k2` だけ。結合演算は
> M28/M29 置換にも流れて層が重なる。コンパイラのみ・v6 のまま）。
> **M31 実装済み**（堅牢性・品質保証: これまで手動実行だった差分ファジング（参照解釈器 ⇄ 実 wasm VM を
> 全 tick 照合）を **CI の常設ジョブ**に（push ごと 2000 seed・seed 窓はラン番号でローテーションして
> 累積カバレッジを稼ぐ）。あわせて**ビルドの決定性**（同一 source+seed → バイト完全一致）を保証、
> **ファザーのシュリンク検知**（生成がエラー経路に到達し続けることを下限アサート）、
> **全 trap 種が実際に発火する網羅テスト**を追加。VM・コンパイラの挙動変更なし・v6 のまま）。
> **M32 実装済み**（乗算 MBA: seed で選んだ `*` を符号打ち消しの i32 完全等価な系列へ書き換え。
> `a*b == (-a)*(-b)`（`NEG SWAP NEG MUL`）または `a*b == -(a*(-b))`（`NEG MUL NEG`）。乗算は MUL なしの
> 安価な MBA が存在しない（ビット単位分解が必要）ため MUL は 1 個残し、符号で演算の形を隠す。
> コンパイラのみ・v6 のまま）。
> **M33 実装済み**（ダミー演算の織り込み: seed で選んだ命令境界に、自前の値を push→加工→DROP する
> **結果に影響しない正味ゼロ**の短い系列を挿入。スタックは一切変えず（下位の値に触れない）trap もしない
> ので、どの境界でも安全。逆アセンブルが「全命令が生きている」前提で読めなくなり、各織り込み列が死んで
> いることを解析者が証明する必要が生じる。全パスの先頭で行うのでダミーの定数は M27 でマスク・M30 で分割、
> ダミー演算は M28/M29/M32 で MBA 置換され、テンプレートとして浮かない。挿入頻度は `weaveRate` で調整可
> （既定は低め＝ホットループのステップ増を抑制）。コンパイラのみ・v6 のまま）。
> **M34 実装済み**（除算・剰余の MBA: seed で選んだ `/`・`%` を**ゼロ除算 trap を保存**しつつ形を隠す系列へ書き換え。
> `a/b == a/(-(-b))`（`NEG NEG DIV`）や剰余を介した DIV ラップ、`a%b == a%(-b)`（`NEG MOD`）、
> `a%b == a-(a/b)*b`（`OVER OVER DIV MUL SUB`＝**MOD オペコードを消す**）。いずれも全 i32（INT_MIN/-1 の wrap 含む）で
> 厳密、かつ `b==0` の DivByZero trap を同じ地点で維持。命令置換層（M28/M29/M32）を除算・剰余へ拡張。
> コンパイラのみ・v6 のまま）。
> 詳細はロードマップ参照。

## なぜ解析が難しいのか（二重の壁）

1. **Wasm の壁** — `.wasm` を逆コンパイルしても見えるのは「独自 VM の
   インタプリタ」だけ。ゲームロジックは命令として現れません。さらにディスパッチは
   **実行時に構築した関数ポインタテーブル経由の `call_indirect`**（並びは seed 依存）
   に難読化してあり、命令キーの `br_table` は現れません。加えて、インタプリタ自体の
   LLVM IR を**自前の LLVM パスプラグイン**（制御フロー平坦化・偽制御フロー・命令置換）
   で難読化し、実装の制御構造も読めなくしています（OLLVM フォーク非依存・`tools/`）。
2. **独自命令セットの壁** — ロジックは暗号化された独自バイトコードとして
   線形メモリに展開され、自作 VM が解釈します。命令エンコードは公開されず、
   解析者はまず命令セットを復元しなければなりません（Denuvo / TrustSig の
   VM 保護と同じ原理）。さらにバイトコードの**制御フローを平坦化**（CFG を
   ディスパッチャループ + 状態変数へ変換、ブロック ID/配置は seed でシャッフル）
   してあり、復元後も流れを線形に追えません。さらにモジュールには**改ざん検知
   ダイジェスト**が埋め込まれ、復号して命令を書き換える「パッチ」攻撃はロード時に
   `bad-digest` で弾かれます（攻撃者はダイジェストの再計算＋再暗号化を強いられる）。
   このダイジェストは**ロード時だけでなく実行中も定期的に（240 tick ごと）再検証**され、
   プレイ開始後に線形メモリ上のコードを書き換えてもその場で `bad-digest` になります。
   加えて、**復号済みの平文命令は線形メモリ上に常駐しません** — コードはメモリ上でも
   マスクされたまま保持され、tick ごとに専用スクラッチへ復号して実行し、直後にゼロ消去
   します。したがってティック間に線形メモリをダンプしても平文命令は現れません。
   さらに平坦化時に**偽の制御フロー（デコイアーム）**を混ぜ、どの経路が実命令か
   静的には判別できなくしてあります。

境界は意味のある関数名を持たず（`c`/`d`/`e`/`f`/`g`/`h`/`i`）、データは線形メモリの
生バイト配列だけが行き来します。復号鍵は**セッション／ビルド単位の nonce**で
ローテーションでき（`key_schedule3(seedA, seedB, nonce)`）、1 つのブロブを解析しても
他セッションの鍵には使い回せません。

> 難読化は静的解析のコストを上げるもので、不可能化ではありません（動的トレースは
> 依然可能）。読み取りを妨げる 6 層に加え、ダイジェストで書き換え（パッチ）を妨げ、
> 実行時再検証・メモリ常時暗号化・偽制御フロー・鍵ローテーションで動的解析のコストも
> 底上げします。

## 構成

```text
crates/ts2vault-vm/     Rust 製 独自命令セット VM（wasm32 ビルド対象）
packages/compiler/      TS Compiler API で TSサブセット → 独自バイトコード（+ 多態化 + 暗号化）
packages/vite-plugin/   @ts2vault/vite — .ts2 を暗号化バイトコードへ、VM wasm 配信も自動
packages/runtime/       Wasm ロード / 線形メモリ境界 / React フック
examples/demo-react/    Vite + React 動作デモ（リアルタイム Breakout。別途バトル例も同梱）
tools/                  自前 LLVM パスプラグイン + Docker（インタプリタ IR 難読化）
docs/                   architecture.md, bytecode.md
```

## クイックスタート

npm workspace（`packages/*` と `examples/*`）なので、**ルートで一度 `npm install`**
すれば全パッケージが連携し、共有依存（typescript など）もホイストされます。

```bash
# 0. 依存を一括インストール（ルートで一度だけ）
rustup target add wasm32-unknown-unknown
npm install

# 1. 全テスト（VM wasm ビルド → Rust → コンパイラ / プラグイン / 実 wasm E2E）
npm test             # = build:vm + test:vm + test:js
npm run test:e2e     # 実ブラウザ E2E（Playwright。先に npm test で wasm ビルド済みが前提）

# 個別に回す場合:
npm run build:vm       # VM を wasm32 にビルド
npm run test:vm        # Rust VM テスト
npm run test:js        # コンパイラ + プラグイン + runtime(実 wasm E2E)

# 2. デモ（リアルタイム Breakout — 物理・衝突・スコアは全て VM 内で毎フレーム計算）
npm run demo           # examples/demo-react を開発サーバで起動
                       #   ← → で移動 / Space（or canvas クリック）でサーブ

# 3.（任意）インタプリタを IR 段階で難読化した VM をビルド
#    自前 LLVM パスプラグインを Docker で適用（詳細は tools/README.md）
docker build --platform=linux/arm64 -t ts2vault-obf -f tools/docker/Dockerfile .
docker run --rm -v "$PWD":/work ts2vault-obf /work/tools/docker/build-obfuscated.sh
```

## 使い方（最小）

ゲームロジックを `.ts2`（**本物の TypeScript サブセット**）で書く。モジュール
直下の `let x: i32;` が状態スロット、`tick()` が 1 ティック:

```ts
let hp: i32;
let atk: i32;
let def: i32;

// ユーザー定義関数（M6）: 実際の VM コールフレーム（CALL/RET）にコンパイルされる。
function dmg(a: i32, d: i32): i32 {
  return max(a - d, 1);
}

export function tick(): void {
  let got: i32 = dmg(atk, def); // ローカル変数（フレームスロット）
  hp = max(hp - got, 0);
}
```

ビルド時に TypeScript Compiler API が AST を解析し、サブセット外の記述
（`any`・union・浮動小数・ビット演算・未宣言変数など）は**ビルドエラー**になります。
エラーは**行・列**と該当行の**キャレット付き抜粋**で、どこがダメかを指します:

```text
ts2vault: only integer literals are allowed (no floats) (line 4:22)

4 |   hp = max(hp - atk, 0.5);
                         ^
```

`CompileError` は `.line` / `.column` / `.reason` / `.frame` を持ちます。

**エディタ補完（M8）**: `.ts2` 用のアンビエント型（`i32`・`min`/`max`・`clear`/`rect`/
`number`）を同梱しています。プロジェクトの `tsconfig`/`jsconfig` から継承すると、
エディタが `.ts2` を TypeScript として扱い、補完・引数の数・未定義名チェックが効きます:

```jsonc
{ "extends": "@ts2vault/compiler/tsconfig.ts2.json" }
```

言語サブセットの完全な仕様・許容構文・例は **[docs/LANGUAGE.md](docs/LANGUAGE.md)**。

対応している言語機能:

- 状態: `let x: i32;`（スカラ）、`let board: i32[N];`（固定長配列・N は正の整数
  リテラル）。配列は状態ウィンドウ上の連続スロットを占め、`board[i]` は動的添字で
  読み書きできます（添字は次元ごとに境界チェック／M16。定数の範囲外はビルドエラー、
  実行時の範囲外・負は `bad-global` trap で、隣の状態スロットには届きません）
- **関数（M6）**: `function name(a: i32, ...): i32 { ... }`。i32 引数と i32 戻り値。
  **本物の VM コールフレーム（CALL/RET）** にコンパイルされ（インライン展開ではない）、
  引数・ローカルはオペランドスタック上のフレームに置かれます（`LOADL`/`STOREL`）。
  **再帰も可**（深すぎる再帰は `call-overflow` trap で安全に停止）。関数は 1 つずつ
  独立に平坦化されるので、制御フロー難読化は関数にも及びます
- **ローカル変数（M6）**: 関数・`tick()` 内で `let t: i32 = expr;`。初期化必須。
  同名のグローバル状態をシャドウします
- 式: `+ - * / %`、単項 `-` `!`、比較（`== === != !== < <= > >=`）、
  論理 `&&` `||`、`min(a,b)` `max(a,b)`、**ユーザー関数呼び出し**、整数リテラル、
  括弧、`board[i]`
- 文: 代入（複合代入 `+= -= *= /= %=` 含む／配列要素 `board[i] += e` も可）、
  ローカル `let` 宣言、`clear/rect/number` 描画、`if`/`else`、`while`、
  **`for`（`while` に脱糖）**、**`return`**、ブロック

> `&&` / `||` / `?:` について（M16）: TS と同じく短絡・遅延評価します。左辺で結果が
> 決まれば右辺は評価せず（`x != 0 && 100 / x > 2` や `i < N && board[i] == 0` は
> trap しない）、`?:` は選ばれた辺だけを評価します。評価を省く側が純粋で trap しえない
> ときは分岐のない整数演算に、そうでないときは式の内側に閉じたジャンプに落とします。
> どちらも 1 つの式が 1 つのスタック均衡値になるので、制御フロー平坦化の不変条件を
> 壊しません。無限ループ・無限再帰は VM の STEP_LIMIT / CALL_CAP で trap します。

### canvas 描画（DOM 隠蔽）

`tick()` 内で描画組み込み `clear/rect/number` を呼ぶと、VM が描画コマンドを
線形メモリに emit し、ランタイムの描画ドライバが `<canvas>` に描きます。
数字は内蔵の 3×5 ビットマップフォントで描かれるため、**HP バー・数字・状態は
DOM として一切存在しません**（要素検証タブには `<canvas>` が 1 枚あるだけ）。

描画バックエンドは差し替え可能です（`useVaultCanvas` の `backend` オプション）:

- **`"auto"`（既定）**: WebGPU が使えればそれ、無ければ WebGL2、どちらも無ければ
  Canvas 2D へ自動フォールバック（初期化は非同期。失敗時も次段へ落ちる）
- **`"webgpu"`**: WebGPU を強制（WGSL シェーダ＋GPUBuffer で全矩形を 1 ドローコール
  のインスタンシング描画。WebGL と同一の絵・同一ジオメトリ）
- **`"webgl"`**: WebGL2 を強制（全矩形を 1 ドローコールのインスタンシングで描画。
  数百〜数千要素でも高速。画面が頂点バッファ＋シェーダになるため解析もさらに困難）
- **`"2d"`**: Canvas 2D（普遍的フォールバック）

VM・バイトコード・ゲームコードは**どのバックエンドでも無変更**です（VM は draw
コマンドの意味を解釈せず、`EMIT` で値を積むだけ。規約を知るのは描画ドライバのみ）。
選択されたバックエンド名は `backendName` で取得できます。

```ts
let hp: i32;
export function tick(): void {
  clear(0x0F172AFF);            // 背景
  rect(16, 30, hp, 10, 0x60A5FAFF); // HP バー（幅が hp に追従）
  number(16, 14, hp, 0xE2E8F0FF);   // HP の数値
}
```

### Vite プラグインが配線する（`@ts2vault/vite`）

`vite.config` にプラグインを足すと、`import logic from "./game.ts2?vault"` の
**戻り 1 つ**に暗号化バイトコード・ビルド seed・スロット名マップ・そして
**VM wasm のフェッチ**まで含まれます。アプリ側で `fetch(wasmUrl)` したり seed を
手渡ししたりする配線は不要です（平文 `.ts2` はブラウザに届きません）:

```js
// vite.config.js
import ts2vault from "@ts2vault/vite";
export default {
  plugins: [
    ts2vault({
      wasm: "plain",      // または "obfuscated"（tools/ の難読化ビルド成果物を使う）
      rotateSeed: true,   // ビルドごとに全 seed を乱択＋台帳(JSON)を出力
    }),
  ],
};
```

主なオプション: `wasm`（`"plain"`/`"obfuscated"`/パス文字列）、`wasmPath`（明示パス）、
`rotateSeed`（ビルドごと seed ローテーション）、`manifest`（seed 台帳の出力先）、
`flatten`（false で直線バイトコード、デバッグ用）、`keyB`（分割鍵の秘密／M7）、
`nonce`（セッション／ビルド単位の鍵ローテーション／M12。既定 `0`＝無効。
`TS2VAULT_NONCE` env でも可。runtime へ自動伝播）。`.ts2` の保存で HMR 再コンパイル。

`.ts2` にコンパイルエラーがあると、プラグインは Vite/Rollup の構造化エラー
（`id` / `loc.{file,line,column}` / `frame`）として投げます（M35）。ブラウザの
エラーオーバーレイとターミナルに **該当ファイルの行・列とキャレット付きコード
フレーム**が出て、オーバーレイのリンクから直接ジャンプできます（素のメッセージ
文字列ではなく）。HMR 中に入れたエラーも同じオーバーレイに出ます。

> **分割鍵（M7）の運用**: 復号鍵は `K = key_schedule(seedA, seedB)` に分割され、
> `seedB` は **VM wasm に焼き込まれ**ます（JS バンドルには出ません）。ハードニング
> リリースでは、wasm ビルドとプラグインの**双方**に同一の `TS2VAULT_KEY_B`
> （10進または `0x` 16進の u32）を環境変数で渡し、per-release 鍵にできます:
>
> ```bash
> export TS2VAULT_KEY_B=0xA1B2C3D4
> ( cd crates/ts2vault-vm && cargo build --release --target wasm32-unknown-unknown )
> npm run build   # プラグインは process.env.TS2VAULT_KEY_B を自動で拾う
> ```
>
> 未設定なら両側とも共有の既定値を使います（開発・テストはそのまま動きます）。
> wasm 側と不一致の `keyB` で暗号化されたモジュールは `bad-digest` でロード失敗します。

React 側は `logic` をそのまま渡すだけ。canvas を 1 枚マウントする場合:

```jsx
import { useVaultCanvas } from "@ts2vault/runtime/react";
import logic from "./breakout.ts2?vault";

const { canvasRef, set } = useVaultCanvas(logic, {
  width: 320, height: 180, initial: { lives: 3 },
});
// <canvas ref={canvasRef} onClick={() => set("serve", 1)} />
// keydown: set("moveL", 1) / set("moveR", 1)   — VM reads the slots each tick
```

DOM に状態を表示する素朴な使い方なら `useVault`:

```jsx
import { useVault } from "@ts2vault/runtime/react";
import logic from "./game.ts2?vault";

const { state, tick, set } = useVault(logic, { initial: { hp: 50, atk: 20 } });
// state.hp を表示、tick() で 1 ティック進める
```

### trap からの回復

VM が trap（`step-limit`・`div-by-zero` など）すると、両フックは `trap` に
その名前をセットし、**それ以上ティックを進めません**（canvas 版は rAF ループを
停止）。`recover(initial?)` が同じモジュールから**新しい VM を作り直して**状態を
再シードし、trap を解除してループを再開します。本番で VM が無言で固まるのを防ぎ、
「ゲームオーバー → リスタート」を実装できます:

```jsx
const { trap, recover, canvasRef, set } = useVaultCanvas(logic, { width, height, initial });
// {trap && <Overlay onRestart={() => recover(initial)}>VM trap: {trap}</Overlay>}
```

**構造化 trap と観測性（M23）**。trap 名を `classifyTrap(name)` で
`{ name, code, kind, recoverable, message }` に分類できます。`recoverable` は
`recover()` で復帰が見込めるか（`step-limit`・`div-by-zero`・`bad-global` など
1 tick の論理 trap は `true`、`bad-magic`・`bad-version`・`bad-digest` などモジュール
破損・非互換は `false`＝作り直しても同じ失敗）を示します。両フックは観測用に
`onTrap(info)`・`onError(err)` コールバックと、再レンダーを起こさない pull 型の
`getStats()`（`{ ticks, traps, lastTrap, fps }`）を提供します。`useVaultCanvas` は
さらに `onBackendFallback({ from, to, error })` で描画バックエンドのフォールバック
（WebGPU → WebGL → 2D）を通知します。`tick()` が JS 例外を投げた場合はループを
止めて `error`／`onError` に出し、無言でフレームを叩き続けません。

```jsx
import { classifyTrap } from "@ts2vault/runtime";
const { trap, recover, getStats, canvasRef } = useVaultCanvas(logic, {
  width, height, initial,
  onTrap: (info) => metrics.count("ts2vault.trap", { name: info.name, recoverable: info.recoverable }),
  onBackendFallback: ({ from, to }) => console.info(`renderer ${from} -> ${to}`),
});
// const { fps, ticks } = getStats();   // 毎フレーム再レンダーなしで読める
```

## ロードマップ

- [x] M1: 独自 VM（スタックマシン）/ 暗号化バイトコード / 最小コンパイラ / React デモ
- [x] M2: オペコードのビルドごとランダム化（多態化）
- [x] M2: 前段を TypeScript Compiler API（本物の `.ts2` AST）に置換
- [x] M3: `<canvas>` 描画ドライバ（`EMIT` + draw バッファ + `clear/rect/number`）
- [x] M3: インタプリタのディスパッチ難読化（実行時順列の `call_indirect`）
- [x] M3: バイトコードの制御フロー平坦化（CFG → ディスパッチャ、seed シャッフル）
- [x] M3: 言語機能拡充（`&&` `||` `!`・`while`・複合代入）— VM 命令追加なし
- [x] M3: インタプリタの IR 段階難読化（**自前** LLVM パスプラグイン：制御フロー
      平坦化・偽制御フロー・命令置換）。OLLVM フォーク非依存。`tools/` 参照。
- [x] M4: DX — `@ts2vault/vite` 独立パッケージ化（wasm 自動配信・難読化 wasm 差し替え・
      `rotateSeed` 運用・HMR）、`useVault(logic)` へ API 簡素化
- [x] M4: 信頼性 — trap のアプリ回復（`trap` / `recover()`）+ 行・列・キャレットつき
      コンパイルエラー診断（`CompileError.line/column/reason/frame`）
- [x] M4: 固定長配列 `let board: i32[N];`（動的添字 LOADI/STOREI・範囲チェック付き）
- [x] M4: 改ざん検知 — バイトコードに自己検証ダイジェストを埋め込み、ロード時に照合
      （パッチ＝復号して命令を書き換える攻撃を `bad-digest` trap で阻止。v3 header）
- [x] M4: CI — 難読化ビルドの週次＋手動検証（arm64・プラグイン→難読化 wasm→E2E）
- [x] M4: 実ブラウザ E2E（Playwright/headless Chromium）— canvas 描画・wasm
      ロード・入力駆動を本番バンドルで検証、通常 CI に組込み
- [x] M4: WebGL 描画バックエンド — GPU インスタンシングで全矩形を 1 ドローコール。
      `backend: "auto"`（WebGL2→2D フォールバック）。VM/バイトコード無変更
- [x] M5: WebGPU 描画バックエンド — WebGL と同型のインスタンシングを WGSL で。
      `backend: "auto"` は WebGPU→WebGL2→2D の 3 段フォールバック。VM/バイトコード無変更
- [x] M6: ユーザー定義関数（**本物の CALL/RET コールフレーム**）・ローカル変数
      （フレームスロット `LOADL`/`STOREL`）・`for`・`return`・再帰。VM にコール
      スタックと 4 命令を追加（v4 header）。関数は 1 つずつ独立に平坦化され難読化対象。
      深すぎる再帰は `call-overflow` で安全停止。平坦/直線・実ブラウザで挙動一致を検証
- [x] M7: 分割鍵復号（動的解析耐性）— 実効復号鍵を `K = key_schedule(seedA, seedB)`
      に分割。`seedA` は JS がバンドルで渡す値、`seedB` は **wasm に焼き込む秘密**
      （`build.rs`・OLLVM 難読化対象・JS には存在しない）。「バンドルの seed を読めば
      オフライン復号」のショートカットを封じる。seedB 不一致は `bad-digest` で安全失敗。
      リリースは `TS2VAULT_KEY_B` で per-release 鍵を注入可能。実ブラウザで検証
- [x] M8: DX・型・パッケージング — npm workspace 化（ルートで一度 `npm install`）、
      `.ts2` のエディタ型定義（`@ts2vault/compiler/ts2` の ambient `.d.ts` +
      `tsconfig.ts2.json`、[docs/LANGUAGE.md](docs/LANGUAGE.md) に言語仕様）、
      3 パッケージの公開メタデータ整備（`publishConfig`・`files`・`repository`。
      事故公開を防ぐため `private: true` は維持）
- [x] M9: 実ゲームで実証 — **リアルタイム Breakout**。tick() が毎フレーム（~60fps）
      ボールの速度積分・壁/パドル反射・40 レンガの AABB 衝突・スコア/残機を計算し、
      盤面を描画。物理は 1/256px の固定小数点、入力（←→・サーブ）は host→スロット。
      ゲーム盤面の初期化すら VM 内で行い、ブラウザには `<canvas>` と入力スロットしか
      現れない。実ブラウザ E2E で「入力なしでもボールが動き続ける（連続物理）」を検証
- [x] M10: 言語拡張 — **`void` 関数 + 文呼び出し**（副作用関数を `f();` で呼べる。
      CALL の戻り値は `DROP`）、**ビット演算 `& | ^ << >> >>>`**（VM に 6 命令追加、
      `>>`=算術 / `>>>`=論理、シフト量は `& 31`。色パック・フラグ・固定小数に）、
      **`else if` 多段分岐**、**トップレベル `const`**（定数式をコンパイル時に畳み込み、
      実行時スロット消費ゼロ）。v5 header。Breakout デモを新機能で書き直し、平坦/直線・
      実ブラウザ・Rust 単体で JS と完全一致する挙動を検証
- [x] M11: さらなる言語拡張（**VM 命令追加なし**）— **三項 `?:`**（分岐フリー脱糖
      `b + bool(c)*(a-b)`、両辺純粋に限る）、**`switch`/`case`**（定数ラベル・`break`
      必須・フォールスルー非対応、if/else へ脱糖）、**`break`/`continue`**（最内ループ
      対象。`for` の `continue` は更新式を実行してから条件へ）、**多次元配列 `i32[R][C]`**
      （row-major の平坦オフセット `base+r*C+c`、次元数一致チェック）。Breakout のレンガ
      盤面を 2 次元配列＋`break`/`continue`＋入れ子ループで書き直し、両コード生成器で検証
- [x] M12: 保護の強化（4 層）— **(1) 実行時再検証**（ロード時だけでなく 240 tick ごとに
      改ざんダイジェストを再計算。メモリ上のコードへのパッチをプレイ中に `bad-digest`
      で検出）、**(2) セッション別鍵ローテーション**（`key_schedule3(seedA, seedB, nonce)`。
      `nonce=0` は恒等＝後方互換。ビルド／リリース単位の nonce を plugin→runtime→VM
      ローダへ自動伝播）、**(3) ダミー命令・偽制御フロー注入**（平坦化時にスタック均衡な
      デコイアームを 2〜5 個、実アーム ID より大きい偽 ID で混ぜてシャッフル）、
      **(4) メモリ常時暗号化**（コードは線形メモリ上でもマスク保持。tick ごとに専用
      スクラッチへ復号して実行し、直後にゼロ消去。ティック間のメモリダンプに平文命令が
      現れない）。v5 header 互換、全テスト（Rust 27・compiler 57・plugin 6・e2e 33）緑、
      デモの出荷 JS/wasm に漏れるのは公開ステートスロット名のみ
- [x] M13: さらなる言語拡張（**VM 命令追加なし**）— **インクリメント/デクリメント
      `++`/`--`**（文としてのみ。`i = i ± 1` に脱糖）、**`do`/`while`**（本体を必ず 1 回
      実行。break/continue のターゲットを正しくする専用 IR）、**ビット否定 `~x`**
      （`SUB(NEG(x), 1)` に脱糖）、**文字リテラル `'A'`**（→コードポイント 65）、
      **enum 風 const グループ**（`enum E { A, B = 5, C }`。メンバは実行時スロット消費
      ゼロの i32 定数、`E.M` で参照）。複合代入 `+= -= *= /= %= & | ^ << >> >>>=` も既存。
      Breakout を `Over` enum・`++`/`--`・`+=` で書き直し、両コード生成器＋実ブラウザで検証
- [x] M14: 言語網羅（**VM 命令追加なし**。核心＝全て i32・独自 VM・難読化耐性を保ったまま
      サポート構文を最大化）— **`for-of`**（`for (const x of board)`。配列要素を平坦順に
      走査するインデックスループへ脱糖、`x` は値コピー）、**ラベル付き `break L`/`continue L`**
      （ネストループを一気に脱出/継続。codegen のループスタックでラベル解決）、
      **空 case のフォールスルー**（`case 0: case 1: ...` を `disc==0 || disc==1` で合流）、
      **ローカル `const`**（実行時スロットは使うが再代入不可）、**型アサーション消去**
      （`as i32`・`satisfies`・`<i32>e`・`e!` を受理して無視）、**組込み純関数**
      `abs`/`sign`/`clamp`（`max(x,-x)` 等へ脱糖、定数畳み込み可、再定義不可）。
      全テスト（Rust 27・compiler 85・plugin 6・runtime e2e 47・browser e2e 6）緑、
      出荷バイナリにローカル const 名・ラベル名・for-of 要素名は一切漏れない
- [x] M15: 言語網羅の仕上げ（**VM 命令追加なし**）— **べき乗 `**`**（**定数式のみ**。
      両辺が定数のとき 32bit ラップ整数べき乗へコンパイル時畳み込み。実行時 `**` は
      明確なヒント付きでエラー。負の指数は不可）、**3 引数 `min3`/`max3`**（`min(min(a,b),c)`
      へ脱糖、各引数ちょうど 1 回評価なので関数呼び出し引数も可、定数畳み込み可、再定義不可）、
      **2 進 `0b` / 8 進 `0o` リテラル**とセパレータ `_` の網羅確認・回帰テスト追加。
      全テスト（Rust 27・compiler 92・plugin 6・runtime e2e 50・browser e2e 6）緑
- [x] M16: 意味論の正当性（**VM 命令追加なし**・v5 互換）— 実 VM で見つけた「TS と
      挙動が食い違う」箇所を修正。**(1) `&&`/`||` の本物の短絡**（右辺が trap しうる／
      副作用を持つときは式内ジャンプで短絡。`x != 0 && 100 / x > 2` が div-by-zero
      trap し、`ok && f()` が `f()` を実行していた）、**(2) `?:` の遅延評価**（選ばれた辺
      だけを評価。辺の関数呼び出しも解禁）、**(3) 次元ごとの配列境界チェック**（従来は
      状態ウィンドウ全体しか見ておらず、`board[N]` が直後の状態を、`grid[0][C]` が次の行を
      黙って読み書きしていた。実行時は `bad-global` trap、定数添字はビルドエラー）、
      **(4) 要素代入の評価順序**（`a[f()] = g()` は f→g、`a[f()] += 1`/`a[f()]++` は
      f を 1 回だけ評価）、**(5)** ローカルが同名 const をシャドウするとき定数畳み込みが
      const を誤用していた件。評価を省く側が純粋な `&&`/`||`/`?:` は従来どおり分岐なし。
      全テスト（Rust 27・compiler 98・plugin 6・runtime e2e 56・browser e2e 6）緑
- [x] M17: 差分ファジング（**VM 命令追加なし**・v5 互換）— コンパイラと一切コードを
      共有しない**参照インタプリタ**（TS AST をそのまま TS の評価規則で実行）を書き、
      ランダムな部分集合内プログラムを生成して、参照と実 wasm VM を tick 単位で
      状態・trap・描画コマンドまで突き合わせる（両コード生成）。M16 の修正を裏取り
      しつつ、**M16 が取りこぼした 1 件**を発見・修正: 要素代入 `a[動的添字] = 値` で
      **値が trap しうる**とき（関数呼び出しが無くても。例 `g[1][e] = 50 / c`）、
      添字の境界チェックより先に値の trap が出ていた（TS は左辺の添字が先）。添字を
      先に temp へ計算するよう修正。`node packages/compiler/fuzz/run.mjs [件数] [開始seed]`
      で数千 seed を一括実行でき、CI には固定 seed の縮小版を runtime e2e に常駐。
      全テスト（Rust 27・compiler 99・plugin 6・runtime e2e 58・browser e2e 6）緑。
      数千 seed の手動スイープも ref==VM で一致
- [x] M18: TS のブロックスコープと switch の使い勝手（**VM 命令追加なし**・v5 互換）—
      従来はローカルが関数全体で 1 つの名前表だったため、**(1) 黙って誤コンパイル**:
      `{ let x = 5; } x = x + 1;` の後半の `x` が状態ではなくブロック内ローカルを指した、
      ブロック外からのローカル参照や TDZ 違反（`{ b = a; let a = 1; }`）が TS では
      エラーなのに通った。**(2) 正しい TS を拒否**: 兄弟ループ・兄弟ブロックでの同名
      再宣言（`for (let i…)` を 2 回）や内側ブロックでのシャドーイングが「duplicate local」、
      case 途中・`if` 内の `break`、case を終える `continue`、括弧つき case 本体も拒否。
      M18 で**レキシカルスコープ**（宣言ごとに専用スロット・シャドーイング・TDZ 検出・
      本体直下の裸の宣言を拒否・`for (const …)`）を実装。switch は **case 途中・`if` 内の
      `break` が switch を抜ける**（ループ内の switch でもループは抜けない）、**case を
      `continue;` で終える**、**`case 0: { let t…; break; }` の括弧つき本体**に対応し、
      別の case で宣言した名前の参照はビルドエラー。ループ外の `break`/`continue`・
      未知ラベルも位置情報つきのビルドエラーに（従来は位置なしの内部エラー）。
      差分ファジングも、スコープ（同名の再宣言・状態/定数/引数のシャドーイング）、引数・ローカル・早期 `return` を持つ
      ランダム関数（DAG 呼び出し＋有界再帰）、上記 switch 形、3 次元配列、`abs`/`sign`/
      `clamp`・`as`/`!`・文字/16 進リテラル・定数 `**`・`/=` `%=` `>>>=` まで生成対象を拡大し、
      trap 後もホストと同様に VM を作り直して tick を比較し続けるようにした
      （数千 seed で ref==VM）。
      全テスト（Rust 27・compiler 113・plugin 6・runtime e2e 62・browser e2e 6）緑
- [x] M19: ファジングの死角つぶしと TS 準拠の仕上げ（**VM 命令追加なし**・v5 互換）—
      生成対象に、関数呼び出し・除算・配列読み出しを含む添字（`arr[f(x) & 3] += g()`）、
      描画呼び出しの式引数、switch の case からのラベル付き `break`/`continue`、`tick()` の
      早期 `return;`、分岐なしに下ろされる純粋な `?:` の腕・`&&`/`||` の右辺を追加した
      ところ、**既存バグ 3 件**を発見・修正: **(1) `tick()` 内の `return;` が必ず
      `bad-frame` で trap**していた（tick はエントリでコールフレームを持たないのに `RET`
      を出していた。両コード生成で `HALT` に下ろし、tick を正常終了）。**(2) 要素代入の
      添字の関数呼び出しが値より後に走る**ことがあった（`arr[bump() & 3] = e` で、値が
      trap しえないと添字を先に計算せず、`bump()` が書き換える前の `e` を読んでいた。
      M17 の修正の取りこぼし）。**(3) 分岐なしの `?:` が条件より先に腕を読んでいた**
      （`bump() > 0 ? 7 : e` で `e` を条件の呼び出し前後で 2 回読み、古い値が混ざった。
      条件を先に評価する順序に変更）。いずれも「呼び出しが状態を書き換え、純粋な部分が
      それを読む」形で、TS の左から右の評価順と食い違っていた。
      あわせて `return` の形を宣言と照合（`void` 関数の `return 値;`・`i32` 関数の値なし
      `return;`・`return` の無い `i32` 関数はビルドエラー。TS と同様）。正しい TS なのに
      拒否していた **for の初期化・更新のカンマ区切り**（`i++, j--`）、**括弧つき代入先**
      （`(a) = 1`・`(arr[i])++`）、**空文 `;`** に対応。参照インタプリタ・ジェネレータも
      追従し、数千 seed で ref==VM。
      全テスト（Rust 27・compiler 119・plugin 6・runtime e2e 65・browser e2e 6）緑
- [x] M20: ファジングの深さ（**VM・コンパイラ変更なし**・v5 互換）— trap の内訳を測ると、
      生成プログラムの約 8 割が tick 0 で 0 除算か範囲外添字により trap し（状態の nudge
      なし）、nudge で復帰させる実際の差分テストでも完走して比較される tick は約 32% だった。
      残りは「両方が同じように trap した」ことしか確かめておらず、状態の推移と描画は比較
      されていなかった。プログラムごとに **safe / risky** を分け（約 3 割が risky）、safe は
      除数を必ず奇数（`| 1`）・添字を必ず範囲内にして全 tick を完走させる。`(x | 1)` の
      除数やマスク付き添字は trap しうる式として扱われたままなので、遅延 `?:`・本物の
      短絡の下ろし方は毎 tick 実行される。risky は従来どおり trap と復帰を担う。整数
      リテラルと状態の nudge に **i32 の端**（INT_MIN/INT_MAX・`0xFFFFFFFF`・シフト量
      31〜33）も追加。完走 tick は約 32% → **約 79%**、8000 seed・約 238 万 tick で
      ref==VM（両コード生成）。CI の縮小版は「比較 tick の過半が完走」を検査する（旧
      ジェネレータは 28.9% で落ちる）。深く走るようになって、VM の **1 tick あたり描画
      上限**（`DRAW_CAP` = 65,536 語）に届くプログラムが現れ、参照インタプリタがそれを
      持たないことが判明。描画語数はソースから正確に数えられるので参照側に同じ上限を
      実装し、VM が同じ描画呼び出しで `draw-overflow` を出すことまで突き合わせる（境界
      ちょうど／1 語超過の回帰テスト付き）。これまで文書に無かった 1 tick あたりの上限
      （命令数・描画バッファ・呼び出しの深さ・スタック）を LANGUAGE.md に記載。
      全テスト（Rust 27・compiler 119・plugin 6・runtime e2e 66・browser e2e 6）緑
- [x] M21: 平坦化の実行コスト削減（**VM 命令追加なし**・v5 互換）— 初期のディスパッチャは
      `state == id` を先頭から試す線形連鎖で、かつ 1 文 = 1 ブロックだったため、1 遷移が
      O(ブロック数)・直線 N 文が O(N²) になり、平坦化版は直線コードの 5〜9 倍の命令を使い、
      大きな tick は `STEP_LIMIT` に迫っていた（M20 で発見）。**(1) ディスパッチャを二分探索に**
      （アームの ID を並べ、内部ノードで `state < pivot` を振り分け。1 遷移 O(log n)。pivot 位置と
      左右どちらを先に並べるかは seed でランダムなので、レイアウトは依然 seed ごとに変わる。
      葉は `state == id` を厳密に確認するので未一致の状態はこれまで通りの経路に落ちる）。
      **(2) 直線の連鎖をマージ**（前任者がただ 1 つで末尾が素の `goto` のブロックを取り込み、
      1 ブロックを最大 `flattenChunk` 文＝既定 3 まで伸ばす。断片は短いまま。ループヘッダや
      複数から到達される分岐先は合流点なのでマージしない。`flattenChunk: 1` で従来形に戻せる）。
      Breakout デモの 1 tick 実時間は平坦化で約 625µs → 約 128µs（直線は約 34µs）。難読化は
      維持（どの `flattenChunk` でも直線コードより大きく、seed ごとに別バイト列。デコイも探索木に
      並ぶ）。差分ファジングは `flattenChunk` を seed ごとに 1〜6 で変え、8000 seed で ref==VM。
      全テスト（Rust 27・compiler 122・plugin 6・runtime e2e 68・browser e2e 6）緑
- [x] M22: バイトコードのピープホール最適化（**VM 命令追加なし**・v5 互換）— 脱糖が
      「簡単のため」に撒く冗長命令を掃除し、毎 tick の実行命令数（M20/M21 で何度もぶつかった
      `STEP_LIMIT` 余裕）を削る。`emitBool` は比較のように既に 0/1 の値にも `NOT;NOT`（正規化）を
      必ず付け、`~x` は `NEG` + `SUB 1`、`abs`・分岐フリー `?:`・境界チェックは定数列を生む。
      **(1) 定数畳み込み**（`PUSHI a; PUSHI b; OP → PUSHI fold`。VM の i32 意味論に厳密一致＝
      wrapping・`MUL` は 32bit・シフトは `& 31`。**`/0`・`%0` は畳まず温存**するので定数の 0 除算は
      実行時に従来どおり trap）。**(2) 冗長な正規化の除去**（比較/`NOT` の後ろの `NOT;NOT` を落とす。
      素のロードの後の `NOT;NOT` は本物の正規化なので残す）。**(3) 右恒等の簡約**（`x+0`・`x*1`・
      `x|0`・`x&-1`・`x<<0` → `x`）。**(4) 到達不能命令の除去**（無条件分岐/`RET`/`HALT` の後ろから
      次のラベルまで）。すべて**値保存・スタック中立・ラベル越え禁止**。最適化は**意味のあるコード**
      （直線コードと実ブロックの本体）だけに適用し、フラッテナのデコイ・二分探索ディスパッチャには
      一切触れないので難読化は不変。Breakout デモの静的命令数は直線 649→581・平坦化(chunk3)
      1834→1768、`&&`/`?:` の密なループでは毎反復の実行ステップが約 212→182（**約 14% 減**、同じ
      tick 予算で 4716→5494 反復）。差分ファジングは `flattenChunk` を seed ごとに 1〜6 で変え、
      ref==VM を再確認。全テスト（Rust 27・compiler 124・plugin 6・runtime e2e 70・browser e2e 6）緑
- [x] M23: ランタイムの堅牢性・観測性（**VM・コンパイラ変更なし**・v5 互換・ランタイムのみ）—
      本番投入に向けて「trap したあと何が起きるか」を型で扱えるようにした。**(1) 構造化 trap**
      （`classifyTrap(name)` / `TRAP_INFO`）で各 trap を `{ kind, recoverable, message }` に分類。
      `recoverable` は `recover()` で復帰が見込めるか＝1 tick の論理 trap（`step-limit`・
      `div-by-zero`・`bad-global`・`draw-overflow`・`call-overflow`・`stack-*`）は `true`、
      モジュール破損・非互換（`bad-magic`・`bad-version`・`bad-digest`・`bad-jump`・
      `unknown-opcode`・`bad-frame`）は `false`。未知名も安全に既定値を返す。**(2) 観測性**:
      両フックに `onTrap(info)`・`onError(err)` コールバックと、再レンダーを起こさない pull 型
      `getStats()`（`{ ticks, traps, lastTrap, fps }`）。canvas フックは fps を rAF 間隔の EMA で
      ref に保持するので毎フレーム再レンダーしない（canvas 版の肝を維持）。`VaultModule` にも
      `ticks`/`trapCount`/`lastTrap` カウンタを追加（非 React 利用向け）。**(3) 堅牢化**: rAF
      ループと `useVault.tick` の `tick()` を try/catch で包み、VM trap でない JS 例外はループを
      止めて `error`/`onError` に出す（無言でフレームを叩き続けない）。**(4) 描画フォールバックの
      通知**: `createBackend` が WebGPU→WebGL→2D のフォールバックを `onBackendFallback({from,to,
      error})` で通知。ヘッドレス Chromium は WebGPU 非対応なので、実ブラウザ E2E が
      WebGPU→WebGL のフォールバック通知・`getStats()` の ticks/fps・`recover()` 後のループ再開を
      実際に検証。全テスト（Rust 27・compiler 124・plugin 6・runtime e2e 74・browser e2e 9）緑
- [x] M24: 配布 — 箱出しで動く（**VM・コンパイラ変更なし**・プラグインのパッケージングのみ）—
      本格運用の最大のブロッカー「`npm install @ts2vault/vite` しても VM wasm が見つからない」を
      解消。これまで wasm は**アプリのプロジェクトルート基準**（`crates/.../target/...`）で解決して
      いたため、他プロジェクトでは crate を自前ビルドして `wasmPath` を指定しないと動かなかった。
      M24 で **plain VM wasm を `@ts2vault/vite` に同梱**（`scripts/copy-wasm.mjs` が crate ビルドから
      `wasm/` へコピー、`files` に追加、`prepack`/`pretest` で実行。コピー自体は gitignore＝ビルド
      成果物）。既定の `wasm:"plain"` は**パッケージ相対**（`import.meta.url` 基準）で同梱 wasm を
      解決するので、アプリの cwd に依存せず crate チェックアウト不要で動く。モノレポ内で同梱コピーが
      まだ無いときだけ crate パスにフォールバック（デモは従来どおり明示 `wasmPath`）。`obfuscated`
      は従来どおり crate/Docker 成果物。buildStart のエラーメッセージも更新。検証: プラグイン単体
      テストで「cwd 非依存で同梱 wasm を解決」「`npm pack` のファイル一覧に wasm が含まれる」を確認
      （plugin 6→8）。加えて**実インストール smoke テスト**（3 パッケージを `npm pack` → 隔離した
      node_modules に展開 → 既定 `wasm:"plain"`・`wasmPath` なしで実 `vite build`）で、同梱 wasm が
      アセットとして出力され暗号化モジュールが JS に載ることを確認。全テスト（Rust 27・compiler 124・
      plugin 8・runtime e2e 74・browser e2e 9）緑
- [x] M25: 公開 3 パッケージの `.d.ts` 型定義（**VM・コンパイラ変更なし**・パッケージングのみ）—
      本格運用の最後の穴「TypeScript 消費側で全 API が `any`」を解消。これまで JSDoc はあったが
      `types` フィールドも宣言ファイルも無く、`@ts2vault/*` を import すると型が付かなかった。M25 で
      **各公開エントリに手書きの `.d.ts` を同梱**し、`package.json` の `exports` を `{ types, import }`
      条件付きに変更:
      `@ts2vault/compiler`（`compile()` / `CompileOptions` / `CompileResult` / `CompileError`）、
      `@ts2vault/runtime` の `.`（`loadVm`・`VaultModule`・`classifyTrap`・`TRAP`/`TRAP_INFO` と
      trap 分類型）・`./react`（`useVault`/`useVaultCanvas` とフックの戻り型・`VaultLogic`・
      `VaultStats`）・`./backends`（`createBackend`・`Backend`・`DRAW` ほか）・`./canvas`、
      `@ts2vault/vite`（既定エクスポート `ts2vault(opts)` が Vite の `Plugin` を返す・`Ts2VaultOptions`）。
      宣言は生成物ではなく手書き（src と 1:1 で保守）。**検証**: 各パッケージのテストが一時ディレクトリに
      現実的な consumer（React フック・`vite.config` 相当）と `tsconfig` を書き出し、パッケージ同梱の
      `tsc --noEmit` で型検査。わざと誤った呼び出しを `@ts-expect-error` で並べ、良い使い方が通ること
      **かつ** 悪い使い方が弾かれること（＝型が `any` に潰れていないこと）を同一ランで保証。`react` は
      `@types/react`・`vite` は `vite` の実型に解決して検査するので、フック/プラグインの署名も本物。
      `npm pack` のファイル一覧に全 `.d.ts` が含まれることも確認。全テスト（Rust 27・compiler 125・
      plugin 9・runtime e2e 75・browser e2e 9）緑
- [x] M26: 難読化強化 — 不透明述語による「生きた」デコイ遷移（**VM・オペコード・バージョン変更なし**・
      コンパイラ（平坦化）のみ・v5 互換）— 制御フロー平坦化のデコイ arm は従来、静的に「到達不能」と
      証明できた（どの実ブロックの終端も decoy id を push しないため、ディスパッチャの到達可能状態を
      伝播する解析器が一掃できる）。M26 はこれを無効化: 二分探索中つねにスタック先頭にある **現在の
      state id `s`**（実行時に毎反復変わる値）を、seed で選んだ**実 arm の一部**で**不透明述語**に通す。
      述語は全 i32 で恒真かつ i32 ラップ安全な恒等式（`(s|1)≠0` / `(s^s)==0` / `(s - s*s) & 1 == 0`
      ＝`s(s-1)` が常に偶数）で、常に通る枝を実コードへ、**常に通らない枝から decoy id を push** して
      ディスパッチャへ戻す。実行時は必ず実コード側なので**挙動不変**だが、decoy id が静的に到達可能な
      分岐上の `PUSHI` として現れるため、到達可能性による枝刈りが効かなくなる——解析者は各述語が定数
      （常に実ターゲット）であることを値域・代数で証明しないとデコイを排除できない。各述語は唯一の `s` を
      消費してスタックを fp 上クリーンに保つので、従来の単一 `DROP` の差し替えになる（スタック規律・
      フレーム局所は不変）。**実 arm のみ**に適用し、デコイ arm・ディスパッチャ・直線コード生成には
      触れない。**検証**: 差分ファジング（reference.js オラクル == 実 VM）を `flattenChunk` を seed ごと
      1〜6 で変えて再確認（挙動不変）。コンパイラ側テストで「ガードが出る」かつ「ガードが push する id が
      別の場所で実際にマッチされる arm id でもある（＝静的に到達可能で枝刈り不能）」ことをアセンブリ列で
      確認。ランタイム e2e で多 seed × 全 chunk × 複数入力の平坦化結果が直線コードと一致することを実 VM で
      確認。全テスト（Rust 27・compiler 126・plugin 9・runtime e2e 76・browser e2e 9）緑
- [x] M27: データ難読化 — 定数プールの obfuscation（**コンパイラ + VM のミラー**・v5 互換・ヘッダ/
      オペコード変更なし）— これまでプログラムの数値リテラル（マジックナンバー・しきい値・色・
      オフセット）は `PUSHI` の即値として**コード領域に平文の i32 で**載っていたため、at-rest 層を
      剥がした復号モジュールからそのまま読めた。M27 で (1) アセンブル時（ピープホール/平坦化の**後**
      なので M22 の畳み込みに影響なし）に全 `PUSHI` 即値を**定数プールへ interning** して `PUSHC` に
      書き換え、(2) 各定数を `layout_seed` 由来の**インデックス別キーストリーム**で XOR マスクして
      格納、(3) VM は `PUSHC` 実行時にのみ `const_word(seed, idx)` で**一時的にアンマスク**（平文は
      常駐の `consts` 配列に載らず、スタック上に一瞬だけ現れる）。マスク済みバイトはこれまでの平文
      バイトと同様に digest 対象なので改ざん検知は不変。キーは `layout_seed`（既にヘッダにあり digest
      対象）由来なので**新ヘッダフィールド不要・オンワイヤのレイアウトも VERSION も不変**。コンパイラ側
      `maskConst`/`constWord`/`constMaskSeedFrom` と VM 側 `const_word`/`const_mask_seed_from` は
      **既知ベクタ**（`constMaskSeedFrom(0x12345678)=0x3EDF30DD` ほか）で両側 byte 一致を担保（分割鍵・
      nonce の mix と同じ方式）。**検証**: 既知ベクタ一致 + ラウンドトリップ（両言語）。復号モジュールに
      マジックナンバー `0x0BADF00D` が平文で現れないことを確認。差分ファジング（ref==VM）を両コード生成・
      `flattenChunk` 1〜6 で再確認（PUSHC 経路を全面的に通る）。ブラウザ E2E で実ゲームが正しく動作。
      全テスト（Rust 29・compiler 128・plugin 9・runtime e2e 76・browser e2e 9）緑
- [x] M28: 命令置換 / MBA（**コンパイラのみ**・VM/オペコード/VERSION 変更なし・v5 互換）—
      制御フロー（構造）とデータ（定数）を守ってきたので、次は**演算そのもの**を隠す。オペコードを
      復元できても「この命令が加算か減算か」が自明だと意味が漏れる。アセンブル段（ピープホール/平坦化・
      M27 interning の**前**）で、seed で選んだ `ADD`/`SUB` の一部を i32 完全等価な系列へ書き換える:
      `a + b == a - (-b)` → `NEG; SUB`、`a - b == a + (-b)` → `NEG; ADD`。VM は `wrapping_neg`/
      `wrapping_add`/`wrapping_sub` なので**全 i32 で厳密一致**（`NEG(INT_MIN)=INT_MIN` を含む）、
      スタック中立（`NEG` はスタック先頭の第 2 オペランド `b` をその場で反転）、**純粋に位置的**な置換
      （オペランドは既にスタック上）なので、平坦化・デコイ・定数 interning と素直に合成できる。`layout_seed`
      由来の専用 PRNG で選ぶのでビルドごとに変わり再現可能（`noSubst` マーカーで個別除外も可能）。結果、
      同じソースでもビルドで加減算の見え方が変わり、オペコード列だけでは演算を読めない。**検証**: ランタイム
      e2e で多 layout_seed × INT_MIN/オーバーフロー境界を含む入力群の結果が素の i32 演算と一致することを実 VM で
      確認。差分ファジング（ref==VM・両コード生成・`flattenChunk` 1〜6）を 2000 seed で再確認。ブラウザ E2E で
      実ゲームが正しく動作。全テスト（Rust 29・compiler 128・plugin 9・runtime e2e 77・browser e2e 9）緑
- [x] M29: XOR の MBA とスタックシャッフル（**コンパイラ + VM**・オペコード 2 個追加・バイトコード **v6**）—
      M28 の命令置換を XOR へ拡張する。二項演算を MBA 化するには消費前にオペランドを複製する必要があるが、
      既存のスタック操作は `DUP`/`DROP` だけで「top の 1 つ下に埋もれたオペランド」に届かない。そこで
      スタックシャッフル 2 命令を VM の**末尾スロット**に追加した（既存スロットは不変、`NUM_OPS` 38→40、
      header v6）: `OVER`（slot 38, `a b → a b a` 2 番目を top へ複製）・`SWAP`（slot 39, `a b → b a`
      top 2 入替）。アセンブラ Pass -1 が seed で選んだ `BXOR` を `a ^ b == (a + b) - 2*(a & b)` へ、
      スタックのみ・一時スロットなしで書き換える: `OVER OVER SWAP BAND DUP ADD SUB ADD`。`BAND` はビット
      演算・加減算は VM の wrapping に一致するので**全 i32 で厳密**。M28 と同じ位置的・スタック中立な置換で
      平坦化・デコイ・定数 interning と合成でき、`noSubst` で個別除外も可能。コンパイラと VM は同梱・バージョン
      同期なので旧 v5 モジュールは VERSION チェックで弾かれる。**検証**: Rust 単体で `OVER`/`SWAP` の
      セマンティクス・underflow・XOR 系列の境界 i32 一致。コンパイラテストで、BXOR を含むストリームを
      アセンブルして物理バイトを各 seed のレイアウトで論理オペコードへ逆引きし、置換が起きた seed では厳密に
      上記 8 命令列へ・起きない seed では `BXOR` のままになることを確認。ランタイム e2e で多 layout_seed ×
      境界入力の XOR 結果が素の i32 演算と一致。差分ファジング（`^`/`^=` を生成・ref==VM・両コード生成）と
      ブラウザ E2E も緑。全テスト（Rust 34・compiler 129・plugin 9・runtime e2e 78・browser e2e 9）緑
- [x] M30: 定数の算術分割（**コンパイラのみ**・VM/オペコード/VERSION 変更なし・v6 互換）— M27 で定数プールを
      マスク保存しても、プールへ届いた値は at-rest とプールのマスクを剥がせば 1 個の i32 として復元できる。M30 は
      seed で選んだ即値を「保存」ではなく「実行時に算術で生成」へ変える。アセンブル段の最初（`PUSHI→PUSHC`
      interning の**前**・M28/M29 置換の**前**）で `PUSHI k` を 2 加数＋結合演算へ展開: `k==k1^k2`→
      `PUSHI k1; PUSHI k2; BXOR`、`k==k1+k2`→`…; ADD`、`k==k1-k2`→`…; SUB`（加減算は wrapping）。いずれも
      i32 完全等価・スタック中立。展開後の `PUSHI k1`/`PUSHI k2` は interning されてプールに `k1`・`k2` が入り
      `k` は現れず、結合演算は M28/M29 の演算置換にも流れる（分割した `ADD` がさらに `NEG;SUB` 化する等、層が
      重なる）。`k1` は `layout_seed` 由来の専用 PRNG（`splitRng`）から引き、`k` がそのまま露出する退化ケース
      （`k2==k`／加数の一方 `==k`）は数回リトライで回避。`noSplit` で個別除外も可能。**トレードオフ**: 即値 1 個が
      3 命令へ増えるのでホットループ中の定数（ループ境界・`i++` の `1`）は実行コストが増える（M21 のベンチが
      STEP_LIMIT に当たったため、そのベンチのループ幅 64→44 に縮めて余裕を回復。M30 と直交）。**検証**: コンパイラ
      テストで定数 1 個のストリームを多 layout_seed でアセンブルし、プールをアンマスクして、分割が起きた seed では
      `k` がどのプール要素にも現れず・デコードしたストリームを評価すると `k` に戻ること、起きない seed ではプールが
      `[k]` だけであることを確認。ランタイム e2e で `0x0BADF00D`・INT_MIN/MAX・-1・0 等が多 layout_seed で正しく
      読み戻せることを実 VM で確認。差分ファジング（全即値が分割対象・ref==VM・両コード生成）2000 seed とブラウザ
      E2E も緑。全テスト（Rust 34・compiler 130・plugin 9・runtime e2e 79・browser e2e 9）緑
- [x] M31: 堅牢性・品質保証（**VM・コンパイラの挙動変更なし**・v6 互換。テスト基盤と CI の強化のみ）— これまで
      最強の検査だった差分ファジング（参照解釈器 ⇄ 実 wasm VM を tick ごとに state/trap/draw 照合・両コード生成・
      全 `flattenChunk`）が**手動実行だけ**で、CI に乗っていなかった。push ごとに回らなければリグレッションは
      私が手で回した時しか捕まらない。M31 で (1) **CI 常設ファジングジョブ**を追加（`test`/`browser` と並列・
      1 push 2000 seed ≈ 7–8 分。`FUZZ_START` をラン番号由来にして seed 窓を**ローテーション**、毎 push で違う
      領域を探索し累積カバレッジを稼ぐ。ミスマッチ時は再現 seed を表示＝`fuzz/run.mjs 1 <seed>` でローカル再現）。
      (2) **ビルドの決定性テスト**（全 seed を固定すれば同一 source → **バイト完全一致**の module が出ることを保証。
      かつ各 seed を 1 つ動かすと必ずバイトが変わる＝固定出力ではなく入力の関数であることも確認。再現ビルド・
      キャッシュ・デバッグの土台）。(3) **ファザーのシュリンク検知**（`differential()` が観測した trap を種別集計し、
      生成が `div-by-zero`/`bad-global` などエラー経路に到達し続けることを下限アサート＋CI では `FUZZ_MIN_OK` で
      ok tick 比率の下限ゲート。生成が happy path だけに縮んでも「一致」で素通りする事故を防ぐ）。(4) **全 trap 種の
      発火網羅**（`BadVersion`/`Truncated`/`StackOverflow`/`BadConst`/`BadJump`/`UnknownOpcode`/`BadFrame` は
      分類テストに名前があるだけで「VM が実際にその trap を返す」テストがゼロだった。各 trap を確実に発火させる
      最小の不正モジュール／コードを Rust テストで構築）。全テスト（Rust 42・compiler 132・plugin 9・runtime e2e 80・
      browser e2e 9）緑
- [x] M32: 乗算の MBA（**コンパイラのみ**・VM/オペコード/VERSION 変更なし・v6 互換）— 命令置換（M28 加減算・
      M29 XOR）を乗算へ拡張。ただし一般の `a*b` には**安価な MUL なし MBA が存在しない**（厳密に加減算・ビット演算
      だけで表すとビット単位分解になり命令数が爆発する。`{ADD,SUB,NEG,BAND,BOR,BXOR,DUP,OVER,SWAP}` 上の深さ有界
      DFS でも厳密な MUL なし列は見つからない）。そこで MUL は 1 個残し、**符号の打ち消し**で演算の形だけを隠す。
      アセンブル段 Pass -1（M28/M29 と同じパス）で seed（`substRng`・確率 1/2）が選んだ `MUL` を 2 変種のいずれかへ:
      `v0: a*b == (-a)*(-b)` → `NEG SWAP NEG MUL`、`v1: a*b == -(a*(-b))` → `NEG MUL NEG`。どちらも全 i32 で厳密
      （`imul` は wrapping、`-INT_MIN==INT_MIN` も一貫して wrap するので `(-a)*(-b)==a*b` は INT_MIN でも成立）。
      従来同様スタック中立・位置的（オペランドは既にスタック上）なので平坦化・デコイ・M27 interning・M30 分割と
      層が重なり、`noSubst` で個別除外も可能。**検証**: コンパイラテストで `MUL` のストリームを多 layout_seed で
      アセンブルし、物理バイトを各 seed のレイアウトで逆引きして、置換した seed では v0/v1 のどちらかの窓が現れ、
      置換しない seed では素の MUL が残る（確率 1/2）ことを確認。ランタイム e2e で `a*b+b*c-a*c` を多 layout_seed
      × 境界入力（INT_MIN/MAX・46341²・-1 等）で実 VM == `Math.imul` を確認。差分ファジング（`*`/`*=` を生成・
      ref==VM・両コード生成）も緑。全テスト（Rust 42・compiler 133・plugin 9・runtime e2e 81・browser e2e 9）緑
- [x] M33: ダミー演算の織り込み（**コンパイラのみ**・VM/オペコード/VERSION 変更なし・v6 互換）— 命令列の
      **全命令が生きている**という前提を崩す。アセンブル段の新 Pass -3（全パスの先頭）で、seed（`weaveRng`・
      確率 `weaveRate`）が選んだ命令境界に、**自己完結・正味ゼロ・trap しない**短い系列を挿入する:
      自前で push した値だけを加工して最後に `DROP` するので、スタックは**ビット単位で元通り**になり、下位に
      積まれた既存の値には一切触れない。ゆえに境界の前後にどんなスタック状態があっても安全で（空スタックでも
      underflow しない）、ラベル直後でもよい（ジャンプ先が無害な系列を実行してから本来の命令に進むだけ）。
      DIV/MOD を使わないので絶対に trap せず、一時的なスタック増加も数スロットで STACK_CAP から十分遠い。
      6 種のスニペット（`a;b;ADD;DROP` / `a;DUP;MUL;DROP` / `a;b;BXOR;c;BOR;DROP` / `a;NEG;NEG;DROP` /
      `a;b;SWAP;SUB;DROP` / `a;b;OVER;BAND;DROP;DROP`）はいずれも i32 の境界入力で**厳密に正味ゼロ・trap なし**を
      数値検証済み。先頭パスなのでダミーの定数は M27 でマスク・M30 で分割、ダミー演算は M28/M29/M32 で MBA 置換
      され、**固定テンプレートとして浮かない**。挿入頻度は `compile({ weaveRate })`（0〜1、既定 1/16）で調整可。
      既定を低めにしたのは、織り込みがホットループ内で乗算的にステップを食うため（解析耐性と実行コストの
      トレードオフ）。意図的に**スタックトップの実値には絡めない**（`x→x+k-k` 等の恒等変換は死の証明が難しく
      強いが、アセンブラがスタック深さを追わないため空スタック境界で underflow しうる。正味ゼロ系列はこの前提
      を持たない。実値への絡めは将来候補）。`weave:false` で層ごとの単体テストから分離可能。**検証**: コンパイラ
      テストで weave:false は素のストリームのまま・weave:true は多くの seed で `DROP` を伴って伸び・格納値は不変
      ・同一 seed でバイト決定的、を確認。ランタイム e2e で算術/ビット/比較分岐/配列格納/呼び出しを混ぜた tick を
      多 layout_seed × 境界入力で実 VM == JS 参照。差分ファジング（ref==VM・両コード生成）も緑。全テスト
      （Rust 42・compiler 134・plugin 9・runtime e2e 82・browser e2e 9）緑
- [x] M34: 除算・剰余の MBA（**コンパイラのみ**・VM/オペコード/VERSION 変更なし・v6 互換）— 命令置換（M28 加減算・
      M29 XOR・M32 乗算）を除算・剰余へ拡張。ただし除算は乗算同様**安価な DIV なし MBA が存在しない**うえ、どの
      書き換えも**切り捨て除算の厳密な結果**（`INT_MIN/-1` の wrap 含む）**と `b==0` の DivByZero trap を同じ地点で**
      保存しなければならない。VM の `DIV` は 0 方向切り捨て・`MOD` の剰余は被除数の符号を取り、どちらも除数 0 で trap。
      アセンブル段 Pass -1（M28/M29/M32 と同じパス）で seed（`substRng`・確率 1/2）が選んだ `DIV`/`MOD` を各 2 変種へ:
      `DIV v0: a/b == a/(-(-b))` → `NEG NEG DIV`（除数を二重否定。`-(-b)==b` は INT_MIN でも wrap 一貫）、
      `DIV v1: DUP DUP DUP SWAP MOD MUL SUB DIV`（素の DIV を消し、先に `MOD` で同じ `b==0` trap を起こす。MOD の値は
      算術的に吸収され結果は `a/b` のまま＝剰余再結合に見える）、`MOD v0: a%b == a%(-b)` → `NEG MOD`（切り捨て剰余は
      除数の符号に依らない）、`MOD v1: a%b == a-(a/b)*b` → `OVER OVER DIV MUL SUB`（除算の定義。**MOD オペコードを
      消す**＝ストリームは `DIV;MUL;SUB` で剰余命令が現れない。内側 DIV が `b==0` で元の MOD と同じく trap）。全変種を
      i32 高密度グリッド（境界値・ゼロ除数含む）で**値・trap タイミングともに厳密**と数値検証済み。従来同様スタック
      中立・位置的で平坦化・デコイ・M27/M30・M33 と層が重なり、`noSubst` で個別除外も可能。**検証**: コンパイラ
      テストで `DIV`/`MOD` のストリームを多 layout_seed でアセンブルし、物理バイトを逆引きして変種の窓が現れること・
      置換しない seed では素の `DIV`/`MOD` が残り NEG/OVER が現れないことを確認。ランタイム e2e で `a/b`・`a%b` を
      多 layout_seed × 境界入力（INT_MIN/-1・INT_MAX・46341 等）で実 VM == JS 切り捨て除算、かつ `b==0` が依然
      `div-by-zero` trap することを確認。差分ファジング（`/`・`%`・`/=`・`%=` を生成・ref==VM・両コード生成・
      div-by-zero trap も照合）も緑。全テスト（Rust 42・compiler 135・plugin 9・runtime e2e 83・browser e2e 9）緑
- [x] M35: 開発者体験（DX）— `.ts2` コンパイルエラーの構造化（**Vite プラグインのみ**・コンパイラ/VM 変更なし・v6 互換）。
      コンパイラの `CompileError` は以前から `line`/`column`/`reason`/`frame`（該当行＋キャレット）を持つが、プラグインの
      `load()` がこれを**捕捉せず**素の例外として投げていたため、Vite のエラーオーバーレイ／ターミナルには場所情報も
      コードフレームも出ず、ただのメッセージ文字列だった。M35 は `load()` で `compile()` を try/catch し、`CompileError` を
      Vite/Rollup が読む形（`message`・`id`＝`.ts2` の絶対パス・`loc.{file,line,column}`・`frame`）へマップして
      `this.error(obj)` で投げる（`errorFromCompile` ヘルパ）。結果、ブラウザオーバーレイに**ファイル:行:列＋キャレット付き
      コードフレーム**が出てリンクから飛べる。HMR 中に入れたエラーも同じ経路（`handleHotUpdate`→`load()` 再実行）で同様に
      出る。非 `CompileError`（想定外）は位置を捏造せずメッセージ＋ファイル id だけで surface。正常な `.ts2` は一切不変
      （デモビルドで確認）。**検証**: プラグインテストで未宣言変数を含む `.ts2` を `load()` に通し、Rollup 風の `this.error`
      で投げられた構造化エラーの `id`／`loc.{file,line,column}`／`frame`（offending 行＋`^`）を確認。全テスト
      （Rust 42・compiler 135・plugin 10・runtime e2e 83・browser e2e 9）緑

詳細は [docs/architecture.md](docs/architecture.md)、[docs/bytecode.md](docs/bytecode.md)、
[docs/LANGUAGE.md](docs/LANGUAGE.md)。

## ライセンス

MIT
