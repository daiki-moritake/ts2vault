# リリース手順（メンテナ向け）

ts2vault の 3 パッケージ（`@ts2vault/compiler` / `@ts2vault/runtime` / `@ts2vault/vite`）の
新しいバージョンを出す手順です。

English: **[releasing.en.md](releasing.en.md)**

> **`main` にマージできる人だけが行えます。** 今のところ、パッケージは npm に公開しません
> （`private: true`）。リリースとは、`main` のコミットに**タグ**を付け、CI が作った 3 つの
> tarball を添付した **GitHub Release** を作ることです。npm への公開は、そう決めたときに行う
> 追加の手順です（[5](#5-npm-に公開する場合)）。

タグと Release は、CI が作ります。**新しいバージョンを `main` にマージすることが、公開の操作です。**

```text
npm run release:prepare 0.2.0 → リリース PR → マージ → main の CI が成功 → タグと Release ができる
```

CI は、`main` に push があるたびに、パッケージのバージョンのタグ（`v0.2.0` など）があるかを
調べます。なければ、そのバージョンを公開します。あれば何もしません。

---

## 1. リリース PR を作る

[セマンティックバージョニング](https://semver.org/lang/ja/)に従ってバージョンを決め、次を
実行します。

```bash
git switch main && git pull
npm run release:prepare 0.2.0
```

次の変更をまとめて行います。コミットはしません。

- 3 パッケージのバージョンと lockfile を更新します。
- `@ts2vault/vite` が依存する `@ts2vault/compiler` を、**同じバージョンだけ**にします（`^` なし）。
  プラグインに同梱した VM と、その VM 向けに暗号化するコンパイラは、同じリリースのものでなければ
  ならないからです。
- `CHANGELOG.md` と `CHANGELOG.en.md` の `[Unreleased]` を、新しいバージョンの節にします。空なら、
  何も変更せずに止まります。

CHANGELOG を読み直して、必要なら直します。**この節が、そのまま Release の本文になります**
（日本語、英語の順）。別の文章にしたいときは、`docs/releases/v0.2.0.md` に書いておくと、そちらが
使われます。できあがりは `node scripts/release-notes.mjs` で確認できます。

npm に公開するリリースなら、ここで 3 パッケージの `private` も外します
（[5](#5-npm-に公開する場合)）。

最後に、PR を作ります。

```bash
git switch -c release/v0.2.0
git add docs/releases      # 自分で書いた本文があれば、ここで入る
git commit -am "chore(release): v0.2.0"
git push -u origin release/v0.2.0
gh pr create --fill
```

---

## 2. 予行を確かめて、マージする

PR の CI では、`package` ジョブが公開の予行をします。本番と同じ手順で tarball と本文を作り、中身を
調べて、`ts2vault-release` という成果物にします。本文は、実行結果のページにも出ます。PR の段階では
何も公開しません。

問題がなければマージします。`main` の CI がすべて成功すると（15 分ほど）、`release` ジョブがタグと
Release を作ります。

> **Release ができるまで、次の PR はマージしないでください。** 公開するのは、`main` の最新の
> コミットだけです。先に次の PR をマージすると、その変更も入った状態で公開されます。

---

## 3. できた Release を確かめる

```bash
gh release view v0.2.0
gh release download v0.2.0 -D ../ts2vault-v0.2.0
git switch main && git pull
node scripts/check-release.mjs --tag v0.2.0 --tarballs ../ts2vault-v0.2.0
```

Rust のない人は、この Release の「Assets」から導入します
（[quickstart.md](quickstart.md#rust-なしで試す)）。

---

## 4. うまくいかなかったとき

| 起きたこと | すること |
| --- | --- |
| `main` の CI が失敗した | 何も公開されていません。ダウンロードの失敗など、コードと関係のない原因なら、実行のページで **Re-run failed jobs** を選びます。コードが原因なら、直す PR をマージすると、その CI が公開します |
| `release` ジョブだけが失敗した | ふつうは、タグも Release も残りません。実行のページで **Re-run failed jobs** を選びます |
| タグはあるのに、Release がない | 公開の途中で GitHub 側のエラーが起きると、こうなることがあります。まず上の行のとおりに再実行します。`main` が先に進んでいて公開されないときは、`git push origin :refs/tags/v0.2.0` でタグを消し、`main` の最新の CI で **Re-run all jobs** を選びます |
| `release` ジョブが「main has moved on」と表示して終わった | 次のコミットの CI が公開します |
| 公開した中身に間違いがあった | 直して、**次のバージョン**を出します |
| 本文だけを直したい | GitHub の Release のページで編集します |

- **Release のあるタグを消したり、付け替えたりしないでください。** 消すと「まだ公開していない
  バージョン」に戻るので、次に `main` の CI が成功したときに、同じ番号で別の中身が公開されます。
- 手でタグを付けないでください。CI はそのバージョンを公開済みとみなし、Release を作りません。

tarball だけを試したいときは、次のどちらかを使います。どちらも、何も公開しません。

```bash
gh workflow run release-artifacts.yml     # GitHub で作る。成果物は 30 日で消える
```

```bash
npm ci                                    # 手元で作る
npm run build:vm                          # Rust が必要
mkdir -p ../ts2vault-pkgs
npm pack -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite \
  --pack-destination ../ts2vault-pkgs
```

`TS2VAULT_KEY_B` は設定しないでください。配布する VM は、公開の既定鍵でビルドします。次のどれかに
当てはまると、`@ts2vault/vite` の pack は失敗します。VM wasm がない、独自の `TS2VAULT_KEY_B` で
ビルドされていて既定鍵のモジュールを開けない、手元の Rust のソースからできるものと一致しない（古い）。
最後の確認のために、`npm pack` は一時フォルダで VM をもう一度ビルドします。

---

## 5. npm に公開する場合

公開は**取り消せません**。一度使ったバージョン番号は、二度と使えません。

1. **リリース PR（手順 1）で `private` を外します。** ルートの `package.json` は
   `private: true` のままにします。

   ```bash
   npm pkg delete private -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite
   ```

2. マージして、Release ができるのを待ちます（手順 2）。できたら、tarball を手順 3 のとおりに
   ダウンロードします。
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
   同じです）。止まったときは、リリース PR で `private` を外し忘れています。tarball を直接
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

- [ ] `npm run release:prepare` を実行し、CHANGELOG（日英）を読み直した
- [ ] リリース PR の CI が成功し、`package` ジョブの本文と tarball を確かめた
- [ ] マージし、Release ができるまで次の PR をマージしなかった
- [ ] Release に 3 つの `.tgz` があり、`check-release.mjs --tag --tarballs` が OK
- [ ] （npm に公開する場合）同じ tarball を compiler → runtime → vite の順に公開し、文書を更新
