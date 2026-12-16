# ts2vault — アーキテクチャ

React 製ゲームの **ロジック・状態** を TypeScript サブセットで書くだけで、
独自バイトコード + 自作 VM（Wasm 化）に閉じ込め、リバースエンジニアリングを
極限まで困難にするビルド基盤 + ランタイム。

## 役割分担

| 層 | 担当 | 保護方針 |
|---|---|---|
| **View** | React（薄い。将来は `<canvas>` 1枚） | 露出前提・守らない |
| **Brain** | ゲームロジック・状態・計算 | 独自 VM に閉じ込めて完全隠蔽 |

「React を Wasm 化する」のではなく、React を薄い描画層に追いやり、
頭脳をすべて独自 VM に移すことで、DOM 露出問題とロジック露出問題を分離する。

## パイプライン

```
 開発時                ビルド時                        実行時
┌──────────┐   ┌─────────────────────────┐   ┌──────────────────────┐
│ *.ts2    │──▶│ compiler (TS Compiler    │   │ React UI (薄い)       │
│ (TSサブ  │   │   API で AST 解析)        │   │   │  ▲                │
│  セット) │   │   ↓                       │   │   ▼  │ 生バイト配列    │
└──────────┘   │ 独自バイトコード生成       │   │ runtime (線形メモリ) │
               │   ↓                       │   │   │  ▲                │
               │ 暗号化して .b2v に埋込     │──▶│   ▼  │                │
               │                           │   │ ts2vault-vm (.wasm)  │
               │ (将来: LLVM IR→OLLVM層)   │   │   独自命令セットVM     │
               └─────────────────────────┘   └──────────────────────┘
```

## 二重解読の壁（防御の肝）

解析者は 2 段階の解読を強いられる：

1. **Wasm バイナリの壁** — `.wasm` を Ghidra 等で逆コンパイルしても、見えるのは
   「独自 VM インタプリタ」だけ。ゲームロジックそのものは命令列として現れない。
   さらにディスパッチを難読化している（下記）。
2. **独自命令セットの壁** — ロジックは暗号化された独自バイトコードとして線形メモリに
   展開され、自作 VM が解釈して実行する。命令エンコードは公開されないため、
   解析者はまず命令セットを復元しなければならない。さらにバイトコードの制御フローを
   平坦化している（下記）。

これは Denuvo / TrustSig の VM 保護（virtualization）と同じ原理。

### バイトコードの制御フロー平坦化（M3）

命令セットを復元できても、プログラムが素直な直線＋分岐なら流れを追える。これを避けるため、
コンパイラが各プログラムを**基本ブロックの CFG に落とし、ディスパッチャループ + 状態変数**
へ変換する（OLLVM の control-flow flattening をバイトコード段で実施）。

- 新しい VM 命令は不要。状態 ID を**オペランドスタックの最下段に常駐**させ、各ブロックは
  その上でスタック均衡を保つ。ブロック末尾で次状態を push しディスパッチャへ戻る。
- ブロックの**公開 ID は `flattenSeed` でシャッフル**。ID 定数は元の順序を漏らさない。
- LLVM を通らない純粋なデータ変換なので、最適化で戻されることがない（完全に制御下）。
- 既定で有効。`compile(src, { flatten:false })` で直線コードに（デバッグ用）。

**ディスパッチと実行コスト（M21）**: 初期実装のディスパッチャは `state == id` を先頭から
順に試す線形の連鎖で、しかも 1 文 = 1 ブロックだったため、1 回の遷移が O(ブロック数)、
直線 N 文の実行が O(N²) になり、平坦化版は直線コードの 5〜9 倍の命令を使い、大きな tick は
`STEP_LIMIT` に迫っていた。M21 で 2 点改善した（VM 命令追加なし・v5 のまま）。

- **ディスパッチャを二分探索に**。アーム（デコイ込み）の ID を並べ、内部ノードで
  `state < pivot` を分けて各半分の部分木へ送る（1 遷移あたり O(log n)）。pivot の位置と
  どちらの半分を先に並べるかは seed でランダムなので、レイアウトは依然 seed ごとに変わる。
  葉は従来どおり `state == id` を厳密に確認するので、どのアームの ID でもない（＝改ざんされた）
  状態はこれまで通り未一致の経路（HALT／return 0）に落ちる。
