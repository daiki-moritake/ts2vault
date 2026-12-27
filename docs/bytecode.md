# 独自バイトコード／VM 仕様 (v10)

English: **[bytecode.en.md](bytecode.en.md)**

スタックマシン。値は 32bit 符号付き整数（`i32`）。整数のみ。
`.ts2` 言語仕様は [language.md](language.md)、全体構成は [architecture.md](architecture.md)、
各難読化層の詳細は [security.md](security.md) を参照。

## モジュール形式 `.b2v`

線形バイト列。VM は復号後にこのレイアウトを期待する。

```
offset  size   field
0       4      magic = 0x42 0x32 0x56 0x00  ("B2V\0")
4       2      version (u16, LE) = 10
6       2      num_globals (u16, LE)   ; 状態スロット数 (= 線形メモリ state 領域)
8       2      num_consts (u16, LE)
10      4      layout_seed (u32, LE)   ; オペコード多態化の seed
14      4      digest (u32, LE)        ; 改ざん検知ダイジェスト
18      ...    consts: num_consts × i32 (LE) ; 各要素はマスク済み（下記）
...     ...    code: バイト列（命令列、終端まで）
```

**定数プールのマスク**: プログラムの数値リテラルはすべて定数プールへ interning され
（アセンブル段で `PUSHI` 即値を `PUSHC` へ書き換え）、各要素は `layout_seed` 由来のインデックス別
キーストリーム `const_word(const_mask_seed, idx)` で XOR マスクして格納される。したがって上の
`consts` 領域は（at-rest 暗号を剥がしても）平文の i32 ではない。VM は `PUSHC` 実行時にのみ一時的に
アンマスクし、平文は常駐配列に載らない。マスク済みバイトは従来どおり digest の対象。

ロード時、バイトコードは XOR ローリングキーで暗号化されている（`src/crypto.rs`）。VM は復号して
から検証・実行する。鍵の合成（分割鍵・セッション別 nonce）は [security.md](security.md) を参照。

## 改ざん検知ダイジェスト

`digest` は `layout_seed` で鍵付けした非暗号学的ハッシュ（FNV-1a + avalanche）で、
**整合性対象バイト**（`num_globals`・`num_consts`・`layout_seed` = `buf[6..14]`、続いて本体
`buf[18..]`）を対象に計算し、header に焼き込む。VM はロード時に再計算して照合し、1 バイトでも
不一致なら `bad-digest` で trap する。

- 平文モジュールに対して計算されるため、攻撃者は書き換え後に**ダイジェストを再計算して
  再暗号化**しなければならない（「1 バイト反転」が「整合性層の再構築」に跳ね上がる）。
  `layout_seed` も対象なので、より単純な命令レイアウトへの差し替えもできない。
- コンパイラ (`opcodes.js: digest`) と VM (`opcodes.rs: Digest`) はバイト一致でミラー。
- **実行中も定期的に再検証**する。VM は `INTEGRITY_CHECK_INTERVAL = 240` tick ごと（および最初の
  tick）に header 整合性バイト＋定数＋コード本体を再ハッシュして照合する。不一致なら `bad-digest`
  で trap。ロード後に線形メモリへ命令をパッチする攻撃も次回チェック（最大 240 tick 以内）で
  検出される。

## オペコード多態化

命令の**物理バイト値はビルドごとに異なる**。`layout_seed` から Fisher–Yates でバイト順列を導出し、
「論理オペコード（下表の意味）」と「物理バイト」を対応づける。VM は各物理バイトを論理オペコードへ
逆引きしてから実行する。

- 下表の `slot` 列は**論理スロット番号**（`Op` enum の順）であり、**実際のバイト値ではない**
  （実バイトは `layout_seed` 依存）。
- 解析者はビルドごとに命令セットを復元し直す必要がある。
- コンパイラ (`deriveLayout`) と VM (`OpLayout::derive`) はこの導出をバイト一致でミラーする。

## 命令エンコード

各命令は 1 バイトの（物理）オペコード + 可変長オペランド。オペランドは LE。

