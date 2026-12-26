# アーキテクチャ

English: **[architecture.en.md](architecture.en.md)**

守りたいクライアント側ロジックを TypeScript サブセット（`.ts2`）で書くだけで、独自バイトコード +
自作 wasm VM に閉じ込め、リバースエンジニアリング・改ざんを困難にするビルド基盤 + ランタイム。
ここでは**内部構成**（役割分担・パイプライン・境界・堅牢性・品質保証・配布・型定義）を扱う。
防御（難読化・改ざん検知・鍵）の詳細は [security.md](security.md)、命令仕様は [bytecode.md](bytecode.md)、
言語仕様は [language.md](language.md)、実装履歴は [ROADMAP.md](ROADMAP.md)。

## 役割分担

| 層 | 担当 | 保護方針 |
| --- | --- | --- |
| **View（薄い UI）** | DOM / `<canvas>`（露出前提） | 守らない |
| **Logic（守りたいロジック）** | 計算・しきい値・分岐・正解データ・状態遷移 | 独自 VM に閉じ込めて隠蔽 |

「UI フレームワークを wasm 化する」のではなく、UI を薄い描画層に追いやり、**守りたい計算コア
だけ**を独自 VM に移すことで、DOM 露出問題とロジック露出問題を分離する。アプリ全体の置き換え
ではなく、秘匿したい一部を封じ込める補助基盤である（[concepts.md](concepts.md)）。

## パイプライン

```text
 開発時                ビルド時                        実行時
┌──────────┐   ┌─────────────────────────┐   ┌──────────────────────┐
│ *.ts2    │──▶│ compiler (TS Compiler    │   │ UI (薄い)            │
│ (TSサブ  │   │   API で AST 解析)        │   │   │  ▲                │
│  セット) │   │   ↓                       │   │   ▼  │ 生バイト配列    │
└──────────┘   │ 独自バイトコード生成       │   │ runtime (線形メモリ) │
               │   ↓                       │   │   │  ▲                │
               │ 暗号化して .b2v に埋込     │──▶│   ▼  │                │
               │                           │   │ ts2vault-vm (.wasm)  │
               │ (VM wasm: 既定は plain)   │   │   独自命令セットVM     │
               └─────────────────────────┘   └──────────────────────┘
```

- **compiler**（`packages/compiler/`）: TypeScript Compiler API で `.ts2` の AST を解析し、独自
  バイトコードへ変換。サブセット外は `CompileError`（行・列・キャレット付き）。出力はピープホール
  最適化・制御フロー平坦化・各種難読化を経て暗号化され `.b2v` に埋め込まれる。
- **runtime**（`packages/runtime/`）: wasm のロード、線形メモリ境界の管理、trap 分類、フレーム
  ワーク連携（React・Vue・Svelte）、描画バックエンド。
- **ts2vault-vm**（`crates/ts2vault-vm/`）: Rust 製の独自命令セット VM（wasm32 ビルド対象）。

## 防御の概要（詳細は security.md）

解析者には 2 段階の壁がある。

1. **wasm バイナリの壁** — `.wasm` を逆コンパイルしても見えるのは汎用 VM インタプリタだけ。
   ロジックそのものは命令列として現れない。インタプリタのディスパッチは、実行時にシャッフルした
   テーブルを経由する。
2. **独自命令セットの壁** — ロジックは暗号化された独自バイトコードとして線形メモリに展開され、
   自作 VM だけが解釈できる。各命令のバイトはビルドごとに変わり、制御フローは平坦化、データ
   （定数）と演算も難読化される。

難読化には 2 つの段がある。**バイトコード段**（コンパイラ側・ロジックの流れとデータを隠す）は、
すべてのビルドに入る。**LLVM IR 段**（VM インタプリタ実装そのものを隠す）は**任意**で、
`@ts2vault/vite` 同梱の VM には入っていない。`tools/` の Docker ビルドで作り、
`wasm: "obfuscated"` を指定したときだけ使われる。両者は独立の seed で駆動し、併用すれば効果は
積み重なる。各層（制御フロー平坦化・不透明述語・デコイ・命令置換 MBA・定数マスク/分割・
ダミー織り込み・分割鍵・nonce・改ざん検知）の設計と脅威モデルは [security.md](security.md) を参照。

