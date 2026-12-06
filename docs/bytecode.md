# ts2vault 独自バイトコード仕様 (v5)

スタックマシン。値は 32bit 符号付き整数（`i32`）。整数のみ。

## モジュール形式 `.b2v`

線形バイト列。VM は復号後にこのレイアウトを期待する。

```
offset  size   field
0       4      magic = 0x42 0x32 0x56 0x00  ("B2V\0")
4       2      version (u16, LE) = 5
6       2      num_globals (u16, LE)   ; 状態スロット数 (= 線形メモリ state 領域)
8       2      num_consts (u16, LE)
10      4      layout_seed (u32, LE)   ; オペコード多態化の seed (M2)
14      4      digest (u32, LE)        ; 改ざん検知ダイジェスト (M4)
18      ...    consts: num_consts × i32 (LE)
...     ...    code: バイト列（命令列、終端まで）
```

ロード時、バイトコードは XOR ローリングキーで暗号化されている（`src/crypto.rs`）。
VM は復号してから検証・実行する。

## 分割鍵復号（split key / M7-A）

実効キーストリーム seed は **1 つの seed ではなく 2 つの合成** `K = key_schedule(seedA, seedB)`:

- `seedA`: JS が `d(ptr, len, seedA)` に渡す値。**バンドルに乗る**（従来の seed）。
- `seedB`: **wasm にビルド時に焼き込む秘密**（`build.rs` が `TS2VAULT_KEY_B` から注入、
  なければ既定値）。JS バンドルには一切現れず、OLLVM 難読化でさらに隠れる。
- `key_schedule(a,b)`: 非可換な混合（`a ^ rotl(b,16)` → xorshift32 → `*0x9E3779B1` →
  `^ b`）。コンパイラ (`crypto.js: keySchedule`) と VM (`crypto.rs: key_schedule`) は
  バイト一致でミラー。

狙いは**「バンドルの seed を読めばオフライン復号できる」ショートカットの封じ込め**。
従来は seed も `xorInPlace` も JS 側にあり、devtools で seed を読めば完全な復号器が
揃った。分割鍵により、JS 側の seed（＝ seedA）だけでは鍵が決まらず、攻撃者は
難読化された wasm から seedB と key_schedule を復元しなければならない。seedB が
一致しなければ復号結果はゴミになり、**ダイジェスト照合で `bad-digest` trap** する
（既存の整合性層がそのまま効く）。リリースでは wasm ビルドとコンパイラの双方に
同一の `TS2VAULT_KEY_B` を注入して per-release 鍵にできる。

## 改ざん検知ダイジェスト (v3 / M4)

`digest` は `layout_seed` で鍵付けした非暗号学的ハッシュ（FNV-1a + avalanche）で、
**整合性対象バイト**（`num_globals`・`num_consts`・`layout_seed` = `buf[6..14]`、
続いて本体 `buf[18..]`）を対象に計算し、header に焼き込む。VM はロード時に再計算して
照合し、1 バイトでも不一致なら `bad-digest` で trap する。

狙いは**パッチ（書き換え）の阻止**。暗号化は「読む」を妨げるが、鍵を復元した解析者が
復号して命令を 1 バイト書き換える攻撃は暗号だけでは防げない。ダイジェストは平文
モジュールに対して計算されるため、攻撃者は書き換え後に**ダイジェストを再計算して
再暗号化**しなければならず、「1 バイト反転」が「整合性層の理解と再構築」に跳ね上がる。
`layout_seed` も対象なので、より単純な命令レイアウトへの差し替えもできない。
コンパイラ (`opcodes.js: digest`) と VM (`opcodes.rs: digest`) はバイト一致でミラー。

## オペコード多態化 (v2 / M2)

命令の**物理バイト値はビルドごとに異なる**。`layout_seed` から Fisher–Yates で
バイト順列を導出し、「論理オペコード（下表の意味）」と「物理バイト」を対応づける。
VM は各物理バイトを論理オペコードへ逆引きしてから実行する。

- 下表の `opcode` 列は **論理スロットの正準順**（`Op` enum の順）であり、
  実際のバイト値ではない。実バイトは seed 依存。
- 解析者はビルドごとに命令セットを復元し直す必要がある。
- コンパイラ (`deriveLayout`) と VM (`OpLayout::derive`) はこの導出を
  バイト一致でミラーする。

## 命令エンコード

各命令は 1 バイトの（物理）オペコード + 可変長オペランド。オペランドは LE。
`slot` 列は論理スロット番号（`Op` enum の順）であり、**実バイト値ではない**
（実バイトは `layout_seed` 依存）。

| mnemonic | slot | operand | スタック効果 | 意味 |
|---|---|---|---|---|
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
| `MOD`     | 11 | —        | a b → a%b      | 剰余 |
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
| `EMIT`    | 25 | u8 argc  | v0..v_{n-1} →  | n 値を pop し draw バッファに push 順で追記 |
| `LOADI`   | 26 | —        | idx → v        | global[idx] を積む（idx はスタック・動的添字）。範囲外/負は bad-global trap |
| `STOREI`  | 27 | —        | v, idx →       | global[idx] に格納（idx を先に pop、次に v）。範囲外/負は trap |
| `LOADL`   | 28 | u16 idx  | → v            | フレーム局所 `stack[fp+idx]` を積む（引数/ローカル）。M6 |
| `STOREL`  | 29 | u16 idx  | v →            | `stack[fp+idx]` に格納。M6 |
| `CALL`    | 30 | u16 addr, u8 nargs, u8 nlocals | arg0..arg_{n-1} → | フレームを積み addr へ分岐（下記）。M6 |
| `RET`     | 31 | —        | rv → （呼出元に rv） | フレームを畳んで戻り値 1 個を呼出元へ。M6 |
| `BAND`    | 32 | —        | a b → a&b      | ビット AND。M10 |
| `BOR`     | 33 | —        | a b → a\|b     | ビット OR。M10 |
| `BXOR`    | 34 | —        | a b → a^b      | ビット XOR。M10 |
| `SHL`     | 35 | —        | a b → a<<(b&31) | 左シフト（count は 5bit マスク）。M10 |
| `SHR`     | 36 | —        | a b → a>>(b&31) | 算術右シフト（符号保持）。M10 |
| `USHR`    | 37 | —        | a b → a>>>(b&31) | 論理右シフト（0 埋め）。M10 |