- **直線の連鎖をマージ**。前任者がただ 1 つで、その末尾が素の `goto` であるブロックを
  取り込み、1 ブロックを最大 `flattenChunk`（既定 3）文まで伸ばす。断片は短いままなので、
  順序の復元には依然ステートマシンを追う必要がある。`flattenChunk: 1` で従来の 1 文 =
  1 ブロックに戻せる（難読化と実行コストのつまみ）。ループヘッダや複数から到達される
  分岐先は合流点なのでマージされない。

結果（Breakout デモ、同一 seed）: 1 tick の実時間は平坦化で約 625µs → 約 128µs（直線は
約 34µs）。合成した直線 64 文ループでは 1 反復あたり chunk1 ≈ 2475 → chunk3 ≈ 1135 命令。
挙動は差分ファジング（`flattenChunk` を seed ごとに 1〜6 で変えて 8000 seed）で ref==VM。

**ピープホール最適化（M22）**: 脱糖は「簡単のため」に冗長な命令を撒く——`emitBool` は
比較のように既に `0`/`1` の値にも正規化の `NOT;NOT` を必ず付け、`~x` は `NEG` + `SUB 1`、
`abs`・分岐フリー `?:`・境界チェックは定数列を生む。この冗長を掃除して毎 tick の実行命令数
（＝ `STEP_LIMIT` の余裕）を削る、命令列への後処理パス（`codegen.js` の `peephole`、VM 命令
追加なし・v5 のまま）。

- **定数畳み込み** `PUSHI a; PUSHI b; OP → PUSHI fold(a,b)`。`fold` は VM（`vm.rs`）の i32
  意味論に厳密一致させる（全演算 wrapping・`MUL` は 32bit＝`Math.imul`・シフトは `& 31`）。
  **`/0`・`%0` は畳まない**ので、定数の 0 除算はこれまで通り実行時に trap する（値に化けない）。
  単項 `NEG`/`NOT` も同様に畳む。
- **冗長な正規化の除去** 比較や `NOT` の直後の `NOT;NOT` は no-op なので落とす。素のロードの
  直後の `NOT;NOT` は本物の 0/1 正規化なので**残す**。
- **右恒等の簡約** `x+0`・`x-0`・`x*1`・`x/1`・`x|0`・`x^0`・`x&-1`・`x<<0` などを `x` に。
- **到達不能命令の除去** 無条件分岐・`RET`・`HALT` の直後から次のラベルまでの命令を落とす。

すべて**値保存・スタック中立・ラベル越え禁止**（ジャンプ先の境界を壊さない）。重要なのは
適用範囲で、**意味のあるコード——直線コードの命令列と、平坦化の実ブロックの本体——だけ**に
かけ、フラッテナのデコイアーム（実計算に見せかけた自己完結列）や二分探索ディスパッチャには
一切触れない。したがって制御フロー難読化は M21 のまま保たれる。結果（Breakout デモ、静的
命令数）: 直線 649 → 581、平坦化(chunk3) 1834 → 1768。`&&`/`?:` の密なループでは毎反復の
実行ステップが約 212 → 182（約 14% 減。同じ tick 予算で 4716 → 5494 反復完走）。挙動は
差分ファジングで ref==VM を再確認。

### インタプリタのディスパッチ難読化（M3）

素朴な `match opcode { ... }` は wasm では命令キーの `br_table`（きれいな
ジャンプテーブル）に落ち、「どの分岐がどの命令か」が静的に読める。これを避けるため：

- 各命令ハンドラを独立関数にし、**実行時に構築した関数ポインタテーブル経由の
  `call_indirect`** でディスパッチする。
- テーブルの並びは `layout_seed` から導く**実行時の順列**（`OpLayout::dispatch`）。
  実行時データ依存なので LLVM は定数畳み込み／devirtualize できず、`br_table` に
  戻らない。逆コンパイラにはランタイム構築テーブルへの間接呼び出ししか見えず、
  テーブル位置と命令の対応はビルドごとに変わる。