> 難読化は静的解析のコストを上げるものであり、不可能化ではない。動的トレースは依然可能。
> 難読化した wasm を作る Docker ビルドは、通常の VM と同じランタイムのテストを、その wasm に対しても
> 実行する。

## 境界（JS ⇄ Wasm）

- 意味のある関数名・JSON は**使わない**。エクスポートは `a()`, `b()`, `c()` 相当の最小 ABI のみ。
- データの受け渡しは**線形メモリ上の生バイト配列**だけ。外からは「謎の数値配列がやり取りされて
  画面が変わる」ようにしか見えない。
- 平文の値としてやり取りするのは、state 領域（`num_globals` 個の i32）と描画コマンド。線形メモリに
  構造体名・フィールド名は存在しない（[bytecode.md](bytecode.md)）。状態変数の名前は JS バンドルに
  ある。ホストが名前で状態を読み書きするため。
- モジュール本体も線形メモリにある。tick と tick の間はマスクされ、tick の実行中は外れている
  （[security.md](security.md) §4）。

## ランタイムの堅牢性・観測性

VM を変えずランタイム（`packages/runtime/`）だけで本番向けに整備してある。tick が返す trap 名を
`classifyTrap(name)` が `{ kind, recoverable, message }` に分類する。`recoverable` は `recover()`
（同じバイト列から VM を作り直し、状態をゼロから再シード）で復帰が見込めるか:

- **recoverable=true（論理 trap）**: `step-limit`・`div-by-zero`・`bad-global`・`draw-overflow`・
  `call-overflow`・`stack-*`。1 tick の走り過ぎ/不正アクセスなので、クリーンな状態から作り直せば
  続行できる。
- **recoverable=false（モジュール破損・非互換）**: `bad-magic`・`bad-version`・`truncated`・
  `bad-const`・`bad-digest`、および `bad-jump`・`unknown-opcode`・`bad-frame`。同じバイト列を
  作り直しても同じ失敗になる（コンパイラ/鍵/seed が不整合、またはバイトコードが壊れている）。

観測性は React フックの `onTrap(info)`/`onError(err)` コールバックと、**再レンダーを起こさない**
pull 型 `getStats()`（`{ ticks, traps, lastTrap, fps, lastSteps, peakSteps, stepLimit }`）で提供する。
fps は rAF 間隔の指数移動平均を ref に持ち、`getStats()` は呼ばれたときだけ ref を読むので、
canvas フックの「毎フレーム再描画しない」設計を崩さない。rAF ループと `tick()` を try/catch で包み、VM trap ではない JS 例外
（メモリ detach・描画失敗など）はループを止めて `error`/`onError` に出す。描画バックエンドは
`createBackend` が WebGPU→WebGL→2D のフォールバックを `onBackendFallback({from,to,error})` で通知する。
`"auto"` は、GPU を使わないソフトウェア実装の WebGPU も飛ばす。Linux の Chromium では、エラーを出さずに
キャンバスが空のままになるためである。

GPU ドライバーのクラッシュなどで、ブラウザが描画コンテキストを取り上げることがある。そのとき canvas
ドライバーは、同じキャンバスに同じレンダラーを作り直し、最後の絵を描き直す。それが終わるまでループは
止まり、ロジックは状態を保つ。アプリ側の対応は要らない。次の 2 つの場合は `error`/`onError` で知らせる。
作り直しが 4 回続けて失敗したか、5 秒もたずに終わった場合と、ブラウザが WebGL のコンテキストを 10 秒
たっても返さない場合である。後者では、その後コンテキストが戻れば、絵も自動的に戻る。

## 品質保証と CI

