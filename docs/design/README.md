# 設計メモ（design notes）

English: this index is bilingual; each note has a `*.md`（日本語）/ `*.en.md`（English）pair.

機能拡張・言語拡張の **GO/NO-GO 評価**と、その判断理由（特に**却下した案の却下理由**）を
残す場所。実装仕様ではなく「なぜそうする／しないと決めたか」の記録。将来同じ案が再提案された
ときに、ここを読めば結論と根拠がわかる。

A place to record **GO/NO-GO evaluations** of feature/language extensions and the
rationale — especially **why rejected options were rejected**. Not implementation
specs, but a record of *why we decided to do / not do* something, so a re-proposal
of the same idea can be answered from here.

| メモ / note | 対象 | 結論 |
| --- | --- | --- |
| [use-vault.md](use-vault.md) / [.en](use-vault.en.md) | 既存 TS をそのまま保護（`"use vault"` + `number`） | **提案（未実装）・最優先**。普通の `.ts` 関数に 1 行で保護。`number`=f64 は [f64-floats.md] の S2 を **S3（i32 2 語）へ改定**（i32 用の難読化機構を再利用できるため）。`**`/超越関数は当面ビルドエラー |
| [f64-floats.md](f64-floats.md) / [.en](f64-floats.en.md) | 浮動小数 `f64` を載せるか | 拡張として両立可。実装前に決定性 PoC を要する。**スタック方式は [use-vault.md] で S2→S3 に改定** |
| [ts-compat-mechanisms.md](ts-compat-mechanisms.md) / [.en](ts-compat-mechanisms.en.md) | 難読化維持で「TS と同じコード」を動かす 3 機構 | ①暗号化ヒープ=却下 ③間接化=条件付き却下 ②コンパイル時封じ込め=部分採用。3 案が「判定を i32 へ還元」に収束 |
| [hash-reduction.md](hash-reduction.md) / [.en](hash-reduction.en.md) | 秘密文字列を平文で持たない一致判定 | **実装済み（M43）＋ビルドごと鍵付きファイナライザ（M43-B）**。`hash()`（FNV-1a + triple32）。暗号学調査で「素朴 hash + 難読化が現実的上限」を裏付け。鍵付きはビルド横断の解析再利用を断つ多様化（単価は上げない） |
| [mba-hardening.md](mba-hardening.md) / [.en](mba-hardening.en.md) | MBA/命令置換を最新の自動簡約（GAMBA 等）に耐える厚みへ | **実装着手（M44）**: 固定テーブル→検証済み多様プール + 再帰適用。Loki 式の多様化・深化。不透明述語の因数分解化は後段 |
| [exotic-math-analogies.md](exotic-math-analogies.md) / [.en](exotic-math-analogies.en.md) | 先端数学（逆散乱・リーマン予想）の難読化応用 | 逆散乱=PARTIAL/NO-GO（等価類最大化の言い換え）・RH 定理=NO-GO（カテゴリ錯誤）・i32 数論 crypto=NO-GO・数論オパーク述語=PARTIAL（実装は下行 M44-B） |
| [numtheory-opaque-predicates.md](numtheory-opaque-predicates.md) / [.en](numtheory-opaque-predicates.en.md) | 数論オパーク述語（M44-B） | **実装済み**。二次剰余の恒等式（平方数 mod 2ᵏ）で不透明述語を多様化。2³² ラップ下で検証。パターン照合に対する多様化であり、SMT ソルバには通用しない。exotic-math 評価の PARTIAL レバーを具体化 |
| [handler-semantic-merging.md](handler-semantic-merging.md) / [.en](handler-semantic-merging.en.md) | ハンドラ意味融合（Loki 核心 2・§5） | **PARTIAL GO → 実装済み（M45）**。純粋算術のスーパーオペレータ＋鍵依存出力（§4-5 不透明鍵）は本 VM に載る（既存の `h_mulfp` 複合ハンドラ・M44-H SMT 検証と基盤共有）。副作用/トラップ系の融合は決定性制約で NO-GO。大規模列挙合成は初版 NO-GO。VM 本体・VERSION 7→8 に初めて触る（バイトコード v8） |
| [deobf-cost-metric.md](deobf-cost-metric.md) / [.en](deobf-cost-metric.en.md) | 難読化の量を「主張」ではなく「測定」する（M53） | **GO（実装済み・測定専用）**。FUSE とダミー命令が**既定のビルド**に加える VM 命令数を、実際のプログラム 9 本で測り、CI で見張る（平均 2.3 倍）。VM 不変。**正直な境界**: コードの量であって、難しさでも動的トレース耐性でもない。ソルバ時間は見せかけなので不採用。外部 GAMBA（GPL）連携は次段 |
| [equivalence-cert.md](equivalence-cert.md) / [.en](equivalence-cert.en.md) | 難読化がロジックを壊していないか（M55） | **GO（実装済み・検証専用）**。ビルド時の等価性証明書。**差分（N シード）**＝独立 AST オラクル（`reference.js`）vs 出荷設定の実 VM を tick 単位比較（証拠・サンプリング／比較 tick 下限で空振り防止）＋**SMT**＝難読化層が直線算術カーネルの値を保存することを Z3 で全入力証明（`flatten:false` のみ＝出力≡出力、出荷本体ではない）。VM 不変・出荷物に入らない。負のコントロールでゲートが空振りでないことを担保。**「プログラムが等価」とは主張しない**。「測定、主張ではなく」三部作の 3 本目（M53/M54/M55） |

関連: [../security.md](../security.md)（難読化 6 層＝核心）・[../language.md](../language.md)・
[../ROADMAP.md](../ROADMAP.md)。
