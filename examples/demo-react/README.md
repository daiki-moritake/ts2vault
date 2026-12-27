# ts2vault demo (React + Vite)

ts2vault（クライアント側ロジックを独自バイトコード + wasm VM に封じ込める汎用基盤。
→ [../../docs/concepts.md](../../docs/concepts.md)）の**ゲーム応用デモ**です。ゲームは
物理・衝突・状態遷移という「隠したい計算ロジック」が多く、保護基盤の分かりやすい実例に
なります。

ロジックと**描画**は [src/game.ts2](src/game.ts2) に TS サブセットで書かれ、
`@ts2vault/vite` プラグインがビルド時に暗号化・多態化バイトコードへコンパイルします。
本番ビルドには、ロジックは暗号化されたバイト列として入り、`.ts2` のソースは入りません。

盤面は全て `<canvas>` に描画され、スコア・数字・状態は DOM に存在しません。
操作は canvas クリックまたは Space キー。要素検証タブで確認してください。

## 前提: VM の wasm

プラグインが VM の wasm をアプリへ自動配信します（手コピー不要）。先に crate を
ビルドしておくだけ:

```bash
# リポジトリルートで
cargo build --release --target wasm32-unknown-unknown \
  --manifest-path crates/ts2vault-vm/Cargo.toml
```

`vite.config.js` の `wasmPath` がこの成果物を指しています。難読化 wasm を使う場合は
`tools/` のビルドを走らせ、`wasm: "obfuscated"` に切り替えます。

## 起動

```bash
npm install
npm run dev     # http://localhost:5178
```

## 実ブラウザ E2E（Playwright）

ビルドした本番バンドルを headless Chromium で起動し、「canvas が 1 枚で状態 DOM が
無い」「wasm がブラウザ内でロードされ描画が走る」「クリック/Space で盤面が進む」を
検証します。

```bash
npx playwright install chromium   # 初回のみ
npm run test:e2e
```