Rust ソースレベルの制御フロー平坦化は LLVM 最適化で戻されるため採用していない。
インタプリタ自体の本格的な平坦化・不透明述語は **LLVM IR 段階**で行う（下記）。

### インタプリタの IR 段階難読化（自前 LLVM パスプラグイン・M3）

これがこのツールの核心的な優位性。既存の OLLVM フォークに依存せず、**自前の
LLVM New-PassManager プラグイン**（`tools/obfuscator-pass/`・C++）を書き、rustc が
VM crate を wasm へコンパイルする過程の LLVM IR に 3 つのパスを挿す。他人の
難読化器を使わないので、アルゴリズムとビルドを完全に掌握できる。

- **制御フロー平坦化**（`Flattening.cpp`）— 関数の CFG を単一のディスパッチャ
  ループ（状態変数に対する `switch`）へ変換。各基本ブロックは「次状態を書いて
  ディスパッチャへ戻る」だけになり、逆コンパイルしても元の制御構造が星形に
  潰れて読めない。PHI はスタックスロットへ降格してから書き換える。
- **偽制御フロー**（`BogusControlFlow.cpp`）— 各ブロックを**不透明述語**
  （実行時は常に真だが静的には畳めない：未知の `x` に対し `x*(x+1)` は常に偶数）
  で分岐させ、偽側に複製ブロックを置く。実行経路は不変だが、復元 CFG に
  到達しない分岐とブロックが増える。
- **命令置換**（`SubstituteInstr.cpp`）— `a+b → a-(-b)`、`a^b → (a|b)&~(a&b)`、
  De Morgan 等の恒等変形で算術・論理命令を等価だが読みにくい列に置換。

rustc(nightly) の `-Zllvm-plugins=<plugin.so> -Cpasses=…` でロードする。プラグインを
ビルドする LLVM と rustc の LLVM は**メジャー.マイナー一致が必須**（プラグイン
ABI がバージョン非互換のため）。現行は LLVM 23.1.x。macOS arm64 向け公式プリ
ビルドが無いため、再現性のある **Docker（Linux ARM64）toolchain**
（`tools/docker/`）で LLVM 23.1.7 プリビルドと一致 nightly を固定し、両者の
LLVM バージョン一致をビルド時にアサートする。

バイトコード段の平坦化（コンパイラ側・前述）が**ロジックの流れ**を隠すのに対し、
この IR 段の難読化は**インタプリタ実装そのもの**を隠す。二つは独立で、別々の
seed で駆動し、効果は積層する。

**限界（正直な前提）**: いずれも静的解析のコストを上げるもので、動的トレースは
依然可能。難読化は「解析コストを上げる」もので不可能化ではない。obfuscated
wasm は既存の実 wasm E2E スイートで非難読版と挙動一致を検証する（意味等価の担保）。

## 境界（JS ⇄ Wasm）

- 意味のある関数名（`calculateDamage` 等）・JSON は**使わない**。
- エクスポートは `a()`, `b()`, `c()` 相当の最小 ABI のみ。
- データの受け渡しは**線形メモリ上の生バイト配列**だけ。
  外からは「謎の数値配列がやり取りされて画面が変わる」ようにしか見えない。

## ランタイムの堅牢性・観測性（M23）

VM 変更なし・ランタイム（`packages/runtime/`）のみの本番向け整備。tick が返す trap 名を
`classifyTrap(name)` が `{ kind, recoverable, message }` に分類する。`recoverable` は
`recover()`（同じバイト列から VM を作り直し、状態をゼロから再シード）で復帰が見込めるか：

- **recoverable=true（論理 trap）**: `step-limit`・`div-by-zero`・`bad-global`・
  `draw-overflow`・`call-overflow`・`stack-*`。1 tick の走り過ぎ/不正アクセスなので、
  クリーンな状態から作り直せば続行できる。
- **recoverable=false（モジュール破損・非互換）**: `bad-magic`・`bad-version`・
  `truncated`・`bad-const`・`bad-digest`、および `bad-jump`・`unknown-opcode`・`bad-frame`。
  同じバイト列を作り直しても同じ失敗になる（コンパイラ/鍵/seed が不整合、または
  バイトコードが壊れている）。