| mnemonic | slot | operand | スタック効果 | 意味 |
| --- | --- | --- | --- | --- |
| `HALT`    | 0  | —        | —              | 実行終了 |
| `PUSHC`   | 1  | u16 idx  | → v            | 定数 consts[idx] を積む |
| `PUSHI`   | 2  | i32      | → v            | 即値を積む |
| `LOADG`   | 3  | u16 idx  | → v            | global[idx] を積む |
| `STOREG`  | 4  | u16 idx  | v →            | global[idx] に格納 |
| `DUP`     | 5  | —        | v → v v        | 複製 |
| `DROP`    | 6  | —        | v →            | 破棄 |
| `ADD`     | 7  | —        | a b → a+b      | 加算 |
| `SUB`     | 8  | —        | a b → a-b      | 減算 |
| `MUL`     | 9  | —        | a b → a*b      | 乗算 |
| `DIV`     | 10 | —        | a b → a/b      | 整数除算（b=0 で trap） |
| `MOD`     | 11 | —        | a b → a%b      | 剰余（b=0 で trap） |
| `NEG`     | 12 | —        | a → -a         | 符号反転 |
| `MIN`     | 13 | —        | a b → min      | 最小 |
| `MAX`     | 14 | —        | a b → max      | 最大 |
| `EQ`      | 15 | —        | a b → (a==b)   | 等価 (0/1) |
| `NE`      | 16 | —        | a b → (a!=b)   | 非等価 |
| `LT`      | 17 | —        | a b → (a<b)    | 小なり |
| `LE`      | 18 | —        | a b → (a<=b)   | 以下 |
| `GT`      | 19 | —        | a b → (a>b)    | 大なり |
| `GE`      | 20 | —        | a b → (a>=b)   | 以上 |
| `NOT`     | 21 | —        | a → !a         | 論理否定 |
| `JMP`     | 22 | u16 addr | —              | 無条件分岐（code 先頭からの絶対 offset） |
| `JZ`      | 23 | u16 addr | v →            | v==0 なら分岐 |
| `JNZ`     | 24 | u16 addr | v →            | v!=0 なら分岐 |
| `EMIT`    | 25 | u8 argc  | v0..v_{n-1} →  | n 値を pop し出力バッファに push 順で追記 |
| `LOADI`   | 26 | —        | idx → v        | global[idx] を積む（idx はスタック・動的添字）。範囲外/負は bad-global trap |
| `STOREI`  | 27 | —        | v, idx →       | global[idx] に格納（idx を先に pop、次に v）。範囲外/負は trap |
| `LOADL`   | 28 | u16 idx  | → v            | フレーム局所 `stack[fp+idx]` を積む（引数/ローカル） |
| `STOREL`  | 29 | u16 idx  | v →            | `stack[fp+idx]` に格納 |
| `CALL`    | 30 | u16 addr, u8 nargs, u8 nlocals | arg0..arg_{n-1} → | フレームを積み addr へ分岐（下記） |
| `RET`     | 31 | —        | rv → （呼出元に rv） | フレームを畳んで戻り値 1 個を呼出元へ |
| `BAND`    | 32 | —        | a b → a&b      | ビット AND |
| `BOR`     | 33 | —        | a b → a\|b     | ビット OR |
| `BXOR`    | 34 | —        | a b → a^b      | ビット XOR |
| `SHL`     | 35 | —        | a b → a<<(b&31) | 左シフト（count は 5bit マスク） |
| `SHR`     | 36 | —        | a b → a>>(b&31) | 算術右シフト（符号保持） |
| `USHR`    | 37 | —        | a b → a>>>(b&31) | 論理右シフト（0 埋め） |
| `OVER`    | 38 | —        | a b → a b a    | 2 番目を top へ複製（スタックシャッフル） |
| `SWAP`    | 39 | —        | a b → b a      | top 2 を入れ替え（スタックシャッフル） |
| `MULFP`   | 40 | —        | a b s → ((a*b)>>(s&31)) | 固定小数点乗算。**64bit 中間**で計算してから i32 へ narrow（素の `MUL`＋`SHR` では積が 32bit を溢れて壊れる） |
| `DIVFP`   | 41 | —        | a b s → ((a<<(s&31))/b) | 固定小数点除算。分子を 64bit に先行スケール。`b==0` で `div-by-zero` トラップ（`DIV` と同じ） |
| `ISQRT`   | 43 | —        | x → floor(sqrt(x)) | 整数平方根。`x<0` は `0`（符号マスク、分岐なし）。全域で**トラップしない**。結果は最大 `isqrt(INT_MAX)=46340` |
| `MULDIV`  | 44 | —        | a b d m → a*b/d | 積の商を 1 回だけ丸める。積は **64bit 中間**。`m & 3` が丸め方で、0 = 0 の方向、1 = 小さいほう、2 = 大きいほう、3 = 近いほう（ちょうど半分なら大きいほう）。`d==0` で `div-by-zero` トラップ（`DIV` と同じ） |

