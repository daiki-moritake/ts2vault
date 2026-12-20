# 変更履歴 / Changelog

このプロジェクトの重要な変更を記録します。書式は
[Keep a Changelog](https://keepachangelog.com/ja/1.1.0/) に、バージョニングは
[Semantic Versioning](https://semver.org/lang/ja/) に従います。

English: **[CHANGELOG.en.md](CHANGELOG.en.md)**

> **2 つのバージョンは別物です。**
> - **npm パッケージ版 (SemVer)** — `@ts2vault/compiler` `@ts2vault/runtime`
>   `@ts2vault/vite` の公開版。この CHANGELOG の見出し (`0.1.0` など) はこれです。
>   現在は **0.x**（API は安定前。マイナー更新で破壊的変更が入り得ます）。
> - **バイトコード VERSION** — 出荷モジュールのワイヤ形式の版。VM とコンパイラが
>   同梱・同時更新されるので互換性の問題にはなりませんが、形式が変わるとこの番号が
>   上がり、古いモジュールは新 VM に `bad-version` で拒否されます（モジュールは毎
>   ビルドの生成物なので運用影響はありません）。現在 **7**。
>
> パッケージはまだ npm 未公開（`private: true`）です。導入は tarball / npm
> workspace / Vite の `resolve.alias` で行います（[docs/quickstart.md](docs/quickstart.md)）。

## [Unreleased]

0.1.0 スナップショット（M1〜M41）以降の変更。バイトコード VERSION は **7** のまま
（下記はいずれも新 VM 命令を追加しません）。npm 版は未公開のため、次のバージョン付けで
ここが昇格します。

### Added — 言語（`.ts2`）

- **`const` 配列リテラル** `const K: i32[] = [...]`（長さ推論、`const K: i32[N] = [...]`
  も可）＝コンパイル時ルックアップ表。定数添字は畳み込み、動的添字は境界チェック付き
  選択に lower（実行時スロット不要・新 VM 命令なし）。TS の `const [...]` 表をそのまま
  移植できます。(M42)
- **`hash()` 組み込み**（FNV-1a + triple32）。秘密文字列を i32 へ還元し
  `hash(input) === hash("リテラル")` で判定 → 平文がバンドル／VM メモリに残りません。
  `hash("リテラル")` はコンパイル時畳み込み、`hash(buf, N)` は既存 MUL/XOR/SHR へ脱糖。
  (M43)

### Added — 難読化・保護

- **ビルドごとの鍵付きハッシュファイナライザ（M43-B）**。triple32 のコアは不変のまま
  全単射の殻 `(triple32(x^K0)*M)^K1`（M 奇数）で包み、同じ秘密がビルドごとに別 i32 へ。
  ビルド横断の解析再利用（定数同定・前計算表）を断ちます。`compile()` に `hashSeed`
  オプション（既定はビルドごとランダム、`hashSeed: 0` で無効化＝素の triple32）。
  **総当たりの単価は上げません**（クライアント専用 i32 VM の上限。`docs/security.md`）。
- **Loki 式 MBA 強化（M44）**。固定 7 恒等式・深さ 1 の命令置換を、値・トラップ・
  スタック等価を自動検証した多様プール（`src/mba.js`）＋再帰適用（深さ 3）に置換。
  GAMBA/MBA-Blast 等の自動簡約への厚みを増します。
- **数論オパーク述語（M44-B）**。CFG 平坦化の不透明述語に二次剰余の恒等式
  （平方数 mod 2ᵏ）を追加（代数的 3 + 数論的 4 = 7、seed で選択）。2³² ラップ下で
  網羅検証済み。SMT/Z3 を失速させる多様化です。

### Added — 診断・設計メモ

- **移植診断**（M42）: `.ts2` で `float`/`string`/`boolean`/`Math.*` を使うと、直し方を
  教えるコンパイルエラーになります。
- 設計メモ（GO/NO-GO と根拠）: `docs/design/hash-reduction.md`・`mba-hardening.md`・
  `exotic-math-analogies.md`（波動散乱の逆問題・リーマン予想の応用可否）・
  `numtheory-opaque-predicates.md`・`ts-compat-mechanisms.md`・`f64-floats.md`。

### Notes

- いずれの変更も**出力値・挙動は不変**（難読化は値を保存、`hash()` は決定的）で、
  バイトコード VERSION は 7 のまま、新 VM 命令はありません。
- `hash()` は**難読化であって暗号ではありません**。低エントロピーの秘密は辞書/総当たりで
  破れます。真の秘密保護はサーバー側で（`docs/design/hash-reduction.md` §6–§7）。

## [0.1.0] - 2026-12-20

最初の公開リリース。`.ts2`（厳格な TypeScript サブセット）を独自バイトコードへ
コンパイルし、Rust→wasm32 のカスタム VM で実行する Vite プラグイン＋ランタイム一式。
クライアント側ロジックを強い難読化（暗号化・多態化・制御フロー平坦化・改ざん検知・
鍵ローテーション）で守ります。マイルストーン M1〜M41 の全履歴の集約です。実装履歴の
一覧は [docs/ROADMAP.md](docs/ROADMAP.md) を参照してください。

バイトコード VERSION: **7**。

### Added — 言語（`.ts2`、i32 のみ）

- スタック VM・暗号化バイトコード・TypeScript Compiler API による前段（本物の
  `.ts2` AST）。(M1–M2)
- 制御フロー: `if`/`else`・三項 `?:`・`for`/`while`/`do-while`・`for-of`・`switch`・
  ラベル付き `break`/`continue`。(M3, M11, M13–M16, M18)
- 演算子: 算術・比較・論理 `&&`/`||`/`!`（本物の短絡）・ビット演算
  `& | ^ << >> >>>`・`++`/`--`・`~`・単項。(M10, M13, M16)
- 型・リテラル: `i32` のみ・`enum`・文字リテラル `'A'`・10/16/2/8 進リテラル・
  `_` 区切り・型アサーション (`as i32` / `!` / `satisfies`) の消去。(M13–M15)
- `const`／状態スロット (`let x: i32;`)／固定長配列 (`let a: i32[N];`、2 次元可)・
  次元ごとの実行時境界チェック。(M4, M14, M16)
- ユーザー定義関数（本物の `CALL`/`RET` コールフレーム・再帰可）・ローカル変数と
  ブロックスコープ／TDZ。(M6, M18)
- 組み込み: `min`/`max`/`min3`/`max3`・`abs`/`sign`/`clamp`・定数式のべき乗 `**`。
  (M14–M15)
- **固定小数点組み込み `mulfp`/`divfp`**（専用 VM 命令 `MULFP`/`DIVFP`、64bit 中間）。
  小数が要る計算（複利・イージング・比率）を i32 のみで正確に扱えます。
  → バイトコード **VERSION 7**。(M40)
- 描画イントリンシック `clear`/`rect`/`number`（`EMIT` + 描画バッファ）。(M3)

### Added — 難読化・保護

- オペコードのビルドごと多態化（実行時順列による `call_indirect` ディスパッチ）。(M2–M3)
- 制御フロー平坦化（ディスパッチャ化）＋不透明述語によるデコイ遷移の「生存化」。
  (M3, M26)
- 分割鍵復号 `K = key_schedule(seedA, seedB)`（`seedB` は wasm に焼き込み）＋
  セッション別鍵ローテーション（nonce）。(M7, M12)
- 常時メモリ暗号化・実行時再検証（240 tick ごと）・改ざん検知ダイジェスト。(M4, M12)
- データ難読化: 数値リテラルの定数プール interning＋インデックス別キーストリーム XOR・
  定数の算術分割。(M27, M30)
- 命令置換 / MBA: 加減算・XOR・乗算・除算/剰余を恒等式へ書き換え（オペコードから演算
  種別を判別しにくく）＋スタックシャッフル `OVER`/`SWAP`。(M28–M29, M32, M34)
- ダミー演算の織り込み（命令境界に正味ゼロの系列を挿入）。(M33)

### Added — ランタイム・描画

- `@ts2vault/runtime`: `loadVm` + `VaultModule`（フレームワーク非依存コア）。
- 描画バックエンド 3 段フォールバック（WebGPU → WebGL2 → Canvas 2D）。(M4–M5)
- trap 回復・観測性: `classifyTrap`・`onTrap`/`onError`/`getStats`・バックエンド
  フォールバック通知。(M4, M23)
- **公式フレームワークバインディング**: React（`useVault`/`useVaultCanvas`）・Vue
  （composables）・Svelte（store + action）。1 つのコア (`VaultController`) を共有。
- 公開 3 パッケージの `.d.ts` 型定義（`tsc --noEmit` で検証）。(M8, M25)

### Added — DX・ツール・配布

- `@ts2vault/vite` の独立パッケージ化＋ VM plain wasm 同梱（crate ビルドなしで動作）。
  (M4, M24)
- コンパイルエラーを Vite/Rollup 構造化エラー（file:line:column + コードフレーム）で
  表面化。(M35)
- 実行時トラップの faulting pc を `.ts2` 行・桁へ解決（pc→source 表 + VM `j()` +
  ランタイム二分探索）・dev のソースフレーム表示。モジュールのバイト列は不変、
  クライアントへは行・桁のみ。(M36–M37)
- tick あたりの実ステップ数公開 (`lastTickSteps` / VM `k()`) ＋ベンチ。(M38)
- **実用レシピ集** `examples/recipes/`: license-check・quiz-grading・rate-limit・
  fixed-point（各 `verify.mjs` + CI ガード付き）。
- **ブラウザ内プレイグラウンド** `examples/playground/`: `.ts2` をその場でコンパイル＆
  実行。(M41)
- デモ: React / Vue / Svelte（同一ゲームを各公式バインディングで）。

### Added — 品質・CI

- 差分ファジング（独立した参照インタプリタ ⇄ 実 VM）を CI 常設化（push ごと多数 seed・
  窓ローテーション）・ビルド決定性保証・全 trap 種の網羅テスト。(M17, M20, M31)
- 実ブラウザ E2E（React/Vue/Svelte デモ＋プレイグラウンドを Playwright で検証）。
- lint CI（JS: Prettier + ESLint、Rust: fmt + clippy `-D warnings`）・コードベース全体の
  Prettier 整形。(品質トラック)
- 公開向けハードニング: 本番ビルドで `keyB` が公開既定値のままだと fail-closed
  （`allowDefaultKeyB` で opt-out、dev は警告）。(M39)

### Security

- クライアント側保護は**多層防御の一枚**であり、サーバー強制の代替ではありません。
  難読化は解析を不可能にするのではなく**コストを引き上げる**ものです。脅威モデルは
  [docs/security.md](docs/security.md) を参照してください。

[Unreleased]: https://github.com/daiki-moritake/ts2vault/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/daiki-moritake/ts2vault/releases/tag/v0.1.0
