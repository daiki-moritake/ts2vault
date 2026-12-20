# 設計メモ: 数論オパーク述語（M44-B）

> English: see [numtheory-opaque-predicates.en.md](numtheory-opaque-predicates.en.md).

[exotic-math-analogies.md](exotic-math-analogies.md) の評価で唯一「実装可能」と結論した
PARTIAL のレバー — **数論オパーク述語** — を実装した記録。リーマン予想そのものは NO-GO
（カテゴリ錯誤）だったが、その近傍の**二次剰余の恒等式**は SMT/Z3 を失速させるコスト増として
有効、という結論を具体化する。

## 何を足したか

M26 の不透明述語（flatten.js `emitOpaqueConsume`）は、ディスパッチャの実アームに対し「全 i32 で
真の恒等式」を使って、常に実分岐を通しつつ偽の decoy 辺を静的到達可能にする仕組み。元は 3 つの
**代数的**バリアント（`(s|1)≠0`, `(s^s)==0`, `(s−s²)&1==0`）だった。

M44-B はここに 4 つの**数論的**バリアントを追加（計 7、seed でランダム選択）:

| # | 述語（分岐値） | 恒等式の根拠 |
| --- | --- | --- |
| 3 | `(s*s & 3) − 2`（JNZ 実） | 平方数 mod 4 ∈ {0,1} → 2 にならない |
| 4 | `(s*s & 7) − 5`（JNZ 実） | 平方数 mod 8 ∈ {0,1,4} → 5 にならない |
| 5 | `∏ (r − b), r=s*s&7, b∈{2,3,5,6,7}`（JNZ 実） | r は {0,1,4} なので全因子が非零 → 積が非零 |
| 6 | `(7*s*s + 3) & 3`（JNZ 実） | 7·平方数 mod 4 ∈ {0,3} → +3 で {3,2}、0 にならない |

## なぜ i32 ラップで安全か（核心）

VM の MUL は `wrapping_mul`（= `Math.imul`）。数論バリアントは **s*s の下位ビットしか見ない**
（`& 3` / `& 7`）。平方数 mod 2ᵏ は s mod 2ᵏ だけで決まり、2ᵏ | 2³² なので**ラップは下位ビットを
変えない** → 整数で証明した恒等式が VM 上で bit-for-bit 成立する。これは RH 調査が挙げた必須要件
「各恒等式を 2³² ラップ下で検証」への回答。コンパイラテストが全 7 述語を剰余と密な i32 サンプルで
**網羅検証**する（実アームが取り落とされないことの保証）。

## なぜ多様化するか

同じく RH 調査の要件「述語族を多様化し、単一パターン認識で一掃されないように」。4 つは構造が
異なる（減算比較・距離の積・係数付きアフィン）ため、1 つの recognizer が全部を剥がせない。
非線形＋モジュラ構造は Z3 を非線形整数算術（しばしば未決定）へ押しやり、GAMBA/MBA-Blast が
得意な**線形** MBA を超える解析コストを課す。

## スタック規律・不変量

- 各バリアントは先頭の `s`（マッチした state id）を**ちょうど 1 つ消費**し、`DROP` の drop-in
  置換として機能（fp 上はクリーン）。variant 5 は OVER/SWAP/DROP で中間値を畳む（検証済み）。
- 偽の decoy 辺は従来どおり `(JNZ|JZ) L; PUSHI decoyId; JMP DISPATCH; {L}` の形 → M26 の構造
  テスト（decoy id が到達可能アーム id）はそのまま通る。
- **実行時は実分岐が常に選ばれる** → 出力値は不変。新規オペコードなし（既存 MUL/BAND/ADD/SUB/
  OVER/SWAP のみ）。VERSION 不変。

## 天井（正直に）

恒等式を**認識**した攻撃者には無効（SATURN/goomba 等が標的化）。これは**同定・解析コストを
上げる多様化**であって暗号学的保証ではない（[exotic-math-analogies.md](exotic-math-analogies.md)・
[hash-reduction.md](hash-reduction.md) §2 と同じ線引き）。難読化 6 層の ⑤（命令置換）と ②（CFG
平坦化）の厚みを増すもの。

## 検証

- 単体: 全 7 述語が全 i32（剰余網羅＋密サンプル）で定数（実辺が常に発火）。
- 構造: M26 テスト（guard が吐く decoy id は到達可能アーム id）を維持。
- 差分ファザー: 平坦化コードを実 VM で多数プログラム照合（述語が誤れば実アーム取り落とし →
  VM↔ref 不一致で検出）。

関連: [exotic-math-analogies.md](exotic-math-analogies.md)（この述語の GO 判断と RH/逆散乱の NO-GO）・
[mba-hardening.md](mba-hardening.md)（別ブランチ）・[../security.md](../security.md)。