難読化を層ごとに積み上げるほど、「意味は保ったまま形だけ変える」不変条件を機械的に検証し続ける
ことが実用品質の肝になる。

main / develop への push と、fork を含むすべての PR で、GitHub ホストの runner が次の 6 ジョブを並列に
回す。main では、すべて成功したあとに `release` ジョブが、まだタグのないバージョンのタグと GitHub Release を
作る（[releasing.md](releasing.md)）。難読化した VM は、週 1 回の別のワークフローで検査する。詳細は [ci.md](ci.md)。

| ジョブ | 内容 |
| --- | --- |
| `lint` | Prettier・ESLint・rustfmt・clippy |
| `test` | Rust の単体テストと、compiler・plugin・runtime の JS テスト（実 wasm） |
| `fuzz` | 参照解釈器と実 VM の差分ファジング（2,000 シード） |
| `browser` | 3 つのデモとプレイグラウンドを、ヘッドレスの Chromium で操作。パッケージの読み込み・Worker・CSP・描画は、Chromium・Firefox・WebKit で検査 |
| `install` | [quickstart.md](quickstart.md) と [cli.md](cli.md) のコマンドとコードを、書いてあるとおりに実行 |
| `package` | まだタグのないバージョンがあれば、3 つの tarball と Release の本文を作って検査 |

- **差分ファジングの CI 常設化。** ランダムな in-subset プログラムを生成し、コンパイラと一切コード
  を共有しない参照解釈器（`fuzz/reference.js`）と実 wasm VM を tick ごとに state/trap/draw で照合
  する（両コード生成・全 `flattenChunk`、trap 後はホストの `recover` と同じく VM を作り直して継続）。
  `FUZZ_START` を GitHub のラン番号から決めて、実行ごとに **seed 窓をずらし**、累積カバレッジを稼ぐ。
  ミスマッチ時は再現 seed を出力する。
- **ビルドの決定性。** 全難読化層は seed 駆動でアンビエントな乱数を使わない。同一 source に同一の
  seed と鍵（`seed`・`layoutSeed`・`flattenSeed`・`hashSeed`・`keyB`・`nonce`）、同一のオプション
  （`flattenChunk` など）を与えれば、`compile()` は**バイト完全一致**の module を返す（再現ビルドの
  土台）。4 つの seed は、指定しなければそれぞれ乱数になる。テストは、難読化の全層に
  触れるプログラムをピン留め seed で 2 回コンパイルしてバイト一致を確認し、かつ各 seed を 1 つ
  動かすと必ずバイトが変わる（固定出力ではなく入力の関数である）ことも確認する。
- **シュリンク検知。** 生成が happy path だけに縮むのを防ぐため、観測した trap を種別集計
  （`trapCounts`）し、`div-by-zero`・`bad-global` 等が十分な回数発火し続けることを下限アサートする。
  CI の sweep でも `FUZZ_MIN_OK` で、比較した tick の 40% 以上が完走することを求める。
- **全 trap 種の発火網羅。** 各 trap を確実に発火させる最小の不正モジュール／コードを Rust テストで
  構築し、分類に名前があるだけでなく VM が実際にその trap を返すことを確認する。

## 配布

`@ts2vault/vite` は plain VM wasm を**パッケージに同梱**して配る。pack 時に
`scripts/copy-wasm.mjs` が crate のビルド出力（`crates/.../release/ts2vault_vm.wasm`）を
パッケージの `wasm/` へコピーし（`files` に含め、`prepack`/`pretest` で実行。コピー自体は
gitignore＝ビルド成果物）、プラグインは既定 `wasm:"plain"` でこの同梱 wasm を **`import.meta.url`
相対**で解決する。これによりアプリの cwd や crate チェックアウトに依存せず、
`@ts2vault/vite` を入れるだけ（npm 公開後は `npm install @ts2vault/vite`、現状は
tarball／workspace）で VM が箱出しで動く。モノレポ内では、同梱コピーがまだ無いか、
ビルドの `keyB` で暗号化したモジュールを開けないときに crate のビルド結果を使う
（[security.md](security.md) §5）。同梱の VM とコンパイラが別のリリースのものにならないように、
`@ts2vault/vite` は同じバージョンの `@ts2vault/compiler` だけに依存する。`obfuscated` は配布物では
ない crate/Docker 成果物なので、crate パス（または明示 `wasmPath`）を使う。

