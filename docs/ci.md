# CI・ヘッドレス実行ガイド

ts2vault の検証スイートを **CI・コンテナ・ヘッドレス環境**で回すための実務ガイドです。
何をどの順で実行すれば手元と CI が一致するか、必要な前提・環境変数・落とし穴をまとめます。

English: **[ci.en.md](ci.en.md)** ／ 開発フローの入口は [../CONTRIBUTING.md](../CONTRIBUTING.md)。

---

## 1. CI ワークフロー

ジョブはすべて **GitHub ホストランナー**で動きます（公開リポジトリは無料）。

| ワークフロー | ランナー | トリガ | 回すもの |
| --- | --- | --- | --- |
| **`ci.yml`** | ubuntu | main / develop への push、**全 PR（fork 含む）** | lint / test / fuzz（2000 シード）/ browser e2e（パッケージは Chromium・Firefox・WebKit）/ install（クイックスタートと CLI の手順の実行）/ package（下の `release-artifacts.yml`）。main では、すべて成功したあとに release（新しいバージョンのタグと GitHub Release の作成） |
| **`obfuscated.yml`** | ubuntu **arm64** + Docker | **週次 + 手動のみ** | LLVM パスで難読化した VM のビルド、ランタイムスイート、復号済みコードがメモリに残らないかのテスト |
| **`pages.yml`** | ubuntu | main への push、手動 | プレイグラウンドの公開 |
| **`release-artifacts.yml`** | ubuntu | `ci.yml` から毎回、手動 | 公開の準備: まだタグのないバージョンの tarball と Release の本文を作る。タグがあれば数秒で終わる。公開はしない |

- **`ci.yml` は push でも fork の PR でも同じ 6 ジョブを回します。** fork 用の縮小版はありません。
  `release` だけは main への push 専用で、PR では skipped と表示されます。
- **新しいバージョンを main にマージすると、CI の成功後に公開されます。** 手順は
  [releasing.md](releasing.md) を参照してください。
- `ci.yml` は**シークレットを読みません**。トリガは `pull_request` です（ベース側の権限で動く
  `pull_request_target` は使いません）。権限は `contents: read` だけです。例外は、タグと Release を
  作る `release` ジョブの `contents: write` で、このジョブではリポジトリのコードも依存パッケージも
  実行しません。
- PR に新しい push をすると、その PR の古い実行は中断されます。main / develop への push の
  実行は中断されないので、どの push にも結果が残ります。
- **main には、PR からしか変更を入れられません。** 6 ジョブがすべて成功するまで、GitHub がマージを
  止めます（リポジトリの設定の Rulesets）。必須のチェックはジョブの名前で登録してあります。ジョブを
  増やしたり名前を変えたりするときは、登録も直してください。古い名前が残ると、どの PR もマージ
  できなくなります。
- **install ジョブは、[quickstart.md](quickstart.md) と [cli.md](cli.md)、その英語版の手順を
  そのまま実行します。** コマンドとコードはページから取り出すので、手順を変えるときは
  ページだけを直せば済みます。アプリは npm にある最新の `create-vite` 9 系で作るため、上流の
  新しいリリースで失敗することもあります。そのときは、読者の手元でも同じことが起きています。
- アクションはすべてコミット SHA で固定しています。更新するときは SHA と横のバージョン
  コメントを一緒に変えてください。

### メンテナ向け: self-hosted ランナーを登録しない

ジョブをホストランナーへ移すだけでは、自分のマシンは守れません。`pull_request` では
**PR 側のワークフローファイル**が実行されるため、fork の PR は
`runs-on: [self-hosted, ...]` を指定したワークフローを自分で追加できます。self-hosted
ランナーがこの公開リポジトリに**登録されている限り**、そのジョブは届きえます。
`ci.yml` に何を書いても防げません。

- 登録があれば削除します（Settings → Actions → Runners）。公開リポジトリである間は
  再登録しません。確認: `gh api repos/daiki-moritake/ts2vault/actions/runners --jq .total_count`
  が `0`。
