# ts2vault `.ts2` 言語リファレンス

`.ts2` は **本物の TypeScript の厳密なサブセット**です。`tsc` で実行するのではなく、
`@ts2vault/compiler` が TypeScript Compiler API で AST を解析し、独自バイトコードへ
コンパイルして Wasm VM で実行します。型は `i32`（32bit 符号付き整数）のみ。サブセット
から外れた記述は **`CompileError`**（行・列・キャレット付き）で弾かれます。

このドキュメントが許容構文の source of truth です（実装は
[`packages/compiler/src/frontend-ts.js`](../packages/compiler/src/frontend-ts.js)）。
エディタ補完用のアンビエント型は
[`packages/compiler/types/ts2.d.ts`](../packages/compiler/types/ts2.d.ts)。

## エディタ補完のセットアップ

`.ts2` を TypeScript として扱い、`i32` や組込み関数の補完・型チェックを得るには、
プロジェクトの `tsconfig.json` / `jsconfig.json` を同梱設定から継承します:

```jsonc
// tsconfig.json
{ "extends": "@ts2vault/compiler/tsconfig.ts2.json" }
```

または各 `.ts2` の先頭にトリプルスラッシュ参照を置きます:

```ts
/// <reference types="@ts2vault/compiler/ts2" />
```

> これはあくまで**補完の便宜**で、サブセットの完全な門番ではありません。最終的な
> 検証はコンパイラの `CompileError` が行います。
>
> 同梱設定は `strictNullChecks` を**意図的にオフ**にしています。状態スロット
> （`let hp: i32;`）は初期化子を持たず**ホストが実行時に代入**するため、TS の
> 代入前使用チェックが全ての読み出しを誤検知してしまうからです。引数の数・未定義名・
> 型の不一致などのチェックは引き続き効きます。

## 型

- **`i32`**: 唯一の値型。32bit 符号付き整数。浮動小数・文字列・真偽値・オブジェクト・
  union・`any` は不可。
- 比較（`== === != !== < <= > >=`）と論理 `! && ||` は **`0` / `1`**（これも i32）を返す。
- 色は `0xRRGGBBAA` を i32 ビットパターンとして渡す（符号なし u32 リテラルも可）。
- **型アサーション（M14）**: `e as i32`・`e satisfies i32`・`<i32>e`・非 null `e!` は
  **消去**される（i32 のみの世界では実行時の意味がない）。本物の TS の書き味
  （`(x & 0xFF) as i32` など）をエラーなく受理するためだけの受け皿。
- **文字リテラル（M13）**: `'A'` は**ちょうど 1 文字**の文字列リテラルで、その文字の
  コードポイント（`'A'` → 65）を表す i32。`'\n'`・`'\t'`・`'\0'` などのエスケープ可。
  2 文字以上・空文字列はエラー。タイル ID やグリフに便利。

## トップレベル

モジュール直下に書けるのは **定数宣言**・**状態宣言**・**関数定義**・
**ただ 1 つの `tick()`** だけ。

### 定数（M10）

```ts
const W: i32 = 320;
const MASK: i32 = 0xFF;
const PACKED: i32 = (1 << 4) | 2;   // 先に書いた const や min/max も使える
```

- `const NAME: i32 = <定数式>;`。初期化子は**コンパイル時に畳み込める定数式**
  （整数リテラル・先に宣言した const・`+ - * / % & | ^ << >> >>>`・比較・
  論理・`min`/`max`、および M14 の `abs`/`sign`/`clamp`）に限る。実行時の値
  （状態・ローカル・配列・関数呼び出し）は不可。
- **実行時スロットを消費しない**：参照箇所で値がインライン展開される。マジック
  ナンバーに名前を付けてもコストゼロ。
- 再代入不可。`/0` や `%0` を含む定数式はコンパイルエラー。
- 定数式では `~`（ビット否定）と文字リテラル・enum メンバも使える（M13）。

### enum（M13）

```ts
enum Tile { Empty, Wall = 10, Goal }   // 0, 10, 11（明示値の後は +1 で自動採番）
enum Over { Playing, Win, Lose }       // 0, 1, 2
```

- `enum Name { A, B = <定数式>, C }`。各メンバは**コンパイル時の i32 定数**で、`const`
  と同じく実行時スロットを消費しない。TS 同様に自動採番（未指定は直前 +1、先頭は 0）。
- 参照は `Name.Member`（この部分集合で**唯一許されるプロパティアクセス**）。値として
  const やリテラルと同様に畳み込まれる。
- 明示値の初期化子は定数式（先行メンバ・他の const・リテラル・演算子）。文字列メンバや
  実行時計算は不可。enum 名そのものへの代入・改変は不可。

### 状態スロット

```ts
let hp: i32;            // スカラ状態（ホストが読み書きする唯一の窓）
let board: i32[9];      // 固定長 1 次元配列（N は正の整数リテラル）
let grid: i32[8][8];    // 多次元配列（M11）。row-major で連続配置
```

