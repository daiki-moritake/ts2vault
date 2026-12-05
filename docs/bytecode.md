# ts2vault 独自バイトコード仕様 (v0)

スタックマシン。値は 32bit 符号付き整数（`i32`）。v0 は固定小数点・整数のみ。

## モジュール形式 `.b2v`

線形バイト列。VM は復号後にこのレイアウトを期待する。

```
offset  size   field
0       4      magic = 0x42 0x32 0x56 0x00  ("B2V\0")
4       2      version (u16, LE) = 1
6       2      num_globals (u16, LE)   ; 状態スロット数 (= 線形メモリ state 領域)
8       2      num_consts (u16, LE)
10      ...    consts: num_consts × i32 (LE)
...     ...    code: バイト列（命令列、終端まで）
```

ロード時、バイトコードは XOR ローリングキーで暗号化されている（`src/crypto.rs`）。
VM は `load()` で復号してから検証・実行する。

## 命令エンコード

各命令は 1 バイトのオペコード + 可変長オペランド。オペランドは LE。
**オペコードの数値割り当ては公開契約ではない** — 将来ビルドごとに置換される前提。

| mnemonic | opcode | operand | スタック効果 | 意味 |
|---|---|---|---|---|
| `HALT`    | 0x00 | —        | —              | 実行終了 |
| `PUSHC`   | 0x01 | u16 idx  | → v            | 定数 consts[idx] を積む |
| `PUSHI`   | 0x02 | i32      | → v            | 即値を積む |
| `LOADG`   | 0x03 | u16 idx  | → v            | global[idx] を積む |
| `STOREG`  | 0x04 | u16 idx  | v →            | global[idx] に格納 |
| `DUP`     | 0x05 | —        | v → v v        | 複製 |
| `DROP`    | 0x06 | —        | v →            | 破棄 |
| `ADD`     | 0x10 | —        | a b → a+b      | 加算 |
| `SUB`     | 0x11 | —        | a b → a-b      | 減算 |
| `MUL`     | 0x12 | —        | a b → a*b      | 乗算 |
| `DIV`     | 0x13 | —        | a b → a/b      | 整数除算（b=0 で trap） |
| `MOD`     | 0x14 | —        | a b → a%b      | 剰余 |
| `NEG`     | 0x15 | —        | a → -a         | 符号反転 |
| `MIN`     | 0x16 | —        | a b → min      | 最小 |
| `MAX`     | 0x17 | —        | a b → max      | 最大 |
| `EQ`      | 0x20 | —        | a b → (a==b)   | 等価 (0/1) |
| `NE`      | 0x21 | —        | a b → (a!=b)   | 非等価 |
| `LT`      | 0x22 | —        | a b → (a<b)    | 小なり |
| `LE`      | 0x23 | —        | a b → (a<=b)   | 以下 |
| `GT`      | 0x24 | —        | a b → (a>b)    | 大なり |
| `GE`      | 0x25 | —        | a b → (a>=b)   | 以上 |
| `NOT`     | 0x26 | —        | a → !a         | 論理否定 |
| `JMP`     | 0x30 | u16 addr | —              | 無条件分岐（code 先頭からの絶対 offset） |
| `JZ`      | 0x31 | u16 addr | v →            | v==0 なら分岐 |
| `JNZ`     | 0x32 | u16 addr | v →            | v!=0 なら分岐 |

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