観測性は両 React フックの `onTrap(info)`/`onError(err)` コールバックと、**再レンダーを
起こさない** pull 型 `getStats()`（`{ ticks, traps, lastTrap, fps }`）で提供する。fps は
rAF 間隔の指数移動平均を ref に持ち、`getStats()` は呼ばれたときだけ ref を読むので、
canvas フックの「毎フレーム React を再描画しない」という設計を崩さない。堅牢化として、
rAF ループと `useVault.tick` の `tick()` を try/catch で包み、VM trap ではない JS 例外
（メモリ detach・バックエンドの描画失敗など）はループを止めて `error`/`onError` に出す。
描画バックエンドは `createBackend` が WebGPU→WebGL→2D のフォールバックを
`onBackendFallback({from,to,error})` で通知する。

## 配布（M24）

`@ts2vault/vite` は plain VM wasm を**パッケージに同梱**して配る。pack 時に
`scripts/copy-wasm.mjs` が crate のビルド出力（`crates/.../release/ts2vault_vm.wasm`）を
パッケージの `wasm/` へコピーし（`files` に含め、`prepack`/`pretest` で実行。コピー自体は
gitignore＝ビルド成果物）、プラグインは既定 `wasm:"plain"` でこの同梱 wasm を
**`import.meta.url` 相対**で解決する。これによりアプリの cwd や crate チェックアウトに
依存せず、`npm install @ts2vault/vite` だけで VM が箱出しで動く。モノレポ内で同梱コピーが
まだ無いときだけ crate パスへフォールバックする。`obfuscated` は配布物ではない crate/Docker
成果物なので crate パス（または明示 `wasmPath`）を使う。

## 型定義（M25）

公開 3 パッケージは手書きの `.d.ts` を同梱し、`package.json` の各 `exports` を
`{ "types": ..., "import": ... }` 条件付きにして、TypeScript 消費側に本物の型を渡す
（従来は JSDoc のみで、import すると `any` だった）。宣言は `src`（`.js`）と 1:1 で
手書き保守する——生成物ではない。境界だけを型付けし、AST/IR/codegen/平坦化などの内部は
露出しない。

- `@ts2vault/compiler`（`.`）→ `types/index.d.ts`:
  `compile(source, opts?)`・`CompileOptions`・`CompileResult`・`CompileError`。
  言語サブセットのアンビエント型 `@ts2vault/compiler/ts2`（`types/ts2.d.ts`）とは別物。
- `@ts2vault/runtime`:
  `.` → `index.d.ts`（`loadVm`・`VaultModule`・`classifyTrap`・`TRAP`/`TRAP_INFO`・
  `TrapClassification`/`TrapKind`/`Vm`）、
  `./react` → `react.d.ts`（`useVault`/`useVaultCanvas` と戻り型・`VaultLogic`・`VaultStats`。
  `react` はオプショナル peer なので型は dev 依存の `@types/react` で検査）、
  `./backends` → `backends/index.d.ts`（`createBackend`・`Backend`・`DRAW`・`numberWidth`・
  `NUMBER_HEIGHT`）、`./canvas` → `canvas.d.ts`（互換シム）。
- `@ts2vault/vite`（`.`）→ `src/index.d.ts`:
  既定エクスポート `ts2vault(opts?)` が Vite の `Plugin` を返す・`Ts2VaultOptions`。

**宣言の検証**は各パッケージのテストに置いた（`test/types.test.js`）。一時ディレクトリに
現実的な consumer（`.ts`）と `tsconfig` を書き出し、パッケージ同梱の `tsc --noEmit` で型検査する。
consumer にはわざと誤った呼び出しを `@ts-expect-error` 付きで並べてあり、良い使い方が通ること
**かつ** 誤用が弾かれること（＝型が `any` に潰れていないこと。潰れていれば期待したエラーが
出ず、未使用の `@ts-expect-error` で tsc が落ちる）を同一ランで担保する。`react`/`vite` は
実型（`@types/react`・`vite`）へ解決して検査するので、フック・プラグインの署名も本物を見る。

