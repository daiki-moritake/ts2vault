# ts2vault

[![CI](https://github.com/daiki-moritake/ts2vault/actions/workflows/ci.yml/badge.svg)](https://github.com/daiki-moritake/ts2vault/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**創り手の技術と努力を守る。** 開発者が生み出した独自のロジックを、その正しさを保ったまま
保護します。

🎮 **[ブラウザで試す（プレイグラウンド）](https://daiki-moritake.github.io/ts2vault/)** —
インストール不要。`.ts2` を書いてその場でコンパイル＆実行し、暗号化バイトコードの姿も
確認できます（日本語 / English 切替あり。ローカルでは `npm run playground`）。

**難読化がロジックを壊していないことを、機械的に検査するクライアント側ロジック保護
ツールチェーン。** 守りたい整数ロジックを、暗号化した独自バイトコード + 自作 wasm VM に
封じ込めます。このリポジトリの CI は、別に書いた実装との差分比較と SMT ソルバで「計算結果が
変わっていない」ことを検査し、難読化の量も測ります。計算結果が食い違うか、難読化の量が
減ったら落ちます。

守りたいロジックを TypeScript のサブセット（`.ts2`）で書くと、暗号化・多態化・制御フロー
平坦化された独自バイトコードにコンパイルされ、自作の wasm VM が実行します。**使えるのは
32bit 整数と真偽値だけです。** 既存の JS / TS をそのまま渡すことはできず、守りたい部分を `.ts2` に
書き直す必要があります。

本番ビルドには `.ts2` のソースは入りません（開発サーバーは、エラー表示のためにソースの行を
送ります）。アプリの残りの JS、VM の `.wasm`、状態変数の名前、入力と出力の値は、これまでどおり
開発者ツールで見えます。

> **なぜ検査するのか。** どんな難読化もコードを読みにくくしますが、それが
> ロジックを静かに壊していないかは、普通は分かりません。ts2vault は、コンパイラとは
> 別に書いた実装と結果を比べます（テスト）。さらに、足し算・引き算・掛け算・ビット演算・
> シフトの難読化が値を変えないことを、SMT ソルバ（式がすべての入力で成り立つかを調べる道具）で
> 証明します。割り算・分岐・ループは証明の対象外で、テストだけです。難読化は**不可能化ではなく
> 解析コストの引き上げ**であり、サーバーに置けるロジックはサーバーに置くのが本筋です
> （[脅威モデル](docs/security.md)・[他のツールとの比較](docs/concepts.md#既存ツールとの比較正直に)）。

---

> **ゲーム専用ではありません。** ライセンス検証・不正対策・採点ロジック・料金計算など、
> 「クライアントに置きたいが中身は見せたくない計算」全般が対象です。ゲーム（物理・
> 衝突・状態遷移）は代表的な応用例の一つで、動作デモを同梱しています。対象は Web
> アプリ・ゲーム・Electron などのデスクトップ・ネイティブアプリ内の WebView です。
> ストアに申請するブラウザ拡張機能は対象外です（審査で難読化が禁止されているため）。
> → [docs/concepts.md](docs/concepts.md)（何を解決するか・用途・制約）

---

## 🔬 測定三部作 — 難読化を「主張」ではなく「測定と検査」で示す

どんな難読化ツールもコードを読みにくくします。でも、**それがロジックを静かに壊して
いないと、どうやって分かりますか？** まずそこに答えるのが ts2vault の核心です。ついでに、
既定の設定のビルドに難読化がどれだけ入るかも、このリポジトリのプログラムで測ります。
どちらかが悪くなったら、このリポジトリの CI が落ちます。

ts2vault は、**難読化がロジックを壊していないことを、差分ファザ（テスト）と Z3 SMT ソルバ
（一部の演算の証明）で検査します。** これが本プロジェクトの核心価値です。検査はこのリポジトリの
開発ツールで、配布パッケージには入っていません。自分の `.ts2` を検査するときは、リポジトリで
`npm run certify -- --file mine.ts2` を実行します。このとき自分のファイルを調べるのは差分テスト
です。SMT の証明は、どのファイルでも同じ 24 個の小さな計算について行います。

| | 問い | 答え方 |
| --- | --- | --- |
| **① 解析コスト指標** | 剥がす対象はどれだけある？ | 実際のプログラム 9 本を既定の設定でビルドし、VM 命令数を数えます。ハンドラ融合（FUSE）とダミー命令により、モジュールの長さはそれらがない場合の**平均 2.3 倍**です。下がれば CI が落ちます。これはコードの量であり、解析の難しさを表す数字ではありません |
| **② 保護レポート** | 何がかかった？ | モジュール単位で適用された難読化を集計（MBA 置換数・FUSE 融合数・定数分割・平文 immediate=0）。**バイト不変のサイドチャネル** |
| **③ 等価性証明書** | ロジックを壊していない？ | **差分テスト**（コンパイラとは別に書いた AST 解釈器 vs 実 VM, N シード）＋ **SMT**（演算 1 つだけの計算 24 個で、難読化しても値が同じことを全入力で証明。割り算は対象外） |

③ の証明書は、手元で 1 コマンド実行すればそのまま再現できます（抜粋ではなく実際の全文出力。
最後の段落だけ、読みやすいように改行を足しています）:

```console
$ npm run build:vm        # 初回のみ（VM を wasm32 にビルド）
$ npm run certify

ts2vault equivalence certificate — PASS

[1] DIFFERENTIAL (independent oracle vs shipped VM) — PASS
      oracle           : independent AST reference interpreter (fuzz/reference.js)
      config           : shipping (flatten on, fuse on)
      seeds agreed     : 10 / 10
      ticks compared   : 2400 (0 trapped & recovered)
      traps exercised  : none
      coverage floor   : 120 ok ticks/seed (low-coverage seeds: none)
      sensitivity      : PASS — planted-miscompile VM caught at tick 0

[2] SMT (arithmetic-obfuscation layers preserve value) — PASS
      domain           : straight-line pure-i32 arithmetic kernels, flatten off
      kernels proven   : 24 / 24 (floor: 24, skipped: 0)
      kernels tried    : ADD, SUB, MUL, BAND, BOR, BXOR, SHL, SHR

--- honest limit ---
Limits (honest, per docs/security.md §7): the SMT half PROVES equivalence only for
straight-line pure-i32 arithmetic kernels (no div/mod, comparisons, control flow,
calls, locals, draw or state) and only for a flatten-off compile — it does NOT cover
the shipped flattened module or the frontend lowering. The differential half is
TESTING, not proof: agreement over N seeds x T ticks samples the input/state space and
cannot prove the absence of a divergence on an input or branch it did not reach (ticks
too long to line up are reported as skipped). This certificate attests semantic
preservation to the extent tested/proven above; it does NOT claim the program is proven
equivalent, and it says nothing about resistance to dynamic instruction-level tracing.
```

**正直さが設計そのもの**です。三部作はいずれも限界を明記します — 「動的トレースは
防げない（[security.md](docs/security.md) §7）」「証明ではなく証拠（サンプリング）」
「SMT が示すのは出力≡出力であって出荷モジュール本体ではない」。金額・時間での
「解析コスト」のような**根拠のない数字は一切出しません**。詳細 →
[deobf-cost-metric](docs/design/deobf-cost-metric.md)（①）・[security.md §8/§9](docs/security.md)（①③）・
[equivalence-cert](docs/design/equivalence-cert.md)（③）。

## これは自分の用途に向く？（30 秒判定）

| 向いている ✅                                               | 向いていない ❌                                         |
| ---------------------------------------------------------- | ------------------------------------------------------ |
| **整数演算に落とせる**計算コア（判定・採点・物理・ルール） | 文字列処理・暗号・ネットワーク I/O が主役のコード       |
| クライアントに**置く必要がある**が中身は見せたくないロジック | サーバーに置けるロジック（ならサーバーに置くのが本筋）  |
| アプリの**一部**（守りたいコアだけ）を封じ込める用途       | アプリ全体を丸ごと置き換えたい用途                      |
| 静的解析・改ざんの**コストを上げたい**                     | 「絶対に破られない」保証を求める用途（存在しません）    |

> クライアント側の保護は**多層防御の一枚**であり、本丸のサーバー側検証を置き換える
> ものではありません。「唯一の防御」ではなく「解析を高くつかせる層」として使ってください。

English: **[README.en.md](README.en.md)**

## できること

- **ロジックの秘匿** — 計算式・しきい値・分岐・正解データを平文で配信しません。線形メモリ上の
  命令も、tick と tick の間はマスクされています。ただし tick の実行中はマスクが外れるので、
  その途中で VM を止めた人には全命令が見えます
  （[隠せるものと隠せないもの](docs/security.md#4-改ざん検知)）。
- **改ざん検知** — モジュールに自己検証ダイジェストを埋め込み、ロード時と 240 tick ごとに
  検査します。命令を書き換えても、ダイジェストまで作り直さなければ拒否されます。
- **鍵ローテーション** — `nonce` で、復号鍵をビルドごとに変えられます（既定はオフ。セッションごとに
  変えるには、暗号化し直す自前のサーバーが必要です）。`nonce` はバンドルに平文で入るので、1 つの
  モジュールの鍵を知られたあとの守りにはなりません。
- **型安全な入力言語** — `.ts2` は本物の TypeScript サブセット。`Math.max(a, b)` や
  `Math.round(a * b / c)` も TypeScript と同じに書け、`i32` に収まる値なら結果も同じです。
  サブセット外は行・列・キャレット付きのコンパイルエラーになります。VS Code では、
  [2 つのファイルを置けば](docs/language.md#エディタ補完のセットアップ)補完も効きます。
- **難読化を測定・検査** — 強度を散文で主張せず、難読化が既定ビルドに加える量を数えて CI で
  見張り（①）、適用内容を可視化し（②）、ロジックを壊していないかを確かめます（③。一部の
  演算は証明、モジュール全体はテスト）。上記の **🔬 測定三部作** を参照。
- **配線はプラグイン 1 つ** — `@ts2vault/vite` が、コンパイルから独自 VM の wasm の配信までを
  受け持ちます。パッケージはまだ npm にないので、[Release](https://github.com/daiki-moritake/ts2vault/releases)
  に添付した tarball か、リポジトリから作った tarball で導入します
  （[quickstart.md](docs/quickstart.md)。そのコマンドとコードは、変更のたびに CI が実行して
  確かめています）。
- **Rust が必要なのは VM をビルドするとき** — リポジトリから導入するときと、本番用に自分の鍵を
  VM に埋め込むときです。ビルド済みの VM があれば、アプリの開発とビルドには要りません
  （[場面ごとの表](docs/quickstart.md#0-前提)）。

## 手元で試す

**Node.js 20 以上**と **Rust**（[rustup](https://rustup.rs/)）が必要です。Rust を入れずに
試すなら、[プレイグラウンド](https://daiki-moritake.github.io/ts2vault/)をどうぞ。自分のアプリに
入れる手順は [quickstart.md](docs/quickstart.md) にあります。

```bash
git clone https://github.com/daiki-moritake/ts2vault.git
cd ts2vault
npm install          # 依存を一括インストール
npm run build:vm     # VM を wasm32 にビルド（以下のコマンドの前に一度）
npm run demo         # 動作デモ（表示された URL をブラウザで開く）
npm run playground   # ブラウザで .ts2 を書いてその場でコンパイル＆実行
npm test             # Rust・コンパイラ・プラグイン・ランタイムのテスト

# 🔬 測定三部作をその場で（＝このプロジェクトの核心価値を体感する）
npm run deobf-cost         # ① 難読化が既定ビルドに加える量を数える
npm run protection-report  # ② この 1 コンパイルが何を難読化したかを集計（wasm/Z3 不要）
npm run certify            # ③ 難読化がロジックを壊していないかの検査 — 等価性証明書（要 build:vm）
```

> `certify`/`deobf-cost` は Z3（devDependency）を使い、`certify` は `build:vm` 済みの
> VM wasm を要します。いずれも出荷物には入らない開発ツールで、出力には必ず
> 「動的トレースは防げない」等の正直な限界が付きます。`npm run certify -- --file mine.ts2`
> のように自分の `.ts2` も検査できます。

守りたいロジックは `.ts2` で書きます。モジュール直下の `let x: i32;` が状態スロット（アプリと
値をやり取りする場所）、`tick()` が 1 回ぶんの実行です。隠したい値は、スロットではなく `const` に
書きます:

```ts
// src/logic/score.ts2
const ANSWER: i32 = 3776; // 正解。このファイルの外には書かない

let guess: i32; // 入力: アプリが書き込む
let score: i32; // 出力: アプリが読み取る

function grade(g: i32): i32 {
  return g === ANSWER ? 100 : max(90 - abs(ANSWER - g), 0);
}

export function tick(): void {
  score = grade(guess);
}
```

サブセットにないもの（浮動小数・文字列・未宣言の変数など）を書くと、行と桁を示す**ビルド
エラー**になります:

```text
ts2vault: only integer literals are allowed (no floats); write `* 0.5` as `* 5 / 10`, inside Math.round() (line 12:25)

12 |   score = grade(guess * 0.5);
                             ^
```

## ドキュメント

| ドキュメント                                  | 内容                                                   |
| --------------------------------------------- | ------------------------------------------------------ |
| [concepts.md](docs/concepts.md)               | 何を解決するか・汎用ユースケース・制約・用語           |
| [quickstart.md](docs/quickstart.md)           | 導入から本番ビルドまで（React / Vue / Svelte / なし）  |
| [getting-started.md](docs/getting-started.md) | 書き方・ビルドエラー・プラグイン設定・trap からの回復  |
| [integration.md](docs/integration.md)         | テスト（Vitest）・Web Worker・CSP などサーバーの設定   |
| [cli.md](docs/cli.md)                         | Vite 以外で使う（Next.js・webpack・サーバーなど）      |
| [examples/recipes/](examples/recipes/)        | そのまま使える実用例 7 本                              |
| [security.md](docs/security.md)               | 多層難読化・改ざん検知・鍵ローテーション・脅威モデル   |
| [language.md](docs/language.md)               | `.ts2` 言語リファレンス（許容構文の source of truth）  |
| [bytecode.md](docs/bytecode.md)               | 独自バイトコード／VM 仕様                              |
| [architecture.md](docs/architecture.md)       | 内部構成（役割分担・パイプライン・境界）               |
| [ci.md](docs/ci.md)                           | CI・ヘッドレス実行（コマンド・環境変数・fork CI）      |
| [ROADMAP.md](docs/ROADMAP.md)                 | これからの予定と、実装履歴（マイルストーン）           |
| [CHANGELOG.md](CHANGELOG.md)                  | リリースごとの変更（Keep a Changelog）                 |
| [design/](docs/design/)                       | 設計メモ（機能拡張の GO/NO-GO 評価・却下理由の記録）    |

英語版は各ファイルの `*.en.md`（例: [concepts.en.md](docs/concepts.en.md)）。

## 構成

```text
crates/ts2vault-vm/     独自命令セット VM（Rust → wasm32）
packages/compiler/      TS サブセット → 独自バイトコード（多態化 + 暗号化）
packages/vite-plugin/   @ts2vault/vite — .ts2 を暗号化バイトコードへ、VM wasm 配信も自動
packages/runtime/       wasm ロード / 線形メモリ境界 / フレームワーク連携
examples/demo-react/    Vite + React 動作デモ（汎用基盤のゲーム応用例）
examples/demo-vue/      Vite + Vue 動作デモ（同じゲームを公式 Vue バインディングで）
examples/demo-svelte/   Vite + Svelte 動作デモ（同じゲームを公式 Svelte バインディングで）
examples/playground/    ブラウザで .ts2 を書いてその場でコンパイル＆実行するプレイグラウンド
examples/recipes/       非ゲームの実用レシピ 7 本（ライセンス検証・採点・レート制限・価格計算など）+ 検証スクリプト
tools/                  自前 LLVM パスプラグイン + Docker（VM 自体の難読化。任意）
docs/                   ドキュメント
```

## ステータス

**安定・テスト済み、ただし 1.0 前（npm 未公開）。** コンパイラ 300 本以上・Rust VM
60 本以上のテストが通り、CI では毎回リファレンス実装と VM を差分ファジングで突き合わせて
います。パッケージのブラウザテストは、Chromium・Firefox・WebKit（Safari のエンジン）で
行っています。バイトコードは現在 **v10**。本番で使えますが、公開 API は 1.0 までに変わる
可能性があります。詳細は [docs/ROADMAP.md](docs/ROADMAP.md)。

コードと文書は、AI（Claude）と一緒に書いています。検査に使う参照実装は、コンパイラとは別に
書いたコードですが、別の人やチームが書いたものではありません。検査が誤りを見つけられることは、
`npm run certify` のたびに、結果をわざと書き換えた VM とも比べ、必ず不合格になることで確かめて
います（CI のテストでも実行しています）。

<details>
<summary>実装済みマイルストーン（M1〜M85）</summary>

VM・多層難読化・改ざん検知・鍵ローテーション・`.ts2` 言語・差分ファジング付き CI・
配布・型定義・DX。M36 で実行時トラップを `.ts2` の行・桁へ解決、M37 で開発時に
ソースフレーム表示、M38 で tick あたりの実ステップ数を計測可能にし、ホットループの
難読化コストを最適化、M39 で公開向けの鍵ハードニング、M40 で固定小数点演算、M41 で
ブラウザ内プレイグラウンド、M42 で `const` 配列リテラル＋移植診断、M43 で秘密文字列を
平文で持たない `hash()` 還元＋ビルドごとの鍵付きファイナライザ（M43-B）、M44 で
Loki 式 MBA 強化＋数論オパーク述語（M44-B）とその深掘り（M44-C〜H：全 i32 の
SMT/Z3 証明まで）、M45 でハンドラ意味マージ `FUSE`（不透明鍵付きスーパーオペレータ、
バイトコード v8）、M46 で i32／固定小数点ヘルパ、M47 で整数平方根 `isqrt`
（バイトコード v9）、M48〜M50 でプレイグラウンドの整備（共有リンク・GitHub Pages への
静的デプロイ）、そして **測定三部作**（M53 難読化解析コスト指標・M54 保護レポート・
M55 等価性証明書）で難読化を「主張」から「測定と検査」へ。その後は、Vite なしで使うための
`ts2vault compile` CLI（M65）、レシピの追加（M66）、GitHub ホストの CI とリリースの自動化
（M68〜M71・M82）、ランタイム・コンパイラの堅牢化（M72・M73）、既定のビルドが実際に出荷するものに
合わせた保護の説明（M74）、CI が実行して確かめるクイックスタート（M75）、既定の難読化の強化（M76）、
実際のアプリで見つかった問題の修正（M77〜M78）と、公開に向けた整備を
進めました。公開後は、保護の強さのプリセット（M83）と、`Math.*`（M84、バイトコード v10）や
`boolean`（M85）など TypeScript の書き方の追加を行っています。

</details>

> 難読化は静的解析のコストを上げるもので、不可能化ではありません（動的トレースは
> 依然可能）。脅威モデルは [docs/security.md](docs/security.md)。
>
> 🔑 **本番リリース前に `TS2VAULT_KEY_B` を独自の秘密値に設定してください。** 既定の
> `keyB` はソースに平文で入っており公開リポジトリでは誰でも読めるため、既定のまま本番
> ビルドすると分割鍵の防御が無効になります。本番ビルドは既定値のままだと失敗します
> （M39）。ソース公開で強度が下がる／下がらない点の整理は
> [docs/security.md](docs/security.md) の「ソースを公開しても強度は下がるか」。

## 貢献・セキュリティ

- 開発環境の立ち上げ・テスト・PR の流れは [CONTRIBUTING.md](CONTRIBUTING.md)。
- 行動規範は [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
- 脆弱性の報告は公開 Issue ではなく非公開で — [SECURITY.md](SECURITY.md)。

## ライセンス

[MIT](LICENSE) © daiki-moritake
