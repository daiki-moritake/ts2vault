# リリース手順（メンテナ向け）

ts2vault の 3 パッケージ（`@ts2vault/compiler` / `@ts2vault/runtime` /
`@ts2vault/vite`）を npm に公開する手順と、バージョンタグ／GitHub Release の作り方です。

English: **[releasing.en.md](releasing.en.md)**

> **これはオーナー専用の操作です。** npm トークンと、`private: true` を外す判断・バージョン
> 決めが必要です。CI は[リリース成果物ワークフロー](../.github/workflows/release-artifacts.yml)で
> **公開せずに** tarball を生成・検証するだけです（誰でも成果物を落として検証できます）。

---

## 0. 公開前のおさらい（現状）

- 3 パッケージはいずれも `private: true` ＋ `publishConfig.access: "public"`、バージョンは
  `0.1.0`。ルート（`ts2vault-monorepo`）は `0.0.0` で**公開しません**。
- `@ts2vault/vite` は VM wasm を**同梱して**配布します。wasm は gitignore 済みの
  ビルド成果物なので、**pack/publish の前に必ず `npm run build:vm`** が要ります。
  プラグインの `prepack`（`scripts/copy-wasm.mjs`）が crate のビルド結果を
  `packages/vite-plugin/wasm/` にコピーします。
- 依存順：`@ts2vault/vite` → `@ts2vault/compiler`、`@ts2vault/runtime` は独立。
  **公開は compiler → runtime → vite の順**が安全です（vite が compiler に依存）。

---

## 1. バージョンを決める

セマンティックバージョニングに従います。初回公開は `0.1.0` のままで構いません。

```bash
# 3 パッケージのバージョンを揃える場合（例：0.1.0 のまま初回公開）
# 変更するなら各 package.json の "version" を手で合わせるか、npm version を使う
npm version --workspaces --no-git-tag-version <newversion>   # 任意
```

> `@ts2vault/vite` の `dependencies["@ts2vault/compiler"]` のレンジ（`^0.1.0`）も、
> バージョンを上げたら整合させてください。

---

## 2. `private: true` を外す

npm は `private: true` のパッケージを公開できません。**公開するパッケージだけ** `private`
を外します（ルートは `private: true` のまま）。

```jsonc
// packages/{compiler,runtime,vite-plugin}/package.json
{
  // "private": true,   ← 削除、または false に
  "publishConfig": { "access": "public" }
}
```

---

## 3. ビルドして検証する

```bash
npm install
npm run build:vm          # VM を wasm32 にビルド（vite の同梱 wasm の元）
npm test                  # Rust + JS スイート（公開する成果物が緑であること）
npm run lint              # prettier / eslint / rustfmt / clippy
```

### tarball の中身を確認（公開と同じ成果物）

```bash
npm pack -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite \
  --pack-destination /tmp/ts2vault-pkgs
# vite の tarball に VM wasm が入っているか必ず確認
tar tzf /tmp/ts2vault-pkgs/ts2vault-vite-*.tgz | grep 'package/wasm/ts2vault_vm.wasm'
```

> CI の `release-artifacts.yml` は、この pack と wasm 同梱チェックを自動で行い、
> 3 つの `.tgz` を成果物としてアップロードします（手動 or `v*` タグで起動、**公開はしない**）。
> ローカルに Rust を入れずに成果物を検証したいときはこのワークフローの成果物を使えます。

---

## 4. 公開する

```bash
npm login                 # 初回のみ（npm の認証）
# 依存順に公開（vite は compiler に依存）
npm publish -w @ts2vault/compiler
npm publish -w @ts2vault/runtime
npm publish -w @ts2vault/vite
# それぞれ prepack が走り、vite には wasm が同梱される
```

> **確認**：公開後、クリーンな場所で `npm i -D @ts2vault/vite @ts2vault/runtime` し、
> `wasm: "plain"`（既定）で箱出し動作することを確認してください（quickstart の手段 A が
> `npm i` に置き換わります）。

---

## 5. git タグと GitHub Release

```bash
git tag -a v0.1.0 -m "ts2vault v0.1.0"
git push origin v0.1.0
```

- `v*` タグの push で `release-artifacts.yml` が成果物を生成します（公開はしない）。
- GitHub Release は Web UI または `gh release create v0.1.0` で作成し、
  [CHANGELOG.md](../CHANGELOG.md) の該当節を本文に転記します。
- Release ノートのドラフトは別途用意できます（CHANGELOG の最新節がそのまま下地になります）。

---

## 6. 公開後にドキュメントを更新

- `docs/quickstart.md` / `.en.md` の「npm 未公開」注記（手段 A〜C）を、公開済みの
  `npm i -D @ts2vault/vite @ts2vault/runtime` に差し替え。
- `README.md` / `.en.md` のステータス（「npm 未公開」）を更新。
- CLI（`ts2vault`、[cli.md](cli.md)）を同梱している場合は、`@ts2vault/compiler` の `bin`
  が公開物に含まれることを確認（`files` に `bin` が入っていること）。

---

## チェックリスト

- [ ] バージョンを決定（3 パッケージ整合、vite の compiler 依存レンジも）
- [ ] 公開パッケージの `private: true` を除去（ルートは残す）
- [ ] `npm run build:vm` → `npm test` → `npm run lint` が緑
- [ ] `npm pack` の vite tarball に `package/wasm/ts2vault_vm.wasm` がある
- [ ] compiler → runtime → vite の順に `npm publish`
- [ ] クリーン環境で箱出しインストールを確認
- [ ] `v<version>` タグ + GitHub Release（CHANGELOG 転記）
- [ ] quickstart / README のインストール注記を公開済みに更新