## リポジトリ構成

```
crates/ts2vault-vm/     Rust 製 独自命令セット VM（wasm32 ビルド対象）
packages/compiler/      TSサブセット → 独自バイトコード コンパイラ
packages/runtime/       JS ランタイム（Wasm ロード・線形メモリ境界・React フック）
examples/demo-react/    動作確認用デモ
docs/                   設計ドキュメント
```

## 命令セット（v0: スタックマシン）

16bit ワード単位のスタックマシン。詳細は `docs/bytecode.md`。
v0 は「動く最小核」。将来の拡張:
- 命令オペコードのビルドごとランダム化（多態化）
- LLVM IR → OLLVM で VM インタプリタ自体を難読化
- ハンドラディスパッチのテーブル間接化・制御フロー平坦化

## ロードマップ

- [x] M1: 独自 VM（スタックマシン）が wasm32 でビルド・実行できる
- [x] M1: 線形メモリ境界で state を read/write できる
- [x] M1: 暗号化バイトコードを VM がロード・復号・実行できる
- [x] M1: 最小コンパイラ（式→バイトコード）
- [x] M1: React デモで HP/ダメージが動く
- [x] M2: オペコードのビルドごとランダム化（多態化）
      — `layout_seed` から順列を導出し、物理バイト⇔論理オペコードを対応。
      コンパイラ(`deriveLayout`)と VM(`OpLayout::derive`)がバイト一致。
      7 seed × 全命令種で JS↔Rust パリティを E2E 検証済み。
- [x] M2: 前段を TypeScript Compiler API に差し替え
      — 本物の TS サブセット（`let x: i32;` + `tick()`）を AST 解析。
      サブセット外（any/union/float/`&&`/未宣言）はビルドエラー。
      IR は従来と同一なので codegen/assembler は不変。
- [x] M3: `<canvas>` 描画ドライバ
      — 汎用 `EMIT` 命令 + draw バッファ。`clear/rect/number` 組み込みで
      tick が描画コマンドを emit し、JS ドライバが canvas に描く。数字は
      内蔵 3×5 ビットマップフォント。DOM にはゲーム内容が一切出ない。
- [x] M3: インタプリタのディスパッチ難読化（実行時順列の間接ディスパッチ）
      — `match`→`br_table` を、実行時構築の関数ポインタテーブル経由
      `call_indirect` に置換。並びは seed 依存。wasm に element/table
      セクションが出て br_table が消えることを確認済み。
- [x] M3: バイトコードの制御フロー平坦化（コンパイラ側・VM 変更不要）
      — CFG をディスパッチャループ+状態変数へ。ブロック ID/配置は seed で
      シャッフル。平坦/直線で挙動一致を実 wasm で検証（demo で約 2 倍に増加）。