## 固定長配列（LOADI / STOREI / M4）

`let board: i32[N];` は状態ウィンドウ上の **N 個の連続スロット**を予約する（宣言順＝
global index 順、配列も同じ列に並ぶ）。`board[i]` は添字を実行時に計算するため、
静的 u16 オペランドを持つ `LOADG`/`STOREG` では表せない。そこで添字をスタックに積む
`LOADI`/`STOREI` を使う:

- 読み `board[i]` → `PUSHI base; <i>; ADD; LOADI`
- 書き `board[i] = e` → `<e>; PUSHI base; <i>; ADD; STOREI`

絶対添字（base+i）が global ウィンドウ外、または負なら `bad-global` で trap する
（これが配列の境界チェック）。配列サイズ N は正の整数リテラルのみ（最大 4096）。

## ユーザー定義関数とコールフレーム（CALL / RET / LOADL / STOREL / M6）

ユーザー定義関数は**本物のコールフレーム**にコンパイルされる（インライン展開では
ない）。引数とローカル変数はオペランドスタック上に置かれ、フレームベース `fp`
からの相対位置（`LOADL`/`STOREL idx` = `stack[fp+idx]`）で読み書きする。VM は別途
`call_stack: [{ret_pc, ret_fp}]` を持つ。`fp` と `call_stack` は tick 開始時にリセット。

スタック上のフレーム配置:

```
[ ...呼出元の一時値 | arg0 .. arg_{n-1} | local0 .. local_{m-1} | この関数の一時値 ]
                     ^ fp
```

- `CALL addr, nargs, nlocals`: 呼出時点でスタック上位に `nargs` 個の実引数が積まれて
  いる。`new_fp = len - nargs` を計算し、`nlocals` 個のローカル枠を 0 で確保、
  `{ret_pc, ret_fp=fp}` を `call_stack` に積み、`fp = new_fp`・`pc = addr` とする。
  `addr` は code 先頭からの絶対 offset（JMP と同じ）。
- `RET`: スタック top の戻り値 `rv` を pop し、`stack` を `fp` まで切り詰めて
  フレーム（引数+ローカル+余剰一時値）を破棄、`call_stack` から 1 フレーム復元して
  `fp`・`pc` を戻し、`rv` を呼出元スタックへ push する。

関数は 1 つずつ独立に制御フロー平坦化される。各関数のディスパッチャ状態 ID は
**フレームの上**（ローカルより上）に積まれるため、`fp` 相対のローカル添字は平坦化の
影響を受けない（両立する）。`tick()` 本体は `CALL` を経ないので、エントリで自分の
ローカル枠を 0 予約してから実行する。

安全性: 再帰は `CALL_CAP`（既定 256）で上限を設け、超過は `call-overflow` で trap
する（ホストのスタックを溢れさせない）。フレーム不整合（空フレームでの `RET` 等、
改ざん module でのみ到達）は `bad-frame` で trap。

## 描画コマンドバッファ（EMIT / M3）

`EMIT argc` は、スタックから `argc` 個の値を取り出し、**push した順**（v0 が先頭）で
VM 内の draw バッファ（`Vec<i32>`、tick 開始時にクリア）に追記する。VM は中身の
意味を一切解釈しない（生 i32 をコピーするだけ）。ホストが tick 後に `h()`/`i()` で
読み出し、canvas に描画する。コマンドは `[tag, arg0, ...]` の並び（タグの意味は
コンパイラの描画組み込みと canvas ドライバが共有する規約）:

| tag | 名前 | 引数 | 意味 |
|---|---|---|---|
| 1 | CLEAR  | color                | 画面クリア |
| 2 | RECT   | x, y, w, h, color    | 矩形 |
| 3 | NUMBER | x, y, value, color   | 整数（内蔵 3×5 ビットマップフォント） |

color は `0xRRGGBBAA` を i32 ビットパターンとして格納（ドライバは `>>> 0` で復元）。

## 実行モデル

- `program(entry_input)` 相当の「ティック」1回 = code を先頭から HALT まで実行。
- 入力・出力は globals（= 状態スロット）経由。
  - JS 側は線形メモリの state 領域に直接 i32 を書いてから tick を呼ぶ。
  - tick 後、JS 側は state 領域を読んで画面に反映する。
- スタックは VM 内部に閉じる（線形メモリには見えない）。

## 線形メモリレイアウト（JS 境界）

```
[ STATE 領域 ]  num_globals × 4 byte (i32, LE)   ← JS が read/write する唯一の窓
```

JS からは「このオフセットの i32 配列」しか見えない。意味のある構造体名・
フィールド名は存在しない。