- 削除が済むまでは、Settings → Actions → General の fork PR の承認設定を
  **"Require approval for all external contributors"** にし、承認する前に PR の `.github/**` の
  差分を必ず読みます。既定の設定では、一度でもマージされた人の PR は承認なしで動きます。

---

## 2. まるごと再現する（最短）

CI が見ているものは、ローカル／コンテナでも同じコマンドで再現できます。

```bash
# 前提: Node.js ≥ 20、Rust(stable) + wasm32-unknown-unknown ターゲット
#       （rustup があれば target/clippy/rustfmt は自動で入ります）

npm ci               # ワークスペースを lockfile どおりに一括セットアップ（ルートで一度）
npm run build:vm     # VM を wasm32 にビルド（JS スイートより前に必須）
npm test             # build:vm → Rust テスト → JS スイート（compiler/plugin/runtime）
npm run lint         # prettier --check + eslint + rustfmt --check + clippy -D warnings
```

`npm test` は内部で `build:vm` を先に走らせます。個別に回すなら §4 を参照。fuzz、ブラウザ e2e、
クイックスタートと CLI の手順の実行は `npm test` に含まれません（§4）。

ts2vault 自体の依存は、CI では `npm ci` だけで入れます。`package.json` と `package-lock.json` が食い違うと失敗するので、
依存を変えたら `npm install` で lockfile を更新し、一緒にコミットしてください。

---

## 3. 前提と環境変数

### 必要なツール

- **Node.js ≥ 20**（ワークスペースは ESM + 組み込みテストランナー `node --test`）。
- **Rust（stable）** と **`wasm32-unknown-unknown`** ターゲット（＋ `clippy` / `rustfmt`）。
  `rustup` があれば、`rust-toolchain.toml` に従ってターゲット/コンポーネントは自動導入。
- デモの e2e と `npm run test:install` を回すなら **Playwright の Chromium**（`npx playwright install chromium`）。
  パッケージの e2e（`npm run test:e2e:packages`）には **Firefox と WebKit** も使います
  （`npx playwright install chromium firefox webkit`）。
  Linux では `--with-deps` を付けると、必要なシステムライブラリも入ります（要 sudo）。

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
npm run test:runtime      # ランタイム（実 wasm e2e：JS と Rust がバイト一致することを検査）
npm run test:js           # 上記 3 つの JS スイートをまとめて

# Lint（CI の lint ジョブ相当。PR 前に必ず緑に）
npm run lint              # prettier --check + eslint(0 warnings) + rustfmt --check + clippy -D warnings
npm run format            # JS/MJS を prettier --write で自動整形

# 差分ファジング（CI の fuzz ジョブ相当）
node packages/compiler/fuzz/run.mjs                 # 既定 400 シード
FUZZ_COUNT=2000 FUZZ_START=1 FUZZ_JOBS=4 FUZZ_MIN_OK=0.4 \
  node packages/compiler/fuzz/run.mjs               # CI と同じ規模（開始シードは §5）
#   失敗時は再現シードを表示 → node packages/compiler/fuzz/run.mjs 1 <seed>

# ブラウザ e2e（CI の browser ジョブ相当。Playwright が必要）
npm run test:e2e:all      # React + Vue + Svelte デモ + プレイグラウンド + パッケージ
npm run test:e2e:packages # パッケージだけ: 読み込み・Worker・ピクセル（packages/*/e2e）。3 ブラウザ
npm run test:e2e:packages -- --project=chromium   # 1 つのブラウザだけ（firefox / webkit も可）

# クイックスタートと CLI の手順の実行（CI の install ジョブ相当。Playwright とネットワークが必要）
npm run test:install                      # 日本語・英語の全手順。8 コアの Mac で約 2 分
npm run test:install -- ja react          # 日本語の React の手順だけ
npm run test:install -- --keep en vue     # 作ったアプリを消さずに残す