- [x] M3: 言語機能拡充（`&&` `||` `!`・`while`・複合代入）— VM 命令追加なし。
      式が純粋なので `&&`/`||` は分岐のない整数演算に脱糖（短絡と観測同値・
      平坦化のブロック不変条件を保つ）。`while` は CFG の後退辺として平坦化に
      吸収。無限ループは STEP_LIMIT で trap。平坦/直線で挙動一致を実 wasm 検証。
      **注（M16 で修正）**: M6 でユーザー関数呼び出しが式に入り、除算や配列読み出しも
      trap しうるため、「短絡と観測同値」は成り立たなくなっていた。M16 で、右辺が
      trap しうる・副作用を持つ場合だけ、式の内側に閉じたジャンプによる本物の短絡に
      切り替えた。両経路は合流点で同じスタック深さになるので、平坦化のブロック
      不変条件（1 つの式は 1 つのスタック均衡値）は保たれる。
      **検証（M17・差分ファジング）**: コンパイラと一切コードを共有しない参照
      インタプリタ（`packages/compiler/fuzz/reference.js`、TS AST を TS の評価規則で
      そのまま実行）を書き、ランダムな部分集合内プログラム（`generate.js`）を生成して
      参照と実 VM を tick 単位で状態・trap・描画まで突き合わせる（`run.mjs`、両コード
      生成）。これで M16 の修正を裏取りし、さらに要素代入 `a[動的添字] = 値` で値が
      trap しうるとき添字の境界チェックが後回しになる 1 件を発見・修正した（添字を先に
      temp へ計算）。固定 seed の縮小版を runtime e2e に常駐させ、回帰を防ぐ。
      **M20（ファジングの深さ）**: trap の内訳を測ると、状態の nudge なしでは生成
      プログラムの約 8 割が tick 0 で trap（ほぼ全部が 0 除算と範囲外添字）し、一度も
      最後まで走らなかった。nudge で復帰させる実際の差分テストでも、完走して比較された
      tick は約 32%（M19 の掃引）。残りは「両方が tick の入口で同じように trap した」
      ことしか確かめず、状態の推移と描画は比較されない。そこで
      プログラムごとに **safe / risky** を分けた（約 3 割が risky）。safe は除数を必ず
      奇数（`| 1`）、添字を必ず範囲内にするので全 tick を完走する。それでも `(x | 1)` の
      除数やマスク付き添字は `mayTrapOrEffect` のままなので、遅延 `?:`・本物の短絡の
      下ろし方は毎 tick 実行される。risky は従来どおり trap と復帰を担う。あわせて
      整数リテラルと状態の nudge に i32 の端（INT_MIN/INT_MAX・`0xFFFFFFFF`・シフト量
      31〜33）を混ぜた。完走 tick の割合は約 32% → 約 79%（8000 seed・約 238 万 tick
      で ref==VM）。CI の縮小版は「比較 tick の過半が完走」を検査し、深さの後退を検出
      する（同じ縮小版で旧ジェネレータは 28.9% で落ち、新は 76.7%）。
      深く走るようになって、VM の 1 tick あたり描画上限（`DRAW_CAP` = 65,536 語）に
      届くプログラムが現れ、参照インタプリタがそれを持たないことが分かった。ステップ
      上限（命令数と文数で数え方が違い一致しえない）と違い、描画語数はソースから正確に
      数えられるので、参照側に同じ上限を実装し、VM が**同じ描画呼び出しで** trap する
      ことまで突き合わせる。
- [x] M3: LLVM IR 段階のインタプリタ難読化（**自前** LLVM パスプラグイン）
      — OLLVM フォーク非依存。`tools/obfuscator-pass/` に制御フロー平坦化・
      偽制御フロー（不透明述語）・命令置換の 3 パスを C++ で自作。rustc nightly の
      `-Zllvm-plugins` でロードし VM crate の IR に適用。LLVM 23.1.x を Docker
      （Linux ARM64）で固定し rustc の LLVM とバージョン一致をアサート。
      obfuscated wasm は実 wasm E2E で非難読版と挙動一致を検証。
- [x] M4: 差し替え可能な描画バックエンド層 — 全バックエンド共通 IF
      （`resize`/`render`/`destroy`/`name`）と共有ジオメトリ（`geometry.js`）。
      `createBackend(canvas, {prefer})` が最適を選択。WebGL2 は単位矩形を
      per-instance（x,y,w,h,rgba）で 1 回の `drawArraysInstanced`。VM は draw
      コマンドの意味を解釈せず、どのバックエンドでもバイトコード無変更。
- [x] M5: WebGPU バックエンド — WebGL と同型のインスタンシングを WGSL で。
      非同期初期化（`requestAdapter`/`requestDevice`）のため静的 async
      `WebGPUBackend.create(canvas)` ファクトリ。`backend:"auto"` は
      WebGPU→WebGL2→2D の 3 段フォールバック（各段の失敗で次段へ）。
      React フックは `await createBackend(...)`＋アンマウント安全（解決が
      アンマウント後なら `destroy()` して破棄）。headless Chromium は WebGPU 無効
      のため E2E では `auto`→`webgl` に落ちることを確認（フォールバック経路の検証）。
