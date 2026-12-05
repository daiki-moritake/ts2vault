# ts2vault

React 製ゲームの **ロジック・状態** を、独自バイトコード + 自作 VM（WebAssembly）に
閉じ込めて、リバースエンジニアリングを極限まで困難にするビルド基盤 + ランタイム。

React は薄い表示層に徹し、ゲームの頭脳（ダメージ計算・状態遷移・分岐）は
すべて暗号化された独自命令セットの中で動きます。開発者ツールで見えるのは
「`<canvas>` または最小 DOM」と「線形メモリ上の謎の数値配列」だけです。

> ステータス: **M1（動く最小核）完了**。TS フルサブセット対応・オペコード多態化・
> `<canvas>` ドライバ・OLLVM 統合はロードマップ参照。

## なぜ解析が難しいのか（二重の壁）

1. **Wasm の壁** — `.wasm` を逆コンパイルしても見えるのは「独自 VM の
   インタプリタ」だけ。ゲームロジックは命令として現れません。
2. **独自命令セットの壁** — ロジックは暗号化された独自バイトコードとして
   線形メモリに展開され、自作 VM が解釈します。命令エンコードは公開されず、
   解析者はまず命令セットを復元しなければなりません（Denuvo / TrustSig の
   VM 保護と同じ原理）。

境界は意味のある関数名を持たず（`c`/`d`/`e`/`f`/`g`）、データは線形メモリの
生バイト配列だけが行き来します。

## 構成

```text
crates/ts2vault-vm/     Rust 製 独自命令セット VM（wasm32 ビルド対象）
packages/compiler/      TS Compiler API で TSサブセット → 独自バイトコード（+ 多態化 + 暗号化）
packages/runtime/       Wasm ロード / 線形メモリ境界 / React フック
examples/demo-react/    Vite + React 動作デモ（バトル）
docs/                   architecture.md, bytecode.md
```

## クイックスタート

```bash
# 1. VM を wasm32 にビルド
rustup target add wasm32-unknown-unknown
cargo build --release --target wasm32-unknown-unknown \
  --manifest-path crates/ts2vault-vm/Cargo.toml

# 2. テスト（VM / コンパイラ / E2E）
cargo test --manifest-path crates/ts2vault-vm/Cargo.toml
node --test "packages/compiler/test/**/*.test.js"
node --test "packages/runtime/test/**/*.test.js"   # 実 wasm を読み込む E2E

# 3. デモ
cd examples/demo-react && npm install && npm run dev
```

## 使い方（最小）

ゲームロジックを `.ts2`（**本物の TypeScript サブセット**）で書く。モジュール
直下の `let x: i32;` が状態スロット、`tick()` が 1 ティック:

```ts
let hp: i32;
let atk: i32;

export function tick(): void {
  hp = max(hp - atk, 0);
}
```

ビルド時に TypeScript Compiler API が AST を解析し、サブセット外の記述
（`any`・union・浮動小数・`&&`・未宣言変数など）は**ビルドエラー**になります。

Vite プラグインがビルド時にこれを暗号化バイトコードへコンパイルし、React からは
名前付きスロットとして読み書きするだけ:

```jsx
import logic from "./game.ts2?vault";
import wasmUrl from "@ts2vault/vm.wasm?url";

const { state, tick, set } = useVault({
  wasm: fetch(wasmUrl), module: logic.module, seed: logic.seed,
  globalIndex: logic.globalIndex, initial: { hp: 50, atk: 20 },
});
// state.hp を表示、tick() で 1 ティック進める
```

## ロードマップ

- [x] M1: 独自 VM（スタックマシン）/ 暗号化バイトコード / 最小コンパイラ / React デモ
- [x] M2: オペコードのビルドごとランダム化（多態化）
- [x] M2: 前段を TypeScript Compiler API（本物の `.ts2` AST）に置換
- [ ] M3: `<canvas>`（WebGL/WebGPU）描画ドライバ
- [ ] M3: LLVM IR 経路 + OLLVM / Tigress で VM インタプリタ自体を難読化

詳細は [docs/architecture.md](docs/architecture.md) と [docs/bytecode.md](docs/bytecode.md)。

## ライセンス

MIT