# 測定三部作（手元で 1 コマンド再現できる検証）
npm run certify           # 等価性証明書（別に書いた解釈器との差分 + Z3 SMT）。要 build:vm
npm run deobf-cost        # 解析コスト指標（難読化が既定ビルドに加える命令数）
npm run protection-report # 保護レポート（適用難読化の集計）
```

---

## 5. fuzz のチューニング（環境変数）

`packages/compiler/fuzz/run.mjs` は環境変数で制御できます（CLI 引数が優先）：

| 変数 | 既定 | 意味 |
| --- | --- | --- |
| `FUZZ_COUNT` | 400 | 実行するシード数（CLI 第 1 引数が優先） |
| `FUZZ_START` | 1 | 最初のシード（CLI 第 2 引数が優先）。CI は run 番号 N に対して `N*2000+1` を使い、実行どうしのシードが重ならない |
| `FUZZ_TICKS` | 150 | 1 プログラムあたりの比較 tick 数 |
| `FUZZ_JOBS` | 1 | 同時に動かすプロセス数。CI は、ランナーのコア数に合わせて `4`。変わるのは時間だけで、検査の内容と報告は同じ |
| `FUZZ_MIN_OK` | （未設定） | ジェネレータ縮退ガード。**1 未満なら比率**（例 `0.4`＝比較 tick の 40%）、1 以上なら絶対数。下回ると exit 3 |

終了コードで、何が見つかったかが分かります：

| 終了コード | 意味 |
| --- | --- |
| 0 | すべて一致し、わざと壊したプログラムもすべて正しい位置で拒否された |
| 1 | 参照インタプリタと VM の結果が違う（`MISMATCH`）、または、壊したプログラムをコンパイラが受け入れたか、違う位置のエラーを出した（`NOT REFUSED`）か、検査のプログラム自体が途中で落ちた（`CRASHED`） |
| 2 | 正しいプログラムをコンパイラが拒否した |
| 3 | 検査の中身が薄い。モジュールに収まらないプログラムが多すぎる（シード数の 1% と 5 個の、大きい方を超えた）か、`FUZZ_MIN_OK` を下回ったか、数値でない値や 0 シードを指定した |

ミスマッチが出ると、再現用の正確なシードが表示されます：
`node packages/compiler/fuzz/run.mjs 1 <seed>` で 1 件だけ再実行できます。複数のシードが失敗する
ときに表示されるのは、`FUZZ_JOBS` の値にかかわらず、いちばん小さいシードです。CI で同じ run を
re-run した場合も run 番号は変わらないので、同じシードが回ります。

---

## 6. fork からの貢献

- fork の PR でも `ci.yml` の **6 ジョブがすべて走ります**。中身は push のときと同じです。
- fork の PR の CI は、メンテナが実行を承認してから始まります（GitHub の設定）。新しい push の
  あとも同じです。待っている間は失敗ではありません。
- 手元で `npm test` と `npm run lint` を回しておくと、往復が減ります。

---

## 7. よくある落とし穴

- **`npm run certify` が ENOENT で落ちる** → VM wasm 未ビルド。`npm run build:vm` を先に。
- **`npm ci` が "Missing: ... from lock file" で落ちる** → lockfile が古い。`npm install` で
  更新してコミットする。
- **ブラウザ e2e が「ブラウザがない」で落ちる** → `npx playwright install chromium firefox webkit`。
  共有ライブラリが足りないと言われたら（Linux）、`--with-deps` を付ける。
- **Linux の Firefox だけが `webgl2 unavailable` で落ちる** → 画面のない環境では、Firefox は WebGL を
  使えません。CI と同じように `xvfb-run --auto-servernum npm run test:e2e:packages` で実行する。
- **カスタム `TS2VAULT_KEY_B` でテストが壊れる** → CI/テストでは未設定に（§3）。
- **lint が通らない** → `npm run format`（JS 整形）/ `cargo fmt`（Rust）で自動修正してから
  `npm run lint` を再実行。
