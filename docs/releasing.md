# リリース手順（メンテナ向け）

ts2vault の 3 パッケージ（`@ts2vault/compiler` / `@ts2vault/runtime` / `@ts2vault/vite`）の
新しいバージョンを出す手順です。

English: **[releasing.en.md](releasing.en.md)**

> **これはオーナー専用の操作です。** 今のところ、パッケージは npm に公開しません
> （`private: true`）。リリースとは、`main` のコミットに**タグ**を付け、CI が作った 3 つの
> tarball を **GitHub Release に添付する**ことです。npm への公開は、そう決めたときに行う
> 追加の手順です（[5](#5-npm-に公開する場合)）。

流れは次のとおりです。**タグは必ず、リリースの変更を `main` にマージした後に付けます。**
順番を逆にすると、タグが指すコミットに、そのリリースの変更が入りません。

```text
リリース PR をマージ → main のそのコミットにタグ → CI が tarball を作る → GitHub Release に添付
```

例ではバージョンを `0.2.0` としています。初回は `0.1.0` で、パッケージはすでに `0.1.0` なので、
手順 1 のバージョン変更は不要です。

---

## 1. リリース PR を作ってマージする

[セマンティックバージョニング](https://semver.org/lang/ja/)に従ってバージョンを決め、
ブランチで 3 パッケージだけを更新します。

```bash
git switch main && git pull
git switch -c release/v0.2.0

npm version 0.2.0 --no-git-tag-version --no-workspaces-update \
  -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite
npm pkg set "dependencies[@ts2vault/compiler]=0.2.0" -w @ts2vault/vite
npm install --package-lock-only

node scripts/check-release.mjs    # 3 つのバージョンと、vite の依存が揃っているか
```

- `@ts2vault/vite` は、`@ts2vault/compiler` の**同じバージョンだけ**に依存します。`^` は付けません。
  プラグインに同梱した VM と、その VM 向けに暗号化するコンパイラは、同じリリースのものでなければ
  ならないからです。`^` があると、npm が新しいコンパイラと組み合わせることがあり、モジュールの
  形式が変わっていれば開けません。`check-release.mjs` が確かめます。
- `--workspaces` は使いません。デモのバージョンまで変わるうえ、まだ公開していない
  `@ts2vault/compiler` を npm に探しに行って失敗します。
- `CHANGELOG.md` と `CHANGELOG.en.md` の `[Unreleased]` を、新しいバージョンの節にします。
- npm に公開するリリースなら、ここで 3 パッケージの `private` も外します
  （[5](#5-npm-に公開する場合)）。

手元で確認します。`TS2VAULT_KEY_B` は設定しないでください。配布する VM は公開の既定鍵で
ビルドします。

```bash
npm ci
npm test                  # VM のビルド、Rust と JS のテスト
npm run lint
npm run test:install      # クイックスタートどおりに導入し、ブラウザで動くか
```

変更をコミットして PR にし、CI が通ったらマージします。

```bash
git add package-lock.json packages/*/package.json CHANGELOG.md CHANGELOG.en.md
git commit -m "chore(release): v0.2.0"
```

---

## 2. マージされたコミットにタグを付ける

```bash
git switch main && git pull
node scripts/check-release.mjs --tag v0.2.0    # このコミットに v0.2.0 を付けてよいか
git tag -a v0.2.0 -m "ts2vault v0.2.0"
git push origin v0.2.0
```

`v*` タグの push で
[`release-artifacts.yml`](../.github/workflows/release-artifacts.yml) が動きます。タグと
パッケージのバージョンが違えば失敗します。合っていれば、テストを通し、tarball を作り、中身
（ライセンス・README・プラグインの VM wasm）を確認して、ワークフローの成果物としてアップロード
します。**npm への公開も、Release の作成もしません。**

---

## 3. tarball をダウンロードして試す

```bash
gh run list --workflow release-artifacts.yml --limit 3     # 実行の番号を調べる
gh run download <run-id> -n ts2vault-tarballs -D ../ts2vault-v0.2.0
node scripts/check-release.mjs --tag v0.2.0 --tarballs ../ts2vault-v0.2.0
```

ワークフローの成果物は 30 日で消え、ダウンロードには GitHub へのログインが必要です。
利用者に渡すのは、次の Release に添付したほうです。

tarball は手元でも作れます。npm は出力先のフォルダを作らないので、先に作ります。

```bash
npm run build:vm
mkdir -p ../ts2vault-pkgs
npm pack -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite \
  --pack-destination ../ts2vault-pkgs
```

次のどれかに当てはまると、`@ts2vault/vite` の pack は失敗します。VM wasm がない、独自の
`TS2VAULT_KEY_B` でビルドされていて既定鍵のモジュールを開けない、手元の Rust のソースから
できるものと一致しない（古い）。最後の確認のために、`npm pack` は一時フォルダで VM をもう一度
ビルドします。そのため、pack にも Rust が必要です。

---

## 4. GitHub Release を作り、tarball を添付する

自動化していません。3 つの tarball を**手で添付**します。`notes.md` には
[CHANGELOG.md](../CHANGELOG.md) の該当する節を貼り付けておきます。

```bash
gh release create v0.2.0 --verify-tag --title "ts2vault v0.2.0" \
  --notes-file notes.md ../ts2vault-v0.2.0/*.tgz
```

ブラウザなら、Releases → Draft a new release でタグを選び、3 つの `.tgz` を添付欄に
ドロップします。

最後に、Release のページの「Assets」に 3 つとも並んでいることを確認します。Rust のない人は、
ここから導入します（[quickstart.md](quickstart.md#rust-なしで試す)）。

---

## 5. npm に公開する場合

公開は**取り消せません**。一度使ったバージョン番号は、二度と使えません。

1. **リリース PR（手順 1）で `private` を外します。** ルートの `package.json` は
   `private: true` のままにします。

   ```bash
   npm pkg delete private -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite
   ```

2. 手順 2〜4 のとおりにタグを付け、Release を作ります。
3. **Release に添付したものと同じファイル**を公開します。順番は compiler → runtime → vite です
   （vite が compiler に依存するため）。

   ```bash
   npm login
   npm publish ../ts2vault-v0.2.0/ts2vault-compiler-0.2.0.tgz
   npm publish ../ts2vault-v0.2.0/ts2vault-runtime-0.2.0.tgz
   npm publish ../ts2vault-v0.2.0/ts2vault-vite-0.2.0.tgz
   ```

   先に `--dry-run` を付けて実行すると、公開される内容だけを確認できます。ただし、npm が
   受け付けるかどうかまでは分かりません。たとえば `private: true` が残っていても、`--dry-run`
   では何も言われず、本番の `npm publish` が `EPRIVATE` で止まります（tarball を指定した場合も
   同じです）。止まったときは、タグを付ける前に `private` を外し忘れています。tarball を直接
   書き換えず、`private` を外して新しいリリースを作ってください。

4. 空のフォルダで `npm i -D @ts2vault/vite && npm i @ts2vault/runtime` を実行し、
   [quickstart.md](quickstart.md) のアプリが動くことを確認します。
5. 「まだ npm にない」という記述を直します。対象は `README`・`CHANGELOG`・`docs/quickstart`・
   `docs/getting-started`・`docs/architecture`・`docs/releasing` の日英両方です。次のコマンドで
   探せます（上の手順 1 の「まだ公開していない」のように、直さなくてよい行も出ます）。

   ```bash
   grep -rnE "未公開|まだ npm|npm に公開しません|npm 公開後|not (yet )?on npm|not published to npm|once published|unpublished" README* CHANGELOG* docs
   ```

   あわせて、`docs/quickstart` と `docs/cli` の tarball を使うインストール手順を、npm からの
   `npm install` に置き換えます。

---

## チェックリスト

- [ ] リリース PR：3 パッケージのバージョン、vite の依存（同じバージョン、`^` なし）、lockfile、CHANGELOG（日英）
- [ ] `npm test`・`npm run lint`・`npm run test:install` が成功
- [ ] PR をマージし、**マージ後の `main`** で `check-release.mjs --tag` が OK
- [ ] タグを push し、`release-artifacts.yml` が成功
- [ ] tarball をダウンロードし、`check-release.mjs --tag --tarballs` が OK
- [ ] GitHub Release を作成し、3 つの `.tgz` を添付
- [ ] （npm に公開する場合）同じ tarball を compiler → runtime → vite の順に公開し、文書を更新