`MULFP`/`DIVFP`（v7 で追加）はコンパイラの `mulfp(a, b, s)` / `divfp(a, b, s)` 組み込みが生成する。`s`（小数ビット数）はスタックから取るので実行時に変えられ、`& 31` でマスクされる。固定小数点の解説と定石は `examples/recipes/fixed-point/` を参照。

`ISQRT`（v9 で追加、slot 43）はコンパイラの `isqrt(x)` 組み込みと `Math.floor(Math.sqrt(x))` が生成する。ビット法（16 ラウンド、2 つの相互依存状態語）は有限の式ツリーに展開できず指数的に膨張するため、M46 のヘルパ（式マクロ）と違い専用オペコードを持つ。分岐なし・全域トータル（負は 0）で、定数は畳み込まれる。

`MULDIV`（v10 で追加、slot 44）は、`Math.floor(a / b)` や `Math.round(a * b / c)` のような、`Math` の丸めの中の割り算が生成する。丸めには割り算の余りが要り、積は 32bit を超えうるので、`MUL` と `DIV` では正しく書けない。`m` は `MULFP` の `s` と同じくスタックから取る。そのため、丸め方はコードではなく、マスク済みの定数プールに入る。安い命令で済む丸めには使わない（`Math.trunc(a / b)` は `DIV`、2 のべき乗で割る `Math.floor(a / 8)` は `SHR` になる）。

> slot 42（`FUSE`）はユーザー向けでない内部の難読化スーパーオペレータで、意図的にこの表に載せていない。詳細は `docs/design/handler-semantic-merging.md` を参照。

## 固定長配列（LOADI / STOREI）

`let board: i32[N];` は状態ウィンドウ上の **N 個の連続スロット**を予約する（宣言順＝global index
順、配列も同じ列に並ぶ）。`board[i]` は添字を実行時に計算するため、静的 u16 オペランドを持つ
`LOADG`/`STOREG` では表せない。そこで添字をスタックに積む `LOADI`/`STOREI` を使う:

- 読み `board[i]` → `PUSHI base; <i>; ADD; LOADI`
- 書き `board[i] = e` → `<e>; PUSHI base; <i>; ADD; STOREI`

VM は絶対添字（base+i）が global ウィンドウ外、または負なら `bad-global` で trap する。ただし
これは**ウィンドウ全体**の検査にすぎず、`board[N]` は直後の状態スロットに届いてしまう。そこで
コンパイラが**次元ごと**に境界チェックを埋め込む（VM 命令追加なし）。実行時の添字 `<i>` は次の列に
なる:

```text
<i>; DUP; PUSHI 0x80000000; BXOR; PUSHI (n ^ 0x80000000); LT; JNZ ok
DROP; PUSHI -1; LOADI          ; 範囲外: global[-1] を読ませて bad-global trap
ok:                            ; 範囲内: i がそのまま残る
```

符号ビットを反転した値どうしの符号付き比較は、符号なし比較 `i <u n` と等価になる（負の i は巨大な
値になる）。そのため 1 回の比較で `0 <= i < n` の両端を検査できる。多次元 `grid[r][c]` では `r` と
`c` をそれぞれ自分の次元長で検査する。定数の添字はコンパイル時に検査し、範囲外ならビルドエラー
（実行時チェックは出さない）。配列サイズ N は正の整数リテラルのみ（最大 4096）。

## ユーザー定義関数とコールフレーム（CALL / RET / LOADL / STOREL）

ユーザー定義関数は**本物のコールフレーム**にコンパイルされる（インライン展開ではない）。引数と
ローカル変数はオペランドスタック上に置かれ、フレームベース `fp` からの相対位置
（`LOADL`/`STOREL idx` = `stack[fp+idx]`）で読み書きする。VM は別途 `call_stack: [{ret_pc, ret_fp}]`
を持つ。`fp` と `call_stack` は tick 開始時にリセット。

スタック上のフレーム配置:

```
[ ...呼出元の一時値 | arg0 .. arg_{n-1} | local0 .. local_{m-1} | この関数の一時値 ]
                     ^ fp
```

- `CALL addr, nargs, nlocals`: 呼出時点でスタック上位に `nargs` 個の実引数が積まれている。
  `new_fp = len - nargs` を計算し、`nlocals` 個のローカル枠を 0 で確保、`{ret_pc, ret_fp=fp}` を
  `call_stack` に積み、`fp = new_fp`・`pc = addr` とする。`addr` は code 先頭からの絶対 offset
  （JMP と同じ）。
