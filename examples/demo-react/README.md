# ts2vault demo (React + Vite)

バトルのロジックと**描画**は [src/game.ts2](src/game.ts2) に TS サブセットで
書かれ、Vite プラグインがビルド時に暗号化・多態化バイトコードへコンパイルします。
ブラウザには暗号化バイト列しか届きません。

盤面は全て `<canvas>` に描画され、HP バー・数字・状態は DOM に存在しません。
攻撃は canvas クリックまたは Space キー。要素検証タブで確認してください。

## 前提: VM の wasm

このデモは `src/ts2vault_vm.wasm`（VM 本体）を必要とします。これは crate の
ビルド成果物なので git には含めません。先にビルドしてコピーしてください:

```bash
# リポジトリルートで
cargo build --release --target wasm32-unknown-unknown \
  --manifest-path crates/ts2vault-vm/Cargo.toml
cp crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm \
   examples/demo-react/src/ts2vault_vm.wasm
```

## 起動

```bash
npm install
npm run dev     # http://localhost:5178
```
