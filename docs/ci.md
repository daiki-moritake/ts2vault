# CI・ヘッドレス実行ガイド

ts2vault の検証スイートを **CI・コンテナ・ヘッドレス環境**で回すための実務ガイドです。
何をどの順で実行すれば手元と CI が一致するか、必要な前提・環境変数・落とし穴をまとめます。

English: **[ci.en.md](ci.en.md)** ／ 開発フローの入口は [../CONTRIBUTING.md](../CONTRIBUTING.md)。

---

## 1. 2 つの CI ワークフロー

| ワークフロー | ランナー | トリガ | 回すもの |
| --- | --- | --- | --- |
| **`ci.yml`**（本体） | **self-hosted**（Apple Silicon Mac） | push / **このリポジトリ内**ブランチの PR | gate → lint / test / **fuzz（2000 シード）** / **browser e2e** |
| **`ci-public.yml`**（公開・fork 用） | **GitHub ホスト ubuntu** | push / **全 PR（fork 含む）** | test / lint / **fuzz スモーク（200 シード）** |

- **なぜ 2 本か**：`ci.yml` は自前マシンで動くため、安全上 **fork PR では一切実行しません**
  （外部コードを自分のホストで走らせない）。それだと fork 投稿者が何のフィードバックも
  得られないので、`ci-public.yml` が GitHub ホストランナー（公開リポジトリは無料）で
  決定論的スイートを回し、fork でもグリーン/レッドが分かるようにします。
- `ci-public.yml` は **シークレットを一切読みません**。`permissions: contents: read` のみ、
  `pull_request`（`pull_request_target` ではない）で fork コードを非特権実行します。
- 重い **2000 シード fuzz** と **ブラウザ e2e** は self-hosted 側（`ci.yml`）に残しています。
  公開 CI は「誰でも `npm test` で再現できる速いゲート」であって本体 CI の代替ではありません。
- LLVM パスの重い検証（`obfuscated.yml`）は **週次 + 手動のみ**で、PR では走りません。

---

## 2. まるごと再現する（最短）

CI が見ているものは、ローカル／コンテナでも同じコマンドで再現できます。

```bash
# 前提: Node.js ≥ 20、Rust(stable) + wasm32-unknown-unknown ターゲット
#       （rustup があれば target/clippy/rustfmt は自動で入ります）

npm install          # ワークスペースを一括セットアップ（ルートで一度）
npm run build:vm     # VM を wasm32 にビルド（JS スイートより前に必須）
npm test             # build:vm → Rust テスト → JS スイート（compiler/plugin/runtime）
npm run lint         # prettier --check + eslint + rustfmt --check + clippy -D warnings
```

`npm test` は内部で `build:vm` を先に走らせます。個別に回すなら §4 を参照。

---

## 3. 前提と環境変数

### 必要なツール

- **Node.js ≥ 20**（ワークスペースは ESM + 組み込みテストランナー `node --test`）。
- **Rust（stable）** と **`wasm32-unknown-unknown`** ターゲット（＋ `clippy` / `rustfmt`）。
  `rustup` があれば `dtolnay/rust-toolchain@stable` 相当でターゲット/コンポーネントは自動導入。
- ブラウザ e2e を回すなら **Playwright の Chromium**（`npx playwright install chromium`）。

### VM wasm のビルド成果物

実行時・e2e・fuzz・証明書（certify）は、ビルド済みの VM wasm を**ディスクから読み込みます**：

```
crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm
```

このパスは **gitignore 済み**（コミットされません）。クリーンな clone では存在しないので、
JS スイートの前に必ず `npm run build:vm` を一度実行してください。未ビルドのまま
`npm run certify` 等を叩くと、`scripts/require-wasm.mjs` が分かりやすいエラーで止めます。

### `TS2VAULT_KEY_B`（分割鍵）— CI では**設定しない**

- `TS2VAULT_KEY_B` は分割鍵 B を上書きする環境変数です。**本番リリースでのみ**独自の秘密値を
  設定します（[security.md](security.md)）。
- **CI・テスト・学習では未設定のままにしてください。** 既定の `keyB` でテストは通り、M39 の
  fail-closed は**本番ビルド時のみ**発火するため、通常の CI では問題になりません。
- カスタム `keyB` でビルドした wasm は、既定ビルドのモジュールを復号できません（逆も同様）。
  CI でわざわざ設定すると、既定前提のテスト資産と食い違ってかえって壊れます。