## 型定義

公開 3 パッケージは手書きの `.d.ts` を同梱し、`package.json` の各 `exports` を
`{ "types": ..., "import": ... }` 条件付きにして、TypeScript 消費側に本物の型を渡す。宣言は `src`
（`.js`）と 1:1 で手書き保守する（生成物ではない）。境界だけを型付けし、AST/IR/codegen/平坦化
などの内部は露出しない。

- `@ts2vault/compiler`（`.`）→ `types/index.d.ts`:
  `compile(source, opts?)`・`CompileOptions`・`CompileResult`・`CompileError`。言語サブセットの
  アンビエント型 `@ts2vault/compiler/ts2`（`types/ts2.d.ts`）とは別物。
- `@ts2vault/runtime`: `.` → `index.d.ts`（`loadVm`・`VaultModule`・`classifyTrap`・
  `TRAP`/`TRAP_INFO`・`TrapClassification`/`TrapKind`/`Vm`）、`./vue`・`./svelte` → 各バインディング、
  `./react` → `react.d.ts`
  （`useVault`/`useVaultCanvas` と戻り型・`VaultLogic`・`VaultStats`。`react` はオプショナル peer
  なので型は dev 依存の `@types/react` で検査）、`./backends` → `backends/index.d.ts`
  （`createBackend`・`Backend`・`DRAW`・`numberWidth`・`NUMBER_HEIGHT`）、`./canvas` →
  `canvas.d.ts`（互換シム）。
- `@ts2vault/vite`: `.` → `src/index.d.ts`（既定エクスポート `ts2vault(opts?)` が Vite の `Plugin`
  を返す・`Ts2VaultOptions`）、`./client` → `client.d.ts`（`?vault` import の型）。

宣言の検証は各パッケージのテスト（`test/types.test.js`）に置き、一時ディレクトリに現実的な consumer
（`.ts`）と `tsconfig` を書き出して同梱 `tsc --noEmit` で型検査する。わざと誤った呼び出しを
`@ts-expect-error` 付きで並べ、良い使い方が通ること**かつ**誤用が弾かれること（型が `any` に潰れて
いないこと）を同一ランで担保する。

## 開発者体験：構造化コンパイルエラー

Vite プラグインの `load()` は `compile()` を try/catch し、`CompileError` を Rollup/Vite が読む形
（`message`・`id`・`loc.{file,line,column}`・`frame`）へマップして `this.error(obj)` で投げる。これで
**ファイル:行:列＋キャレット付きコードフレーム**がエラーオーバーレイに出て、リンクから該当箇所へ
飛べる。HMR 中のエラーも同じ経路を通る。非 `CompileError` は位置を捏造せず、メッセージとファイル
id だけで surface する。正常な `.ts2` の出力は一切変わらない。

## 開発者体験：実行時トラップのソース位置（M36・M37）

コンパイラは、モジュール本体とは別に**コードのオフセットからソース位置を引く表**（`compile().srcMap`。
`{pc, line, col}` の配列、1-based・`pc` 昇順）を返す。表の有無でモジュールのバイト列は変わらない。
tick がトラップすると、VM は原因の命令のオフセットを `j()` でエクスポートし、ランタイムは
`VaultModule.create()` に渡された表からその位置を引く。各バインディングは、`onTrap` に渡すトラップに
`pc`・`line`・`col` と、そのまま表示できる `frame` を載せる。

Vite プラグインは、この表を `?vault` モジュールの `srcMap` として出力する。