- 宣言順が global index 順。配列は連続スロットを占める（総要素数は最大 4096）。
- **初期化子は書けない**（初期値はホストが実行時に与える）。
- 1 次元は `board[i]`、多次元は `grid[r][c]`（M11）で動的添字アクセス。添字の
  **次元数は宣言と一致必須**（`grid[r]` のような部分添字は不可）。多次元は
  row-major の平坦オフセット `base + r*C + c` に変換され、範囲外・負は `bad-global` trap。
- ホストから見える名前は平坦（`grid[0]`..`grid[63]`）。`grid[r][c]` は `grid[r*C+c]`。

### 関数（M6 / M10）

```ts
function dmg(atk: i32, def: i32): i32 {
  let raw: i32 = atk - def;   // ローカル変数（フレームスロット）
  return max(raw, 1);
}

function reset(): void {      // 戻り値 void の副作用関数（M10）
  hp = 100;
}
```

- 引数は **必ず `i32`**。戻り値の型は **必須かつ明示**（`: i32` または `: void`）。
- **`void` 関数（M10）** は値を返さず、**文としてのみ**呼べる（式中では使えない）：
  `reset();` は OK、`x = reset();` はエラー。CALL の戻り値は VM が `DROP` で捨てる。
- **本物の VM コールフレーム**（CALL/RET）にコンパイルされる。再帰も可
  （深すぎる再帰は `call-overflow` trap）。
- 前方参照可（後で定義した関数を呼べる）。
- 組込み名（`min`/`max`/`clear`/`rect`/`number`）は再定義不可。

### エントリ `tick()`

```ts
export function tick(): void {
  // 1 ティック分の状態更新 + 描画
}
```

- 引数なし・戻り値 `void`。ちょうど 1 つ。`export` は任意。
- ローカル変数を持てる。描画組込みを呼べる。

## 文

| 文 | 例 |
|---|---|
| 代入 | `hp = hp - 1;` |
| 複合代入 | `hp += 1;` `score *= 2;`（`+= -= *= /= %= &= \|= ^= <<= >>= >>>=`） |
| インクリメント/デクリメント（M13） | `i++;` `++i;` `i--;` `a[k]--;`（**文としてのみ**） |
| 配列要素代入 | `board[i] = 5;` `grid[r][c] += 1;`（M11 多次元可） |
| ローカル宣言 | `let t: i32 = a + b;`（**初期化子必須**） |
| ローカル `const`（M14） | `const t: i32 = a + b;`（**初期化子必須・再代入不可**。実行時スロットは使う） |
| `if` / `else` / `else if` | `if (x==0) {..} else if (x==1) {..} else {..}` |
| `switch` / `case`（M11） | `switch (s) { case 0: ..; break; default: ..; }`（下記） |
| `while` | `while (i < n) { ...; i++; }` |
| `do` / `while`（M13） | `do { ...; i++; } while (i < n);`（**本体を必ず 1 回実行**） |
| `for` | `for (let i: i32 = 0; i < n; i++) { ... }` |
| `for` / `of`（M14） | `for (const x of board) { ... }`（配列要素を平坦順に走査。`x` は値コピー） |
| `break` / `continue`（M11） | ループの脱出 / 次反復へ（最内ループ対象） |
| ラベル付き `break L` / `continue L`（M14） | `L: for (..) { for (..) { break L; } }`（外側ループを一気に脱出/継続） |
| `return` | `return expr;` / `return;`（関数内のみ） |
| 関数呼び出し文（M10） | `reset();` `spawn(x, y);`（戻り値は捨てられる） |
| 描画呼び出し | `clear(c);` `rect(x,y,w,h,c);` `number(x,y,v,c);`（文としてのみ） |
| ブロック | `{ ... }` |

無限ループは VM の `STEP_LIMIT` で `step-limit` trap し、ホストを固めない。
`continue` は `for` の更新式を実行してから条件へ戻る（更新を飛ばさない）。

### `switch`（M11）

```ts
switch (state) {
  case 0: hp = 100; break;
  case 1: hp = hp - 1; break;
  default: over = 1;
}
```

- `case` ラベルは**定数式**（リテラル・const・enum メンバ）。if/else-if チェーンに脱糖。
- **空 case のフォールスルーのみ対応（M14）**：`case 0: case 1: doIt(); break;` のように
  **本体が空**の `case` は次の clause に合流する（`disc == 0 || disc == 1` で 1 本の
  本体を選ぶ）。一方、**中身のある** `case` は従来どおり `break;`（または `return`）で
  終わること（暗黙フォールスルーはバグの温床なので非対応）。
- `default` は任意・1 つのみ。`break` はここでは「case の終端」であり、ループの
  `break` とは別物（ループには波及しない）。case 内のラベル付き `break L;` は外側ループを
  対象とし、switch を越えても正しく脱出する（M14）。

