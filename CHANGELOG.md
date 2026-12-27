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
>   ビルドの生成物なので運用影響はありません）。現在 **10**。
>
> パッケージはまだ npm 未公開（`private: true`）です。導入には、
> [Release](https://github.com/daiki-moritake/ts2vault/releases) に添付した tarball、リポジトリから作る
> tarball、リポジトリの npm workspace のどれかを使います（[docs/quickstart.md](docs/quickstart.md)）。

## [Unreleased]

まだありません。

## [0.2.0] - 2026-12-28

TypeScript の書き方をさらに使えるようにしました。`Math.*` と `boolean` が加わり、`&&` と `||` の値も
TypeScript と同じになります。

バイトコード VERSION: **10**（M84 の `MULDIV`）。

**0.1.0 からの更新**

1. 3 つのパッケージを、まとめて 0.2.0 にします。
2. `.ts2` をビルドし直します。0.1.0 でビルドしたモジュールは、新しい VM では `bad-version` で拒否されます。
   `ts2vault compile` で作ったファイルは、VM の wasm と一緒に作り直します。
3. **自分の鍵（`TS2VAULT_KEY_B`）で VM をビルドしている場合は、VM も作り直します。** ts2vault のソースを
   v0.2.0 に切り替え（`git fetch --tags && git checkout v0.2.0`）、同じ鍵で
   ビルドして（[手順](docs/quickstart.md#5-本番用にビルドする)）、アプリに置いた `ts2vault_vm.wasm` を
   置き換えます。
   古い VM のままだと、`vite build` は `key mismatch or stale VM` で止まります。
4. **`&&` と `||` を使っている箇所を見直します。** 値が変わり、ビルドでは指摘されない箇所もあります。
   下の「Changed」に、探し方と直し方があります。

### Added

- **TypeScript と同じ書き方が増えました**（M84）。
  - [`Math.*`](docs/language.md#math): `Math.max`・`Math.min`（引数は何個でも）・`Math.abs`・`Math.sign`・
    `Math.imul`・`Math.pow` と、割り算を丸める `Math.floor`・`Math.ceil`・`Math.round`・`Math.trunc`。
    `Math.round(cents * bps / 10000)` のような式は、割る前の積を 64 ビットで計算するので、積が i32 を
    超えても、結果が i32 に収まれば正しい値になります。
  - 実行時の値のべき乗 `x ** 2` と `x **= 2`（指数は 0 以上の定数）。
  - 配列と `const` 配列の `.length`。
  - 丸める前に小数が失われる書き方（割り算を含まない `Math.round(x)`、途中でもう一度割る
    `Math.floor(a / b / c)` など）は、代わりの書き方を示すコンパイルエラーになります。`x * 0.5` のように
    小数を掛ける式のエラーにも、`* 5 / 10` という整数での書き方が出ます。
- **`boolean` と `true` / `false` が使えます**（M85）。状態・配列・`const`・ローカル・引数・戻り値に
  使えます（[詳しく](docs/language.md#真偽値)）。数を入れようとすると、TypeScript と同じくエラーになり、代わりの
  書き方（`hp != 0` など）が出ます。ホストの `set()` と `initial` にも `true` / `false` を渡せます。
- **論理代入 `&&=` と `||=`**（M85）。
- 定数式の `?:`（M85）。`const LIVES: i32 = HARD ? 1 : 3;` のように、フラグで定数を選べます。
- **保護の強さのプリセット `profile`**（M83）。`compile()` と Vite プラグインに、`none`・`light`・
  `balanced`（既定。これまでと同じ強さ）・`max` のどれかを指定できます。プラグインの `overrides` を使うと、
  ファイルごとに変えられます。プラグインでは `weave`・`fuse`・`splitDepth` も個別に指定できるように
  なりました（0.1.0 では無視されていました）。

### Changed

- **`&&` と `||` の値が、TypeScript と同じになりました**（M85）。これまでは常に 0 か 1 でしたが、結果を
  決めた側の値になります。`x = limit || 10` は、`limit` が 5 なら 5 です（これまでは 1）。両辺が比較や
  `!` なら、これまでと同じ 0 か 1 です。`if` や `?:` の条件にそのまま使う場合も変わりません。
  - **これまでどおり 0 / 1 が必要な箇所は、数の側を比較にしてください。** `flags & 4` は
    `(flags & 4) != 0` に、`a > b && n` は `a > b && n != 0` にします。
  - **ビルドでは指摘されない箇所があります。** 数どうしをつないだ箇所と、`100 * (a > b && n)`・
    `x += a > b && n`・`(a > b && n) === 1` のように、計算や比較の途中で使った箇所です。条件そのもの以外で
    `&&` と `||` を使っているところ（代入、`const` や enum の初期値、`return`、引数、添字、計算、`switch`、
    `=== 1` などの比較）を探してください。
- **真偽値にも数にもなりうる値**（`a > b && n` など）を `i32` の変数・引数・戻り値・添字に使うと、
  コンパイルエラーになります（M85）。`as i32` を付けた場合と、`===`・`!==`・`switch` で `false` と 0、
  または `true` と 1 を比べる可能性がある場合も同じです。両者を区別する TypeScript とは、結果が変わる
  ためです（[詳しく](docs/language.md#真偽値)）。0.1.0 と同じ 0 / 1 が必要なら、上のとおり
  `a > b && n != 0` と書いてください。エラーが示す `+(a > b && n)` は、TypeScript と同じく `n` の値に
  なるので、0.1.0 の結果とは違います。0 との比較は、`===` を `==` にすれば、これまでと同じ結果です。
- 型を省略したローカル変数と `const` は、初期値が比較や `!` などの真偽値なら `boolean` になります（M85）。
  `let hit = a > b;` のあとで `hit = 5;` と書くと、TypeScript と同じくエラーです。数を入れる変数には
  `: i32` を付けてください。
- 文字リテラルに符号を付けた `+'A'`・`-'A'`・`~'A'` は、コンパイルエラーになります（M85）。TypeScript は
  文字コードを使わず、`+'A'` なら NaN にするためです。
- 値を返す関数が、一部の経路で `return` せずに終わる場合、エディタが指摘します（ビルドは通り、これまで
  どおり 0 を返します）。

### Fixed

- `enum E { F = 1, B = F.X }` の `F` は、TypeScript では外側の `enum F` ではなくメンバの `E.F` を指すので、
  `F.X` をコンパイルエラーにしました。これまでは外側の enum を読んでいました。

### Security

- ビルドごとの seed を、Web Crypto の乱数から取るようにしました。自分で指定した seed は、これまでどおり
  そのまま使います（バイトコードの版が上がったので、同じ seed でもモジュールのバイト列は 0.1.0 と違います）。
- `layoutSeed` が 2^32 通りのうちの特定の 1 つになると、オペコードがほとんど並べ替えられない問題を
  直しました。
- 16 MiB を超えるモジュールは、メモリを確保せずに `truncated` で拒否します。大きすぎるデータで VM が
  異常終了することを防ぎます。

## [0.1.0] - 2026-12-27

最初の公開リリース。`.ts2`（厳格な TypeScript サブセット）を独自バイトコードへ
コンパイルし、Rust→wasm32 のカスタム VM で実行するツールチェーン（コンパイラ・
ランタイム・Vite プラグイン・CLI）。クライアント側ロジックを難読化（暗号化・多態化・
制御フロー平坦化・改ざん検知・鍵ローテーション）で守ります。その効き方を測定・検証
する道具もリポジトリに含みます。マイルストーン M1〜M82 の集約です。実装履歴の一覧は
[docs/ROADMAP.md](docs/ROADMAP.md) を参照してください。

バイトコード VERSION: **9**（M40 の `MULFP`/`DIVFP` で 7、M45 の `FUSE` で 8、M47 の
`ISQRT` で 9）。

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
- **`const` 配列リテラル** `const K: i32[] = [...]`（長さ推論、`const K: i32[N] = [...]`
  も可）＝コンパイル時ルックアップ表。定数添字は畳み込み、動的添字は境界チェック付き
  選択に lower（実行時スロット不要・新 VM 命令なし）。TS の `const [...]` 表をそのまま
  移植でき、`for (const v of TABLE)` で走査できます。動的添字の読み出しは、表がどれだけ
  長くても数百命令です。(M42, M73, M78)
- **`hash()` 組み込み**（FNV-1a + triple32）。秘密文字列を i32 へ還元し
  `hash(input) === hash("リテラル")` で判定 → 平文がバンドル／VM メモリに残りません。
  `hash("リテラル")` はコンパイル時畳み込み、`hash(buf, N)` は既存 MUL/XOR/SHR へ脱糖。
  UTF-16 コード単位（`charCodeAt()` の値）で計算するので、日本語なども一致します。
  (M43, M73)
- **i32 / 固定小数点ヘルパ `avg` / `tofp` / `fromfp` / `lerp`**（M46）。`avg(a,b)` =
  オーバーフロー安全な床平均、`tofp`/`fromfp` = 整数⇔Q(shift) 固定小数点変換（`shift` は
  定数 0..31、`fromfp` は四捨五入）、`lerp(a,b,t,shift)` = 固定小数点線形補間（`mulfp` の
  64bit 中間を再利用）。いずれも既存 IR へ脱糖（新 VM 命令なし）・定数畳み込み可。
  これらの名前は組み込みの予約語で、同名のユーザー関数は定義できません。
- **整数平方根 `isqrt(x)`**（M47）。`floor(sqrt(x))`、`x < 0` は `0`（分岐なしの符号マスク、全域で
  トラップしない）。M46 のヘルパと違いビット法は有限の式ツリーに展開できない（指数的膨張）ため
  **専用 VM 命令 `ISQRT`**（append-only、slot 43）へ lower する。定数畳み込み可・引数 1 回評価なので
  関数呼び出し可。**バイトコード VERSION 8→9**。`isqrt` も組み込みの予約語です。
- 組み込みの引数に書いた関数呼び出しは、必ず 1 回、書いた順に実行されます。(M73)
- 未対応の構文（`async`・ジェネリクス・`?.` など）や、VM の上限（コード 64 KB・スタック
  992 スロットなど）を超えるプログラムは、無視したり実行時に失敗したりせず、位置付きの
  コンパイルエラーになります。上限の一覧は [docs/language.md](docs/language.md) にあります。
  (M73)
- TypeScript では数を符号なしにする `x >>> 0` は、`.ts2` では何も起きないため、代わりの
  書き方を示すコンパイルエラーになります。言語リファレンスに、符号なしの数と乱数の書き方が
  あります。(M78)

### Added — 難読化・保護

- オペコードのビルドごと多態化（実行時順列による `call_indirect` ディスパッチ）。(M2–M3)
- 制御フロー平坦化（ディスパッチャ化）＋不透明述語によるデコイ遷移の「生存化」。
  (M3, M26)
- 分割鍵復号 `K = key_schedule(seedA, seedB)`（`seedB` は wasm に焼き込み）＋
  セッション別鍵ローテーション（nonce）。(M7, M12)
- メモリ上のコードのマスク・実行時再検証（240 tick ごと）・改ざん検知ダイジェスト。復号済みの
  コードがメモリにあるのは、ロード中と tick の実行中だけです。(M4, M12, M73)
- データ難読化: 数値リテラルの定数プール interning＋インデックス別キーストリーム XOR・
  定数の算術分割。(M27, M30)
- 命令置換 / MBA: 加減算・XOR・乗算・除算/剰余を恒等式へ書き換え（オペコードから演算
  種別を判別しにくく）＋スタックシャッフル `OVER`/`SWAP`。(M28–M29, M32, M34)
- ダミー演算の織り込み（命令境界に正味ゼロの系列を挿入）。(M33)
- **ビルドごとの鍵付きハッシュファイナライザ（M43-B）**。triple32 のコアは不変のまま
  全単射の殻 `(triple32(x^K0)*M)^K1`（M 奇数）で包み、同じ秘密がビルドごとに別 i32 へ。
  ビルド横断の解析再利用（定数同定・前計算表）を断ちます。`compile()` に `hashSeed`
  オプション（既定はビルドごとランダム、`hashSeed: 0` で無効化＝素の triple32）。
  **総当たりの単価は上げません**（クライアント専用 i32 VM の上限。`docs/security.md`）。
- **Loki 式 MBA 強化（M44）**。固定 7 恒等式・深さ 1 の命令置換を、値・トラップ・
  スタック等価を自動検証した多様プール（`src/mba.js`）＋再帰適用（深さ 3）に置換し、
  書き換えの形を増やしました。
- **数論オパーク述語（M44-B）**。CFG 平坦化の不透明述語に二次剰余の恒等式
  （平方数 mod 2ᵏ）を追加（代数的 3 + 数論的 4 = 7、seed で選択）。2³² ラップ下で
  網羅検証済み。パターン照合に対する多様化で、SMT ソルバーを止めるものではありません。
- **MBA プールの全 2³² SMT 証明（M44-H）**。`mba.js` の各書き換えを Z3（BitVec）で
  ベース演算と**全 32bit 入力で等価**だと証明（サンプル検証からの格上げ）。DIV/MOD は
  トラップ/ラップのためサンプル側が担保（相補的ゲート、test-only devDependency）。
- **ハンドラ意味マージ `FUSE`（M45, Loki core 2）**。純粋算術の二項演算
  （ADD/SUB/MUL/BAND/BOR/BXOR/SHL/SHR）を**不透明鍵付きスーパーオペレータ** `FUSE` に
  書き換え → 静的な「1 命令 = 1 意味」の読みを崩す（全 FUSE が同一オペコード、意味は
  鍵の算術値で選択）。鍵は二次剰余 mod 8（`k & 7 == idx`）。VM は毎回 8 つの意味をすべて
  計算します。FUSE は M44-H の Z3 で全入力等価を証明済み（M45-D）。**バイトコード
  VERSION 7→8**（append-only の新オペコード）。(M45-A〜E)
- **難読化の濃さ**。`FUSE` とダミー演算は、1 tick に 1 回だけ動くコードには濃く、ソースに
  書かれたループや何度も呼ばれる関数には控えめに入ります。割合は `weaveRate` / `fuseRate`
  （CLI では `--weave-rate` / `--fuse-rate`）で変えられ、下げるとモジュールは小さく速くなり、
  難読化は薄くなります。(M76)

### Added — 保護の測定・検証

- **解析コスト指標**（`npm run deobf-cost`）。デモとレシピの 9 本を既定の設定でビルドし、
  `FUSE` とダミー演算によってモジュールの命令数が何倍になるかを数えます（平均 2.3 倍）。
  基準値を CI で固定しています。測るのは剥がす対象の量で、解析の難しさ・時間・金額には
  換算しません。(M53, M74, M76)
- **保護レポート**（`npm run protection-report`、Vite プラグインの `report: true`、
  `compile()` の `report`）。モジュールごとに、どの難読化がどれだけ適用されたかを
  示します。命令数には、ディスパッチャとデコイも含みます。出力バイト列は変わりません。
  (M54, M58, M74)
- **等価性証明書**（`npm run certify`、`-- --file` で自分のソースも可）。難読化で
  ロジックが変わっていないかを 2 つの方法で確かめます。モジュール全体は独立した参照
  インタプリタとの差分照合（標本による証拠）、直線的な算術カーネルは Z3 による全入力の
  証明です。証明できないカーネルが 1 つでもあれば合格になりません。わざと壊した VM を
  検出できるかの自己点検も毎回行います。(M55, M58, M60, M62, M71)
- いずれも開発用の道具で、npm パッケージには含まれません（保護レポートの API を除く）。
  動的トレースへの耐性は測っておらず、難読化でも防げません。

### Added — ランタイム・描画

- `@ts2vault/runtime`: `loadVm` + `VaultModule` / `VaultController`（フレームワーク非依存
  コア）。VM のコンパイル結果は使い回すので、同じ `.ts2` を何度でも、複数の場所からでも
  読み込めます。1 つの VM が持つモジュールは 1 つです。(M72)
- 読み込みに失敗すると、理由（`bad-version` や `bad-digest` など）がエラーに入ります。鍵や
  シードの誤りと、モジュールではないデータは区別できません。(M73)
- 描画バックエンド 3 段フォールバック（WebGPU → WebGL2 → Canvas 2D）。どれでも同じ絵に
  なります（半透明の色と、125 % などの表示倍率を含む）。GPU を使わないソフトウェア実装の
  WebGPU は、自動では選びません。(M4–M5, M77)
- ブラウザが GPU の描画コンテキストを取り上げても、自動で作り直して描き直します。できない
  ときは `onError` で知らせます。(M77)
- trap 回復・観測性: `classifyTrap`・`onTrap`/`onError`/`getStats`・バックエンド
  フォールバック通知。`getStats()` は tick の命令数と上限も返し（`lastSteps`・`peakSteps`・
  `stepLimit`）、開発中は上限の 1/4 を超えた tick を 1 回だけ警告します。(M4, M23, M77)
- **公式フレームワークバインディング**: React（`useVault`/`useVaultCanvas`）・Vue
  （composables）・Svelte（store + action）。1 つのコア (`VaultController`) を共有。React の
  StrictMode と再マウントに対応し、canvas のループは一時停止・再開できます。(M72)
- 公開 3 パッケージの `.d.ts` 型定義（`tsc --noEmit` で検証）。(M8, M25)

### Added — DX・ツール・配布

- `@ts2vault/vite` の独立パッケージ化＋ VM plain wasm 同梱（crate ビルドなしで動作）。
  (M4, M24)
- `?vault` の import は、その時点では何も取得しません。サーバー側（SSR）で import しても
  安全です。`*.ts2?vault` の型は `@ts2vault/vite/client` にあります。(M72)
- `?vault` モジュールは、追加の設定なしで、Vitest（node / jsdom）、Web Worker（Vite 4〜8）、
  Rails や Laravel など別のサーバーが返すページの開発でも動きます
  （[docs/integration.md](docs/integration.md)）。(M77)
- `?vault` を付け忘れた import と、Content-Security-Policy に `'wasm-unsafe-eval'` が足りない
  ときは、直し方を示すエラーになります。(M77)
- **ビルド時の VM 検査**。出荷する VM でモジュールを実際に開けるかを確かめ、鍵の不一致や古い
  VM なら、原因と直し方を示してビルドを止めます。(M72)
- コンパイルエラーを Vite/Rollup 構造化エラー（file:line:column + コードフレーム）で
  表面化。(M35)
- 実行時トラップの faulting pc を `.ts2` 行・桁へ解決（pc→source 表 + VM `j()` +
  ランタイム二分探索）・dev のソースフレーム表示。この表は本物のコードとデコイを見分ける
  手がかりになるので、本番ビルドには含めません（`srcMap: true` で追加）。(M36–M37, M74)
- tick あたりの実ステップ数公開 (`lastTickSteps` / VM `k()`) ＋ベンチ。(M38)
- **実用レシピ集** `examples/recipes/`: license-check・quiz-grading・secret-code・
  rate-limit・fixed-point・pricing-rules・ab-bucketing の 7 本。各 `verify.mjs` で動作を
  確認でき、7 本とも CI の実 VM テストで検証しています。(M66, M71 ほか)
- **ブラウザ内プレイグラウンド** `examples/playground/`: `.ts2` をその場でコンパイル＆
  実行。[GitHub Pages](https://daiki-moritake.github.io/ts2vault/) で公開しており、
  インストール不要です。ソースを URL に埋め込む共有リンク（サーバー送信なし）、適用
  された難読化を示す Protection タブ、日本語・英語 UI を備えます。
  (M41, M48–M50, M57, M63–M64)
- デモ: React / Vue / Svelte（同一ゲームを各公式バインディングで）。
- **`ts2vault compile` CLI**（`@ts2vault/compiler`）。`.ts2` を JSON の成果物へ
  コンパイルし、Next.js / webpack / esbuild / 素の `<script>` など Vite 以外からも
  使えます。`--seed` で再現可能なビルド、`--require-key-b` で既定鍵の使用を拒否。
  秘密の `keyB` は成果物に書き込みません。ソース位置は `--src-map`、残りのシードと保護
  レポートは `--diagnostics` を付けたときだけ入ります（[docs/cli.md](docs/cli.md)）。
  (M65, M74–M75)
- 成果物を読み書きする `serializeArtifact` / `deserializeArtifact` と、バイトコードの
  `VERSION` を `@ts2vault/compiler` から公開。ブラウザで成果物を読むだけなら、コンパイラ
  本体を含まない `@ts2vault/compiler/artifact` を使えます。(M48, M65, M72)
- 3 つのパッケージに LICENSE と README を同梱。`@ts2vault/vite` は同じバージョンの
  `@ts2vault/compiler` だけに依存し、VM がない・古い・自分の鍵で作られているときは pack が
  止まります。(M75)
- `.ts2` のエディタ補完の設定と、すべての組み込み関数・状態配列の型。(M75)

### Added — 品質・CI

- 差分ファジング（独立した参照インタプリタ ⇄ 実 VM）を CI 常設化（push ごと多数 seed・
  窓ローテーション）・ビルド決定性保証・全 trap 種の網羅テスト。(M17, M20, M31)
- 実ブラウザ E2E（React/Vue/Svelte デモ＋プレイグラウンドを Playwright で検証）。パッケージの
  読み込み・Web Worker・CSP・描画は、Chromium・Firefox・WebKit（Safari のエンジン）で確かめます。
  WebGPU の描画は、CI では Chromium だけで検査しています。(M77, M81)
- lint CI（JS: Prettier + ESLint、Rust: fmt + clippy `-D warnings`）・コードベース全体の
  Prettier 整形。(品質トラック)
- 公開向けハードニング: 本番ビルドで `keyB` が公開既定値のままだと fail-closed
  （`allowDefaultKeyB` で opt-out、dev は警告）。既定値を明示しても同じ扱いで、不正な形式の
  鍵はエラーになります。(M39, M72)
- **CI はすべて GitHub ホストの runner** で動きます。fork からの PR でも、lint・テスト・
  2,000 シードのファジング・ブラウザ E2E・導入手順のジョブが同じように走ります。
  (M68, M71, M75)
- **文書のコードを CI で実行**（`npm run test:install`）。クイックスタートと CLI のページから
  コマンドとコードを取り出し、新しいアプリに導入して、実ブラウザで動くことを確かめます
  （日本語・英語とも）。(M75)
- LLVM で難読化した VM を、週 1 回と手動で検証します。(M71、M80)
- **リリースの自動化**。新しいバージョンを `main` にマージすると、CI の成功後に、タグと
  GitHub Release ができます。Release には、VM wasm の同梱などを確認した 3 パッケージの tarball が
  付きます。npm への公開は行いません。(M70, M82)

### Added — 診断・ドキュメント

- **移植診断**（M42）: `.ts2` で `float`/`string`/`boolean`/`Math.*` を使うと、直し方を
  教えるコンパイルエラーになります。
- 設計メモ（GO/NO-GO と根拠）: `docs/design/hash-reduction.md`・`mba-hardening.md`・
  `exotic-math-analogies.md`（波動散乱の逆問題・リーマン予想の応用可否）・
  `numtheory-opaque-predicates.md`・`ts-compat-mechanisms.md`・`f64-floats.md`・
  `handler-semantic-merging.md`（M45 の GO/NO-GO と全ステップの実装ログ）。
- 他ツールとの比較表（[docs/concepts.md](docs/concepts.md)）、CI・コンテナでの実行ガイド
  （[docs/ci.md](docs/ci.md)）、リリース手順（[docs/releasing.md](docs/releasing.md)）。
  (M59, M69–M70)
- README を測定・検証の 3 機能中心に再構成し、状態の表記を「安定・テスト済み、ただし
  1.0 前」に改めました。(M56, M61, M67)

### ソースから先に使っていた方へ

タグを付ける前の `main` を使っていた場合に、対応が必要な変更です。

- `?vault` モジュールの `logic.wasm` は、fetch の Promise ではなく、URL を返す関数です。
  `loadVm(logic.wasm)` と各フレームワークでの使い方は変わりません。(M72)
- 同じ VM で新しい `VaultModule` を作ると、前のモジュールの操作はエラーになります。
  モジュールごとに `loadVm()` を呼んでください。(M72)
- `rotateSeed` の記録ファイルに `keyB` を書かなくなりました。自分の鍵で使っていた場合は、
  古い `ts2vault-build-manifest.json` を削除し、コミットや公開をしていたら鍵を変えて
  ください。(M72)
- 既定のビルドの難読化が濃くなり、モジュールは以前の 1.5〜2.4 倍のバイト数になります。
  1 tick の命令数は、ループのないプログラムで 1.7〜2.5 倍です。大半がループの中で動く
  プログラムでは、ほとんど変わりません。軽くするには `weaveRate: 1 / 64`・`fuseRate: 1 / 8` を
  指定します。同じ seed でも、以前と同じバイト列にはなりません。(M76)
- `x >>> 0`・`x >>>= 0` と、32 の倍数の定数による `>>>` はエラーになります。(M78)
- 本番ビルドの trap には `.ts2` の行と桁が付きません。必要なら `srcMap: true` を指定して
  ください。(M74)
- CLI の成果物と `serializeArtifact()` の出力に、ソース位置・`build`・`report`・
  `plaintextSize` は入りません。必要なら `--src-map` と `--diagnostics`（API では `srcMap` と
  `diagnostics`）を指定してください。(M74–M75)
- 開発サーバでは、`logic.wasm()` が URL ではなく VM のバイト列を返します。`loadVm()` には
  どちらも渡せます。(M77)
- Canvas 2D でも、毎 tick が空の画面から始まります（WebGL と WebGPU は以前からそうです）。
  前の絵を残す書き方をしていた場合は、毎回描き直してください。(M77)
- `@ts2vault/compiler/tsconfig.ts2.json` は `include` を設定しません。アプリ本体ではなく、
  ロジック用フォルダの tsconfig から継承してください。(M75)
- 料金計算のレシピ（`pricing-rules`）は、合計が 1〜2 セントずれることがありました。コピーして
  使っている場合は、新しい版に置き換えてください。(M75)
- 非 ASCII の文字列では、`hash("...")`・`hashString`・`hashBytes` の値が変わります。保存した
  値は計算し直してください。(M73)
- これまで無視されていた未対応の構文と、同名のトップレベル宣言はエラーになります。(M73)

### Notes

- `hash()` は**難読化であって暗号ではありません**。低エントロピーの秘密は辞書/総当たりで
  破れます。真の秘密保護はサーバー側で（`docs/design/hash-reduction.md` §6–§7）。

### Security

- クライアント側保護は**多層防御の一枚**であり、サーバー強制の代替ではありません。
  難読化は解析を不可能にするのではなく**コストを引き上げる**ものです。脅威モデルは
  [docs/security.md](docs/security.md) を参照してください。

[Unreleased]: https://github.com/daiki-moritake/ts2vault/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/daiki-moritake/ts2vault/releases/tag/v0.2.0
[0.1.0]: https://github.com/daiki-moritake/ts2vault/releases/tag/v0.1.0