- [x] M6: ユーザー定義関数（本物のコールフレーム）+ ローカル変数 + for + return
      — VM に `call_stack: Vec<Frame{ret_pc, ret_fp}>` と `fp`（フレームベース）を
      追加し、命令 `LOADL`/`STOREL`（`stack[fp+idx]`）・`CALL addr,nargs,nlocals`・
      `RET` を末尾スロットに追加（NUM_OPS 28→32、header v4）。既存スロットは不変
      なので多態化・ダイジェストは互換。関数は引数・ローカルをオペランドスタック上の
      フレームに持ち、`CALL` が実引数の上にローカル枠を 0 で確保してフレームを積み、
      `RET` が戻り値 1 個を運んでフレームを畳む。再帰は `CALL_CAP` で上限（超過は
      `call-overflow` trap）。コンパイラはローカルをフレームスロットに割当（同名
      グローバルをシャドウ）、`for` は `while` へ脱糖、関数は 1 つずつ独立に平坦化
      （フレームはディスパッチャ状態 ID の下に置かれるので `LOADL`/`STOREL` と平坦化は
      両立）。`tick()` 本体のローカルは `CALL` を持たないのでエントリで 0 予約。
      平坦/直線・実 wasm・実ブラウザ（難読化バンドル）で挙動一致を検証。
      **M18（ブロックスコープ）**: 名前解決を関数全体で 1 つの表から**ブロックの
      スタック**に変更（フロントエンドのみ。IR・VM は不変）。宣言ごとに新しいフレーム
      スロットを払い出し（再利用しない）、内側の同名宣言はそのブロックの間だけ外側を
      隠す。各ブロックは入る時点で `let`/`const` 名を先読みして「未宣言（TDZ）」として
      登録し、宣言前の参照をビルドエラーにする。名前のない内部スロット（switch の
      判別値・for-of の添字・要素代入の添字 temp）は名前表を通らない。switch は
      case 途中の `break` を受けるため、if/else 連鎖を `breakable` IR ノード（ループ
      スタックに `breakOnly` の脱出先を積むだけ。`continue` は素通りして外側ループへ）で
      包む。直線・平坦化の両コード生成で同じ脱出先表を使うので、平坦化の不変条件は
      変わらない。差分ファジングはスコープ・関数・switch 形まで対象を広げ、trap 後は
      ホストの `recover` と同じく VM を作り直して比較を続ける（`fuzz/differential.js`）。
      **M19**: `tick()` はエントリでコールフレームを持たない（`CALL` で入らない）ため、
      その中の `return;` は `RET` ではなく `HALT`（IR `halt`）に下ろす。直線生成では
      その場で `HALT`、平坦化では終端 `halt` のブロックになる。M19 以前は `RET` を出して
      おり、早期 `return;` のたびに `bad-frame` trap していた（ファジングで発見）。
      同じく M19 のファジングで、**呼び出しが書き換える状態を純粋な部分式がそれより先に
      読む**評価順序のずれを 2 件修正した。要素代入は、添字に関数呼び出しがあれば値が
      定数でない限り添字を先に temp へ計算する（M17 は値が trap しうる場合だけだった）。
      分岐なしの `?:` は `bool(c)*(a-b)+b` の順に変え、条件を腕より先に評価する（以前は
      `b` を条件より先に読んでいた）。`&&`/`||` の分岐なし形はもともと左→右の順。
- [x] M7: 分割鍵復号（動的解析耐性）— 実効キーストリーム seed を
      `K = key_schedule(seedA, seedB)` に分割。`seedA` は JS が `d()` に渡す値
      （バンドルに乗る従来の seed）、`seedB` は `build.rs` が `TS2VAULT_KEY_B` から
      wasm に焼き込む秘密（JS には存在せず OLLVM 難読化対象）。`key_schedule` は
      非可換混合で、コンパイラ (`crypto.js`) と VM (`crypto.rs`) がバイト一致。
      狙いは「バンドルの seed を読めばオフライン復号できる」ショートカットの封じ込め。
      seedB 不一致なら復号がゴミ→既存ダイジェストで `bad-digest` trap と安全失敗。
      runtime E2E で「誤った keyB では復号不可（＝ seedA 単体では不十分）」を実証、
      実ブラウザで既定 keyB の正常動作も確認。