---

## 4. 個別コマンド早見表

```bash
# ビルド
npm run build:vm          # VM を wasm32 にビルド

# テスト（CI の test ジョブ相当）
npm run test:vm           # Rust ユニットテスト（host ターゲット、--manifest-path 経由）
npm run test:compiler     # コンパイラスイート
npm run test:plugin       # Vite プラグインスイート
npm run test:runtime      # ランタイム（実 wasm e2e：JS と Rust がバイト一致することを証明）
npm run test:js           # 上記 3 つの JS スイートをまとめて

# Lint（CI の lint ジョブ相当。PR 前に必ず緑に）
npm run lint              # prettier --check + eslint(0 warnings) + rustfmt --check + clippy -D warnings
npm run format            # JS/MJS を prettier --write で自動整形

# 差分ファジング（CI の fuzz ジョブ相当）
node packages/compiler/fuzz/run.mjs                 # 既定 400 シード
FUZZ_COUNT=200 FUZZ_START=1 FUZZ_MIN_OK=0.4 \
  node packages/compiler/fuzz/run.mjs               # 公開 CI のスモーク相当
#   失敗時は再現シードを表示 → node packages/compiler/fuzz/run.mjs 1 <seed>

# ブラウザ e2e（CI の browser ジョブ相当。Playwright が必要）
npm run test:e2e:all      # React + Vue + Svelte デモ + プレイグラウンド

# 測定三部作（手元で 1 コマンド再現できる検証）
npm run certify           # 等価性証明書（独立オラクル差分 + Z3 SMT）。要 build:vm
npm run deobf-cost        # 解析コスト指標（式ノード数の回帰）
npm run protection-report # 保護レポート（適用難読化の集計）
```

> **Rust テストの注意**：`npm run test:vm` は `--manifest-path` 経由で **host ターゲット**で
> 走ります。`crates/ts2vault-vm/` 内で直接 `cargo test` すると、`.cargo/config.toml` が
> 既定ターゲットを wasm32 にしているため "0 tests" になります。必ず `npm run test:vm` を。

---

## 5. fuzz のチューニング（環境変数）

`packages/compiler/fuzz/run.mjs` は環境変数で制御できます（CLI 引数が優先）：

| 変数 | 既定 | 意味 |
| --- | --- | --- |
| `FUZZ_COUNT` | 400 | 実行するシード数（CLI 第 1 引数が優先） |
| `FUZZ_START` | 1 | 最初のシード（CLI 第 2 引数が優先）。本体 CI は run 番号で窓を回転 |
| `FUZZ_TICKS` | 150 | 1 プログラムあたりの比較 tick 数 |
| `FUZZ_MIN_OK` | （未設定） | ジェネレータ縮退ガード。**1 未満なら比率**（例 `0.4`＝比較 tick の 40%）、1 以上なら絶対数。下回ると exit 3 |

ミスマッチが出ると、再現用の正確なシードが表示されます：
`node packages/compiler/fuzz/run.mjs 1 <seed>` で 1 件だけ再実行できます。

---

## 6. fork からの貢献

- **`ci.yml`（self-hosted）は fork PR では走りません**（安全上スキップ）。これは失敗では
  なく仕様です。
- 代わりに **`ci-public.yml`（GitHub ホスト）が fork PR でも走り**、test / lint / fuzz
  スモークの結果が付きます。まずはこれを緑にしてください。
- 手元でも `npm test` と `npm run lint` を回し、結果を PR に貼ると、本体 CI
  再実行（メンテナがこのリポジトリ内ブランチから実施）までのレビューがスムーズです。

---

## 7. よくある落とし穴

- **`npm run certify` が ENOENT で落ちる** → VM wasm 未ビルド。`npm run build:vm` を先に。
- **`cargo test` が "0 tests"** → wasm32 既定ターゲットのため。`npm run test:vm` を使う。
- **ブラウザ e2e が「ブラウザがない」で落ちる** → `npx playwright install chromium`。
  macOS self-hosted では `--with-deps` は使いません（apt 前提で Linux 専用）。
- **カスタム `TS2VAULT_KEY_B` でテストが壊れる** → CI/テストでは未設定に（§3）。
- **lint が通らない** → `npm run format`（JS 整形）/ `cargo fmt`（Rust）で自動修正してから
  `npm run lint` を再実行。
