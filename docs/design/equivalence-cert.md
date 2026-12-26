# 等価性証明書（M55）— 難読化がロジックを壊していないか

**結論: GO（実装済み・ビルド時の検証専用ツール）。** 難読化を厚くするほど、作者の
本当の心配は「強くなったが、こっそり挙動が変わった」ことに移る。ts2vault は自身の
検証基盤（差分ファザ + Z3）を反転し、**出力が入力（ソース）と同じ関数を計算し続けて
いるか**をビルド時に示す証明書を出す。出荷物には入らず（`files: ["src","types"]` が
`bench/` を除外）、モジュールのバイトも変えない。z3 は devDependency のまま。

「測定、主張ではなく」三部作の 3 本目: M53（解析コスト＝算術の層がコードをどれだけ増やすか）・
M54（保護レポート＝何をかけたか）・**M55（等価性＝ロジックを壊していないか）**。

## 正直さの核心: 範囲の違う 2 本立てを明示的にラベル分けする

ユーザー仕様の「N 個の fuzz シード + SMT MBA 恒等式」は**別々の範囲**を指す。
証明書はこれをぼかさず、分けて報告する。

### (1) 差分（N シード）＝「本当に同じ関数か？」の答え

- 既存の **`fuzz/differential.js`** を**このソース**に対して駆動する。
- 参照オラクル = **`fuzz/reference.js` `Reference`**。これは `.ts2` の **AST を直接解釈** する
  独立実装で、コンパイラと IR も lowering も定数畳み込みも**何ひとつ共有しない**
  （reference.js 冒頭が自ら明言）。だから一致は「ソースの 2 つの独立な読み」の
  クロスチェックになる（Alive2 / translation-validation の規律）。
- 被検側 = **出荷設定**（flatten オン・fuse オン）でコンパイルした暗号化モジュールを
  本物の wasm VM で実行（VM が内部で復号）。
- N 個のピン留めシードが per-slot の state を nudge し、T tick にわたり trap・状態スナップ
  ショット・描画コマンドを tick 単位で比較。制御フロー・ループ・CALL・DIV/MOD トラップ・
  描画まで**唯一、出荷アーティファクトを丸ごと動かす側**。
- **これは証拠（サンプリング）であって証明ではない。** 踏まなかった入力・分岐の相違は
  見えない。

**重大な落とし穴（対策済み）**: `differential()` は budget 超過（differential.js:77）と
step-limit 不一致（:85）で静かに `{ok:true}` を返す。`ok` だけを見る証明書は「ほぼ 0 tick
しか比較せず合格」しうる。そこで**比較できた ok tick 数が下限（`MIN_OK_TICKS`）を下回ったら
証明書を失敗**にする（M31 の `FUZZ_MIN_OK` shrink-guard と同じ発想）。

### (2) SMT（悉皆だが範囲は狭い）

- 直線的な純 i32 算術カーネル（`g0 = g0 OP g1`）について、難読化の各層
  （FUSE/MBA/定数分割/weave）が値を保存することを Z3 で**全入力にわたり**証明する:
  フル難読化の出力項と層オフの出力項を lift し、`不等 → unsat` を確認。
- **実証済みの境界**: `flatten:false` の再コンパイルにしか適用できない。出荷の
  `flatten:true` では `liftSymbolic` が比較命令で止まる（`op 'LT' is not symbolically
  modelable` を実測確認）。したがって SMT が示すのは**出力どうしの一致**（層が算術を
  保存する）であり、**出荷モジュール本体でもフロントエンドの lowering でもない**。
- 両方の出力は同じコンパイラ由来なので、両者に共通するフロントエンドのバグは SMT から
  見えない（＝層オフ側を「真のグラウンドトゥルース」と見なしてはならない。独立オラクルは
  差分側の `reference.js` だけ）。
- 併せて既存の **`provePool`/`proveFuse`**（全 MBA 書換・FUSE スーパーオペレータを
  2³² 入力で証明済み、`mba.smt.test.js` でゲート）を standing guarantee として引用。

### 健全性チェック: 証明書が空振りでないこと

「常に PASS」の証明書は無価値。テストは**負のコントロール**を含む: ADD の難読化出力を
SUB のベースライン項と突き合わせると、ソルバは**必ず反例（`sat`）を返す**（実測確認）。
つまり SMT のソルバ呼び出しは実際に検証しており、何でも通すわけではない。差分側も
tick=1 で回すと**カバレッジ下限で失敗**することをテストで確認。

さらに差分側には**感度の自己開示（sensitivity self-check）**を組み込む。カバレッジ下限は
「十分な tick を比較したか」を守るが、「比較が本当に乖離を捕まえる感度を持つか」は守らない。
そこで証明書は毎回、**意図的に壊した VM**（`poisonVm`: `snapshot()` の 1 slot を `~v` で
ビット反転。元値が 0/-1 でも必ず差が出る）を**同じ差分ハーネス**に通し、それが**必ず棄却される
こと**を確認する。ハーネスには一切手を入れず外側で VM を包むだけなので、独立性は保たれる。
植え込んだ miscompile が捕まらなければ `cert.ok` は `false` になる——これが空振り合格への最強の
ガードであり、`sensitivityCheck.plantedMiscompileCaught` として証明書に明示される
（「10/10 seeds agreed は本物の比較であって、比較していない見せかけではない」の裏付け）。
テストは正負両対照を持つ: 毒入り VM は棄却され、同じ seed で素の VM は合格する（毒入れが
原因であって、ハーネスが常に不一致を返すのではないことの確認）。

## 正直な切り分け（証明書と免責に明記）

- **SMT = 出力 ≡ 出力**（難読化層が算術を保存。全入力で悉皆）。
- **差分 = 独立ソースモデル ≡ 出荷 VM**（サンプリング）。
- 独立オラクルに立つのは差分側だけ、出荷の flatten:on を触るのも差分側だけ。
- **残存リスク**（flatten:true 固有かつ N シードが踏まない入力でのみ出るバグ）は両方を
  すり抜けうる——隠さず明記する。「プログラムが等価であると証明した」とは主張しない。

## 実装

- `packages/compiler/bench/equivalence-cert/certify.mjs` — `certify(source, makeVm, Z3)`。
  2 本立てを実行し `{ ok, differential, smt, claim, limits }` を返す。`makeVm` は VM ファクトリ
  （runtime/wasm への依存を切り離すため呼び出し側が注入）。
- `packages/compiler/bench/equivalence-cert/run.mjs` — CLI（人間可読 / `--json` / `--file`）。
- `packages/compiler/test/equivalence-cert.test.js` — 決定的ゲート（正例 PASS・SMT 負の
  コントロール・カバレッジ下限・感度の自己チェックとその非空振りコントロール・決定性）。
- シード・tick・layout をピン留めして決定的。すべての Z3 呼び出しは async（Context を
  `before()` で一度生成）。

関連: [deobf-cost-metric.md](deobf-cost-metric.md)（M53）・[../security.md](../security.md) §9・
`fuzz/differential.js` / `fuzz/reference.js` / `test-support/symbolic.js` / `src/mba.js`。
