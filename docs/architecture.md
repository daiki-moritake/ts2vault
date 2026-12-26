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
               │ (VM wasm: LLVM IR→難読化) │   │   独自命令セットVM     │
               └─────────────────────────┘   └──────────────────────┘
```

- **compiler**（`packages/compiler/`）: TypeScript Compiler API で `.ts2` の AST を解析し、独自
  バイトコードへ変換。サブセット外は `CompileError`（行・列・キャレット付き）。出力はピープホール
  最適化・制御フロー平坦化・各種難読化を経て暗号化され `.b2v` に埋め込まれる。
- **runtime**（`packages/runtime/`）: wasm のロード、線形メモリ境界の管理、trap 分類、フレーム
  ワーク連携（React フック）、描画バックエンド。
- **ts2vault-vm**（`crates/ts2vault-vm/`）: Rust 製の独自命令セット VM（wasm32 ビルド対象）。

## 防御の概要（詳細は security.md）

解析者には 2 段階の壁がある。

1. **wasm バイナリの壁** — `.wasm` を逆コンパイルしても見えるのは汎用 VM インタプリタだけ。
   ロジックそのものは命令列として現れない。インタプリタのディスパッチも難読化してある。
2. **独自命令セットの壁** — ロジックは暗号化された独自バイトコードとして線形メモリに展開され、
   自作 VM だけが解釈できる。命令エンコードは非公開で、制御フローは平坦化、データ（定数）と演算も
   難読化される。

難読化は**バイトコード段**（コンパイラ側・ロジックの流れとデータを隠す）と **LLVM IR 段**
（VM インタプリタ実装そのものを隠す）の二層。両者は独立の seed で駆動し、効果は積層する。各層
（制御フロー平坦化・不透明述語・デコイ・命令置換 MBA・定数マスク/分割・ダミー織り込み・分割鍵・
nonce・改ざん検知）の設計と脅威モデルは [security.md](security.md) を参照。

> 難読化は静的解析のコストを上げるものであり、不可能化ではない。動的トレースは依然可能。
> obfuscated wasm は非難読版との挙動一致を実 wasm E2E で検証している（意味等価の担保）。

## 境界（JS ⇄ Wasm）

- 意味のある関数名・JSON は**使わない**。エクスポートは `a()`, `b()`, `c()` 相当の最小 ABI のみ。
- データの受け渡しは**線形メモリ上の生バイト配列**だけ。外からは「謎の数値配列がやり取りされて
  画面が変わる」ようにしか見えない。
- 線形メモリに見えるのは `num_globals` 個の i32（state 領域）のみ。構造体名・フィールド名は存在
  しない（[bytecode.md](bytecode.md)）。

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
pull 型 `getStats()`（`{ ticks, traps, lastTrap, fps }`）で提供する。fps は rAF 間隔の指数移動
平均を ref に持ち、`getStats()` は呼ばれたときだけ ref を読むので、canvas フックの「毎フレーム
再描画しない」設計を崩さない。rAF ループと `tick()` を try/catch で包み、VM trap ではない JS 例外
（メモリ detach・描画失敗など）はループを止めて `error`/`onError` に出す。描画バックエンドは
`createBackend` が WebGPU→WebGL→2D のフォールバックを `onBackendFallback({from,to,error})` で通知する。

## 品質保証と CI

難読化を層ごとに積み上げるほど、「意味は保ったまま形だけ変える」不変条件を機械的に検証し続ける
ことが実用品質の肝になる。

- **差分ファジングの CI 常設化。** ランダムな in-subset プログラムを生成し、コンパイラと一切コード
  を共有しない参照解釈器（`fuzz/reference.js`）と実 wasm VM を tick ごとに state/trap/draw で照合
  する（両コード生成・全 `flattenChunk`、trap 後はホストの `recover` と同じく VM を作り直して継続）。
  push ごとに回る専用ジョブ（`test`/`browser` と並列）で、`FUZZ_START` を GitHub のラン番号由来に
  して **seed 窓をローテーション**し、累積カバレッジを稼ぐ。ミスマッチ時は再現 seed を出力する。
- **ビルドの決定性。** 全難読化層は seed 駆動でアンビエントな乱数を使わない。同一 source に同一
  seed（`seed`・`layoutSeed`・`flattenSeed`・`flattenChunk`・`keyB`・`nonce`）を与えれば
  `compile()` は**バイト完全一致**の module を返す（再現ビルドの土台）。テストは、難読化の全層に
  触れるプログラムをピン留め seed で 2 回コンパイルしてバイト一致を確認し、かつ各 seed を 1 つ
  動かすと必ずバイトが変わる（固定出力ではなく入力の関数である）ことも確認する。
- **シュリンク検知。** 生成が happy path だけに縮むのを防ぐため、観測した trap を種別集計
  （`trapCounts`）し、`div-by-zero`・`bad-global` 等が十分な回数発火し続けることを下限アサートする。
  CI の sweep でも `FUZZ_MIN_OK` で「比較 tick の過半が完走」する下限ゲートをかける。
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
（[security.md](security.md) §5）。`obfuscated` は配布物ではない crate/Docker 成果物なので crate
パス（または明示 `wasmPath`）を使う。

## 型定義

公開 3 パッケージは手書きの `.d.ts` を同梱し、`package.json` の各 `exports` を
`{ "types": ..., "import": ... }` 条件付きにして、TypeScript 消費側に本物の型を渡す。宣言は `src`
（`.js`）と 1:1 で手書き保守する（生成物ではない）。境界だけを型付けし、AST/IR/codegen/平坦化
などの内部は露出しない。

- `@ts2vault/compiler`（`.`）→ `types/index.d.ts`:
  `compile(source, opts?)`・`CompileOptions`・`CompileResult`・`CompileError`。言語サブセットの
  アンビエント型 `@ts2vault/compiler/ts2`（`types/ts2.d.ts`）とは別物。
- `@ts2vault/runtime`: `.` → `index.d.ts`（`loadVm`・`VaultModule`・`classifyTrap`・
  `TRAP`/`TRAP_INFO`・`TrapClassification`/`TrapKind`/`Vm`）、`./react` → `react.d.ts`
  （`useVault`/`useVaultCanvas` と戻り型・`VaultLogic`・`VaultStats`。`react` はオプショナル peer
  なので型は dev 依存の `@types/react` で検査）、`./backends` → `backends/index.d.ts`
  （`createBackend`・`Backend`・`DRAW`・`numberWidth`・`NUMBER_HEIGHT`）、`./canvas` →
  `canvas.d.ts`（互換シム）。
- `@ts2vault/vite`（`.`）→ `src/index.d.ts`: 既定エクスポート `ts2vault(opts?)` が Vite の `Plugin`
  を返す・`Ts2VaultOptions`。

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

## 開発者体験：実行時トラップのソース位置（M36）

コンパイラは **pc→ソース位置表**（`compile().srcMap` の `{pc, line, col}` 配列、1-based・pc 昇順）を
モジュール本体とは別に返す。`{src}` マーカーを peephole 前に実命令へ畳み込むため、**srcMap の有無で
モジュールのバイト列は完全に同一**（ソース位置はバイトコードにも wasm にも一切入らない）。VM は
トラップ時の faulting pc を `j()` でエクスポートし、ランタイムは `VaultModule.create()` に渡された
srcMap を upper-bound 二分探索して `lastTrapPc`／`lastTrapPos{line,col}`／`lastTrapLine` を立てる。
React フックは `onTrap`／`getStats().lastTrap` にこの位置（`pc`・`line`・`col`・`src`）を載せるので、
**どの `.ts2` の行で実行時トラップしたか**がアプリ変更ゼロで分かる（M35 のコンパイル時エラー位置の
実行時版）。プラグインは srcMap を `?vault` 仮想モジュールの別 export として出力する。

## 開発者体験：トラップのソースフレーム表示（M37）

M36 の行・桁を**開発者が読める形**にする層。Vite プラグインは **dev（`command !== "build"`）のときだけ**
srcMap の各エントリに該当ソース行のテキスト（`text`）を添付する。**本番ビルドでは一切テキストを
載せない**ので、M36 の「行＋桁のみ・ソース非送出」決定とバイト不変性は厳守される。ランタイムの
`formatTrapFrame(name, pos, {file})` は、トラップ名のヘッダ・`at file:line:col`・（`pos.text` がある
dev 時のみ）**ソース行＋キャレット**のコードフレームを 1 本の文字列に組む純関数。React フックは
`onTrap`／`getStats().lastTrap` に `frame`（整形済み文字列）と `srcText` を足し、**dev 時は自動で
`console.error` にフレームを出す**（M35 のコンパイルエラーオーバーレイに対応する実行時体験）。本番では
`text` が無いため何も出力されず、`frame` はヘッダと `at …` のみ（ソース本文は決して出ない）。

## パフォーマンス：計測と最適化（M38）

**計測基盤。** VM は直前 tick が実行したインタプリタ・ステップ数（ハンドラ・ディスパッチ回数）を内部で数え、
追加 export `k()` で公開する（M36 の `j()` と同じ要領で、export を足すだけ・VERSION 不変）。ランタイムは
`VaultModule.lastTickSteps` として surface する（`j()` 同様 optional・guard 付きで、M38 以前の VM では 0）。
ステップ数は**決定的でプラットフォーム非依存**なので、難読化各層の実コストを数値で比較できる。計測ベンチ
`packages/compiler/bench/steps.mjs`（dev ツール・非出荷）が代表プログラム × 各設定（flatten/weave の ON/OFF）
で tick あたりの平均ステップ数を表にする。

**最適化：ホットループの weave 抑制。** 計測で、M33 のダミー演算織り込みが**ループ本体**に入ると反復ごとに
効いてホットループのステップ数を大きく押し上げる（タイトループで +2400〜2800 steps/tick）と分かった。M38 は
weave パス（assembler Pass -3）に**ループ本体検出**（`loopBodyMask`：後方ジャンプが閉じる `[ラベル定義..ジャンプ]`
区間の和集合。flatten 後も後方 goto なので同じく機能）を足し、ループ本体では weave 確率を `rate/8`
（`LOOP_WEAVE_DIVISOR`）に割る。ループ本体も **weave ゼロにはしない**（完全に無織りだと「ここには filler が無い」
という静的な手掛かりになる）。結果、難読化の「全命令が生きている前提を崩す」効果はモジュール全体で維持したまま、
ホットループの weave コストが約 8 割減る。ダミー演算は正味ゼロなので**出力値は不変**（既存の byte-determinism と
差分ファジングが担保）。

## リポジトリ構成

```text
crates/ts2vault-vm/     Rust 製 独自命令セット VM（wasm32 ビルド対象）
packages/compiler/      TS サブセット → 独自バイトコード コンパイラ
packages/runtime/       JS ランタイム（wasm ロード・線形メモリ境界・React フック・描画バックエンド）
packages/vite-plugin/   @ts2vault/vite（.ts2 を暗号化バイトコードへ、VM wasm 配信も自動）
examples/demo-react/    Vite + React 動作デモ（汎用基盤のゲーム応用例）
tools/                  自前 LLVM パスプラグイン + Docker（インタプリタ IR 難読化）
docs/                   ドキュメント
```

## 命令セット概要

16bit ワード単位のスタックマシン。全オペコード・エンコード・レイアウトは [bytecode.md](bytecode.md)
が規範。要点:

- 値は i32 のみ。入出力は globals（状態スロット）経由、スタックは VM 内部に閉じる。
- 物理オペコードは `layout_seed` でビルドごとに多態化され、論理スロットとは別物。
- 算術は wrapping（`MUL` は 32bit＝`Math.imul`、シフトは `& 31`）。`DIV`/`MOD` は 0 除数で trap。
- ユーザー関数は本物のコールフレーム（`CALL`/`RET`/`LOADL`/`STOREL`）。出力は `EMIT`（VM は中身を
  解釈しない構造化チャネル）。