## 式

- 算術: `+ - * / %`（整数除算。`/0` は `div-by-zero` trap）
- **ビット演算（M10）**: `& | ^ << >> >>>`。`>>` は算術シフト（符号保持）、
  `>>>` は論理シフト（0 埋め）。シフト量は `& 31` でマスク（JS と同一）。
  色パック（`(r<<24)|(g<<16)|...`）、フラグ、固定小数の `>>8` に。
- 単項: `-x`、`+x`（恒等）、`!x`（論理否定 → 0/1）、**`~x`（ビット否定 / M13）**
  （32bit で `~x === -x - 1`。VM 命令追加なしで `SUB(NEG(x), 1)` に脱糖）
- 比較: `== === != !== < <= > >=`（→ 0/1）
- 論理: `&&` `||`（純粋な両辺なので分岐なし整数演算に脱糖、短絡と観測同値）
- **三項 `?:`（M11）**: `a > b ? a : b`。分岐なし（`b + bool(c)*(a-b)`）に脱糖するため
  **両辺が常に評価される** → 副作用のある辺（関数呼び出し）は不可（コンパイルエラー）。
- 組込み: `min(a, b)` `max(a, b)`、**`abs(x)` `sign(x)` `clamp(x, lo, hi)`（M14）**。
  いずれも**純粋マクロ**で、VM 命令追加・コールフレームなしに既存 IR へ脱糖
  （`abs`→`max(x,-x)`、`sign`→`(x>0)-(x<0)`、`clamp`→`min(max(x,lo),hi)`）。
  引数を複数回評価しうるので、引数に**関数呼び出しは不可**（三項と同じ理由）。
  再定義不可。定数式でも畳み込める。
- ユーザー関数呼び出し: `dmg(atk, def)`（`void` 関数は式中では不可）
- 配列読み出し: `board[i]` / `grid[r][c]`（M11）
- 整数リテラル（10 進・`0x` 16 進・`_` 区切り可）、**文字リテラル `'A'`（M13）**、
  **enum メンバ `E.M`（M13）**、括弧、const/状態/ローカル識別子
- `++`/`--` は**式では不可**（文としてのみ。`y = x++;` はエラー）

## 非対応（= ビルドエラー）

このサブセットの**核心価値**は「全て i32・独自バイトコード VM・難読化耐性」です。
下記は *うっかり書けない* からではなく、**その核心と両立しないため意図的にサポート
しません**（＝ ts2vault は汎用 TS→Wasm コンパイラではない）。

**値・型（核心上サポート不可）**: `string`（1 文字の char リテラルを除く）・`boolean`・
浮動小数・`object`・可変長配列・配列/オブジェクトリテラル・`null`/`undefined`。
`any`/union/`interface`/`type`/generics。これらを入れると VM にヒープ・型タグ・GC が
必要になり、ゲームロジックの定数が平文で Wasm に乗って難読化が崩れます。

**実行モデル（核心上サポート不可）**: クロージャ・高階関数・アロー関数 `=>`・
`class`/`this`/`new`・`async`/`await`/`Promise`・`try`/`catch`/`throw`・ジェネレータ・
分割代入・スプレッド・オプショナルチェイン `?.`・`import`/`export`（`tick` の
`export` を除く）。

**サブセットの書式上の制約**: 式としての `++`/`--`（文のみ可）、中身のある `case` の
暗黙フォールスルー（空 case は可・M14）、`?:` の副作用辺（関数呼び出し）、`var`、
状態（トップレベル `let`）への初期化子、戻り値型を省略した関数、未定義関数の呼び出し、
デフォルト/可変長引数、enum メンバ以外のメンバアクセス（`a.b`）、ループ以外への
ラベル付与。

## エラー診断

サブセット外は `CompileError` を投げ、メッセージに**行・列**と該当行の
**キャレット付き抜粋**が付きます:

```text
ts2vault: only integer literals are allowed (no floats) (line 4:22)

4 |   hp = max(hp - atk, 0.5);
                         ^
```

`CompileError` は `.line` / `.column` / `.reason` / `.frame` を持ちます。

## 完全な例

```ts
let playerHp: i32;
let enemyHp: i32;
let playerAtk: i32;
let enemyDef: i32;

function dmg(atk: i32, def: i32): i32 {
  return max(atk - def, 1);
}

export function tick(): void {
  enemyHp = max(enemyHp - dmg(playerAtk, enemyDef), 0);

  clear(0x0F172AFF);
  rect(16, 16, 120, 10, 0x1E293BFF);
  number(16, 32, playerHp, 0x60A5FAFF);

  let pips: i32 = playerHp / 10;
  for (let i: i32 = 0; i < pips; i = i + 1) {
    rect(16 + i * 8, 48, 6, 6, 0x60A5FAFF);
  }
}
```