- `RET`: スタック top の戻り値 `rv` を pop し、`stack` を `fp` まで切り詰めてフレーム（引数+ローカル
  +余剰一時値）を破棄、`call_stack` から 1 フレーム復元して `fp`・`pc` を戻し、`rv` を呼出元
  スタックへ push する。

関数は 1 つずつ独立に制御フロー平坦化される（[architecture.md](architecture.md)）。各関数の
ディスパッチャ状態 ID は**フレームの上**（ローカルより上）に積まれるため、`fp` 相対のローカル
添字は平坦化の影響を受けない。`tick()` 本体は `CALL` を経ないので、エントリで自分のローカル枠を
0 予約してから実行する。

安全性: 再帰は `CALL_CAP`（既定 256）で上限を設け、超過は `call-overflow` で trap する（ホストの
スタックを溢れさせない）。フレーム不整合（空フレームでの `RET` 等、改ざん module でのみ到達）は
`bad-frame` で trap。

## 出力コマンドバッファ（EMIT）

`EMIT argc` は、スタックから `argc` 個の値を取り出し、**push した順**（v0 が先頭）で VM 内の出力
バッファ（`Vec<i32>`、tick 開始時にクリア）に追記する。**VM は中身の意味を一切解釈しない**（生 i32
をコピーするだけの構造化出力チャネル）。ホストが tick 後に `h()`/`i()` で読み出し、解釈する。
`.ts2` の描画組込み（`clear`/`rect`/`number`）はこのチャネルの一例で、コマンドは `[tag, arg0, ...]`
の並び（タグの意味はコンパイラの描画組み込みと canvas ドライバが共有する規約）:

| tag | 名前 | 引数 | 意味 |
| --- | --- | --- | --- |
| 1 | CLEAR  | color                | 画面クリア |
| 2 | RECT   | x, y, w, h, color    | 矩形 |
| 3 | NUMBER | x, y, value, color   | 整数（内蔵 3×5 ビットマップフォント） |

color は `0xRRGGBBAA` を i32 ビットパターンとして格納（ドライバは `>>> 0` で復元）。描画の 1
コマンドは「種別 1 語 + 引数」: `clear` 2 語・`number` 5 語・`rect` 6 語。1 tick で描ける `rect` は
`DRAW_CAP`（65,536 語）から最大 10,922 個。

## 実行モデルと上限

- 「ティック」1 回 = code を先頭から HALT まで実行。入力・出力は globals（= 状態スロット）経由。
  - JS 側は線形メモリの state 領域に直接 i32 を書いてから tick を呼ぶ。
  - tick 後、JS 側は state 領域を読んで反映する。
- スタックは VM 内部に閉じる。境界には含まれず、tick が終わると消去される。
- 1 tick の上限を超えるとその tick は trap し、状態は何も書き戻されない（ホストは `recover()` で
  復帰）。

| 上限 | 値 | 超えたとき |
| --- | --- | --- |
| 実行命令数（`STEP_LIMIT`） | 1,000,000 | `step-limit` |
| 出力バッファ（`DRAW_CAP`） | 65,536 語 | `draw-overflow` |
| 呼び出しの深さ（`CALL_CAP`） | 256 フレーム | `call-overflow` |
| オペランドスタック（`STACK_CAP`） | 1,024 要素 | `stack-overflow` |

同じソースでも、必要な命令数はビルドごとに変わり、測定では 4 倍を超える差があった
（[language.md](language.md#1-tick-あたりの上限)）。VM は直前の tick の命令数を `k()` でエクスポートする。

## 線形メモリレイアウト（JS 境界）

```
[ STATE 領域 ]  num_globals × 4 byte (i32, LE)   ← JS が read/write する唯一の窓
```

JS からは「このオフセットの i32 配列」しか見えない。意味のある構造体名・フィールド名は存在しない。

## メモリ常時暗号化とデータ難読化

平文命令・平文定数が tick と tick の間に線形メモリに残らないよう、コード本体と定数プールはメモリ内でも
マスクされている。tick はコード本体全体をスクラッチへアンマスクし、定数は `PUSHC` が積むときに 1 つずつ
アンマスクする。成功でも trap でも、終わるときにスクラッチとオペランドスタックを消去する。命令置換（MBA）・定数の算術分割・ダミー演算の織り込み・デコイ
アームなど、各難読化層の詳細は [security.md](security.md) を参照。これらはすべて i32 完全等価・
スタック中立で、オンワイヤのバイトレイアウトも VERSION も変えない（コンパイラと VM は同梱・
バージョン同期）。