- **開発時**は、各エントリにソース行のテキストも付ける。バインディングは、その行とキャレットを
  `console.error` に表示する。また、プロジェクトのルートから見た `.ts2` のパスを `file` として出力し、
  バインディングはそれを `frame` に入れる。
- **本番ビルド**では、表は空になる。この表があると、ソースから生まれたコードと、デコイやダミー命令を
  見分けられてしまうため（[security.md](security.md) §7）。トラップには名前と `pc` が付くが、行は
  付かず、`frame` は名前だけの 1 行になる。`ts2vault({ srcMap: true })` を指定すると位置が入る。
  ソースの本文は決して入らない。

## パフォーマンス：tick あたりのステップ数（M38）

VM は直前の tick で実行した命令数を数え、`k()` でエクスポートする（`VaultModule.lastTickSteps`）。
決定的でマシンに依存しないので、難読化の各層のコストを比べられる。
`node packages/compiler/bench/steps.mjs` が、プログラムと層ごとに表示する。

ダミー命令や融合した演算は、実行されるたびに時間を使う。そこで weave と融合は、1 tick に 1 回だけ
実行されるコードには元の割合で適用し、n か所から呼ばれる関数では n 分の 1、ループの中・ループから
呼ばれる関数・再帰では **1/8 の割合**にする。ゼロにはしない。まったく入っていないこと自体が手がかりに
なるためである。

数えるのは、ソースに書かれたループである。平坦化はどのプログラムもディスパッチャのループに変えるので、
生成されたコードを見ても区別がつかない。そのため、各命令が最大で何回実行されるか（`runs`）を、平坦化の
処理が渡す。ディスパッチャ自体は低い割合になる。`flatten: false` のビルドでは、直線コードの生成器が同じことを
する。ループは自分が出力したコードから（`loopBodyMask`：後方ジャンプが閉じる区間すべて）、関数が呼ばれる
回数は呼び出しグラフから（`runsPerTick`）求める。

元の割合を適用したコードのバイト数は、ループと同じ割合の場合の 2〜3 倍になる。コードが約 32 KB を
超えそうなモジュールでは、ループの外の割合を、最低でループと同じところまで下げる。64 KB の上限に
近いプログラムも収まるようにするためである。これで難読化がどれだけの量になり、何を代償にするかは
[design/deobf-cost-metric.md](design/deobf-cost-metric.md) で測っている。

## リポジトリ構成

```text
crates/ts2vault-vm/     Rust 製 独自命令セット VM（wasm32 ビルド対象）
packages/compiler/      TS サブセット → 独自バイトコード コンパイラ
packages/runtime/       JS ランタイム（wasm ロード・線形メモリ境界・React フック・描画バックエンド）
packages/vite-plugin/   @ts2vault/vite（.ts2 を暗号化バイトコードへ、VM wasm 配信も自動）
examples/               動作デモ（React / Vue / Svelte）・プレイグラウンド・非ゲームのレシピ
scripts/                クイックスタートと CLI の手順の実行（test:install）・リリースの準備と検査
tools/                  自前 LLVM パスプラグイン + Docker（VM 自体の難読化。任意）
docs/                   ドキュメント
```

## 命令セット概要

32bit 整数のスタックマシン。命令は 1 バイトのオペコードと、必要ならそれに続くオペランドからなる。
全オペコード・エンコード・レイアウトは [bytecode.md](bytecode.md) が規範。要点:

- 値は i32 のみ。入出力は globals（状態スロット）経由、スタックは VM 内部に閉じる。
- 物理オペコードは `layout_seed` でビルドごとに多態化され、論理スロットとは別物。
- 算術は wrapping（`MUL` は 32bit＝`Math.imul`、シフトは `& 31`）。`DIV`/`MOD` は 0 除数で trap。
- ユーザー関数は本物のコールフレーム（`CALL`/`RET`/`LOADL`/`STOREL`）。出力は `EMIT`（VM は中身を
  解釈しない構造化チャネル）。
