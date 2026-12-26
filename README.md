# ts2vault

[![CI](https://github.com/daiki-moritake/ts2vault/actions/workflows/ci.yml/badge.svg)](https://github.com/daiki-moritake/ts2vault/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

🎮 **[ブラウザで試す（プレイグラウンド）](https://daiki-moritake.github.io/ts2vault/)** —
インストール不要。`.ts2` を書いてその場でコンパイル＆実行し、暗号化バイトコードの姿も
確認できます（日本語 / English 切替あり。ローカルでは `npm run playground`）。

**クライアント側のロジックを、難読化した独自バイトコード + 自作 wasm VM に封じ込める
TypeScript ツールチェーン。難読化をどれだけ加えたかを測り、それがロジックを壊して
いないかも確かめます。**

守りたいプロジェクトを TypeScript のサブセット（`.ts2`）で書くと、暗号化・多態化・
制御フロー平坦化された独自バイトコードにコンパイルされます。ブラウザに平文は
一切届かず、自作の wasm VM だけがそれを実行できます。開発者ツールで見えるのは
`<canvas>` または最小 DOM と、線形メモリ上の意味を持たない数値配列だけです。

> **なぜ VM 方式か — AI 時代のロジック保護。** 近年、LLM によるコードの自動リバース
> エンジニアリングが現実的になりつつありますが、2025–2026 年の複数の研究は、
> **命令を独自 VM に仮想化する方式（本ツールの方式）が自動解析の「失速点」になる**ことを
> 示しています（LLM はプログラムの論理ではなくインタプリタの実装を読まされるため）。
> ts2vault はまさにこの仮想化を、暗号化・多態化・改ざん検知と組み合わせています。
> なお難読化は**不可能化ではなく解析コストの引き上げ**です（[脅威モデル](docs/security.md)）。

---

> **ゲーム専用ではありません。** ライセンス検証・不正対策・採点ロジック・料金計算など、
> 「クライアントに置きたいが中身は見せたくない計算」全般が対象です。ゲーム（物理・
> 衝突・状態遷移）は代表的な応用例の一つで、動作デモを同梱しています。
> → [docs/concepts.md](docs/concepts.md)（何を解決するか・用途・制約）

---

## 🔬 測定三部作 — 難読化を「主張」ではなく「測定・証明」する

どんな難読化ツールもコードを読みにくくします。でも、**それがロジックを静かに壊して
いないと、どうやって分かりますか？ 出荷するビルドに、難読化は実際どれだけ入って
いますか？** ts2vault は、どちらにも手元で実行できる検査で答え、どちらかが悪くなったら
CI を落とします。

難読化ツールはたいてい「強い」と**散文で主張する**だけです。ts2vault は違います。
**自分の難読化を、自分の検証基盤（Z3 SMT ソルバ + 差分ファザ）で測り・証明し・CI で
回帰させます。** これが本プロジェクトの核心価値です。同じことをする JS 難読化ツールを、
私たちはほかに知りません。

| | 問い | 答え方 |
| --- | --- | --- |
| **① 解析コスト指標** | 剥がす対象はどれだけある？ | 実際のプログラム 9 本を既定の設定でビルドし、VM 命令数を数えます。ハンドラ融合（FUSE）とダミー命令により、モジュールの長さはそれらがない場合の**平均 1.2 倍**です。下がれば CI が落ちます。これはコードの量であり、解析の難しさを表す数字ではありません |
| **② 保護レポート** | 何がかかった？ | モジュール単位で適用された難読化を集計（MBA 置換数・FUSE 融合数・定数分割・平文 immediate=0）。**バイト不変のサイドチャネル** |
| **③ 等価性証明書** | ロジックを壊していない？ | **独立オラクル差分**（コンパイラと無関係な AST 解釈器 vs 実 VM, N シード）＋ **SMT**（難読化層が算術を保存することを全入力証明） |

③ の証明書は、手元で 1 コマンド実行すればそのまま再現できます（抜粋ではなく実際の全文出力）:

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
| 静的解析・LLM 解析・改ざんの**コストを上げたい**           | 「絶対に破られない」保証を求める用途（存在しません）    |

> クライアント側の保護は**多層防御の一枚**であり、本丸のサーバー側検証を置き換える
> ものではありません。「唯一の防御」ではなく「解析を高くつかせる層」として使ってください。

English: **[README.en.md](README.en.md)**

## できること

- **ロジックの秘匿** — 計算式・しきい値・分岐・正解データを平文で配信しません。線形メモリ上の
  命令も、tick と tick の間はマスクされています。ただし tick の実行中はマスクが外れるので、
  その途中で VM を止めた人には全命令が見えます
  （[隠せるものと隠せないもの](docs/security.md#4-改ざん検知)）。
- **改ざん検知** — モジュールに自己検証ダイジェストを埋め込み、復号して命令を書き換える
  パッチ攻撃をロード時と実行中に弾きます。
- **鍵ローテーション** — 復号鍵をセッション／ビルド単位で差し替えられ、1 つのブロブを
  解析しても他セッションには使い回せません。
- **型安全な入力言語** — `.ts2` は本物の TypeScript サブセット。サブセット外は行・列・
  キャレット付きのコンパイルエラーになり、エディタ補完も効きます。
- **難読化を測定・証明** — 強度を散文で主張せず、難読化が既定ビルドに加える量を数えて CI で
  見張り（①）、適用内容を可視化し（②）、ロジックを壊していないかを確かめます（③。算術の
  層は証明、モジュール全体はテスト）。上記の **🔬 測定三部作** を参照。
- **箱出しで動く** — `@ts2vault/vite` が独自 VM の wasm 配信まで自動配線。Rust の
  ビルドは不要です。現状パッケージは npm 未公開（`private: true`）のため、導入は
  tarball か npm workspace で行います（[quickstart.md](docs/quickstart.md) に 3 手段）。
  公開後は `npm i -D @ts2vault/vite` だけで入ります。

## 30 秒で試す

npm workspace です。**ルートで一度 `npm install`** すれば全パッケージが連携します。

```bash
npm install          # 依存を一括インストール
npm run build:vm     # VM を wasm32 にビルド（demo/playground/certify の前に一度）
npm test             # VM wasm ビルド → Rust → コンパイラ/プラグイン/実 wasm E2E
npm run demo         # 動作デモ（ブラウザで開く）
npm run playground   # ブラウザで .ts2 を書いてその場でコンパイル＆実行

# 🔬 測定三部作をその場で（＝このプロジェクトの核心価値を体感する）
npm run deobf-cost         # ① 難読化が既定ビルドに加える量を数える
npm run protection-report  # ② この 1 コンパイルが何を難読化したかを集計（wasm/Z3 不要）
npm run certify            # ③ 難読化がロジックを壊していないか — 等価性証明書（要 build:vm）
```

> `certify`/`deobf-cost` は Z3（devDependency）を使い、`certify` は `build:vm` 済みの
> VM wasm を要します。いずれも出荷物には入らない開発ツールで、出力には必ず
> 「動的トレースは防げない」等の正直な限界が付きます。`npm run certify -- --file mine.ts2`
> のように自分の `.ts2` も検査できます。

守りたいロジックを `.ts2` で書く。モジュール直下の `let x: i32;` が状態スロット、
`tick()` が 1 ステップの実行単位です:

```ts
// score.ts2 — 採点ロジックの一例（中身をクライアントに晒さない）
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

ビルド時に TypeScript Compiler API が AST を検証し、サブセット外（浮動小数・文字列・
未宣言変数など）は**ビルドエラー**になります:

```text
ts2vault: only integer literals are allowed (no floats) (line 4:22)

4 |   score = grade(answer, 0.5);
                           ^
```

## ドキュメント

| ドキュメント                                  | 内容                                                   |
| --------------------------------------------- | ------------------------------------------------------ |
| [concepts.md](docs/concepts.md)               | 何を解決するか・汎用ユースケース・制約・用語           |
| [quickstart.md](docs/quickstart.md)           | 技術スタック別クイックスタート（React + Vite 中心）    |
| [getting-started.md](docs/getting-started.md) | インストール → 最小例 → Vite 配線 → フレームワーク連携 |
| [security.md](docs/security.md)               | 多層難読化・改ざん検知・鍵ローテーション・脅威モデル   |
| [language.md](docs/language.md)               | `.ts2` 言語リファレンス（許容構文の source of truth）  |
| [bytecode.md](docs/bytecode.md)               | 独自バイトコード／VM 仕様                              |
| [architecture.md](docs/architecture.md)       | 内部構成（役割分担・パイプライン・境界）               |
| [ci.md](docs/ci.md)                           | CI・ヘッドレス実行（コマンド・環境変数・fork CI）      |
| [ROADMAP.md](docs/ROADMAP.md)                 | 実装履歴（マイルストーン）                             |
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
examples/recipes/       非ゲームの実用レシピ（ライセンス検証・採点・レート制限・固定小数点）+ 検証スクリプト
tools/                  自前 LLVM パスプラグイン + Docker（VM 自体の難読化。任意）
docs/                   ドキュメント
```

## ステータス

**安定・テスト済み、ただし 1.0 前（npm 未公開）。** コンパイラ 200 本以上・Rust VM
55 本以上のテストが通り、CI では毎回リファレンス実装と VM を差分ファジングで突き合わせて
います。バイトコードは現在 **v9**。本番で使えますが、公開 API は 1.0 までに変わる
可能性があります。詳細は [docs/ROADMAP.md](docs/ROADMAP.md)。

<details>
<summary>実装済みマイルストーン（M1〜M55）</summary>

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
M55 等価性証明書）で難読化を「主張」から「測定・証明」へ。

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
