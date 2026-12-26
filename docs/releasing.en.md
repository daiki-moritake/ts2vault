# Releasing (for maintainers)

How to release a new version of ts2vault's three packages (`@ts2vault/compiler` /
`@ts2vault/runtime` / `@ts2vault/vite`).

日本語: **[releasing.md](releasing.md)**

> **Only people who can merge into `main` can do this.** For now the packages are not published to
> npm (`private: true`). A release is a **tag** on a commit of `main`, plus a **GitHub Release** with
> the three tarballs that CI built. Publishing to npm is an extra step, for when that is decided
> ([5](#5-publish-to-npm-only-when-decided)).

CI creates the tag and the Release. **Merging a new version into `main` is what publishes it.**

```text
npm run release:prepare 0.2.0 → release PR → merge → CI passes on main → tag and Release appear
```

On every push to `main`, CI looks for the tag of the packages' version, such as `v0.2.0`. If there is
none, it releases that version. If there is one, it does nothing.

---

## 1. Open a release PR

Pick the version by [semantic versioning](https://semver.org/), and run:

```bash
git switch main && git pull
npm run release:prepare 0.2.0
```

This makes all of the following changes. It does not commit them.

- It updates the version of the three packages, and the lockfile.
- It makes `@ts2vault/vite` depend on **exactly the same version** of `@ts2vault/compiler`, without a
  `^`. The VM in the plugin and the compiler that encrypts for it have to come from one release.
- It turns `[Unreleased]` in `CHANGELOG.md` and `CHANGELOG.en.md` into the section of the new version.
  If there is nothing in it, the command stops without changing anything.

Read the changelogs again and improve them if needed. **This section becomes the text of the
Release**, Japanese first, then English. If you want another text, write it to
`docs/releases/v0.2.0.md`, and that is used instead. `node scripts/release-notes.mjs` prints the
result.

If this release goes to npm, also remove `private` from the three packages here
([5](#5-publish-to-npm-only-when-decided)).

Then open the PR:

```bash
git switch -c release/v0.2.0
git add docs/releases      # takes in a text of your own, if you wrote one
git commit -am "chore(release): v0.2.0"
git push -u origin release/v0.2.0
gh pr create --fill
```

---

## 2. Check the rehearsal, and merge

In the CI of the PR, the `package` job rehearses the release. It builds the tarballs and the text the
way the real release does, checks them, and uploads them as the artifact `ts2vault-release`. The text
is also on the page of the run. Nothing is published from a PR.

If all is well, merge. Once all of CI has passed on `main` (about 15 minutes), the `release` job
creates the tag and the Release.

> **Do not merge another PR until the Release is there.** Only the newest commit of `main` is
> released. If you merge another PR first, its changes are part of the release.

---

## 3. Check the Release

```bash
gh release view v0.2.0
gh release download v0.2.0 -D ../ts2vault-v0.2.0
git switch main && git pull
node scripts/check-release.mjs --tag v0.2.0 --tarballs ../ts2vault-v0.2.0
```

People without Rust install from the "Assets" of this Release
([quickstart.en.md](quickstart.en.md#try-it-without-rust)).

---

## 4. If something goes wrong

| What happened | What to do |
| --- | --- |
| CI failed on `main` | Nothing was published. If the cause is outside the code, such as a failed download, choose **Re-run failed jobs** on the page of the run. Otherwise merge a PR that fixes it, and its CI run publishes |
| Only the `release` job failed | Normally it leaves no tag and no Release. Choose **Re-run failed jobs** on the page of the run |
| There is a tag, but no Release | An error at GitHub in the middle of publishing can cause this. First run the job again, as in the row above. If `main` has moved on and nothing is published, delete the tag with `git push origin :refs/tags/v0.2.0`, and choose **Re-run all jobs** on the newest CI run of `main` |
| The `release` job ended with "main has moved on" | The CI run of the next commit publishes |
| Something in the published files is wrong | Fix it and release the **next version** |
| Only the text needs a correction | Edit it on the page of the Release on GitHub |

- **Do not delete or move a tag that has a Release.** Without its tag, the version counts as not
  released, and the next time CI passes on `main`, other contents are published under the same number.
- Do not create a tag by hand. CI then takes the version for released, and creates no Release.

If you only want to try the tarballs, use one of these. Neither publishes anything.

```bash
gh workflow run release-artifacts.yml     # on GitHub; the artifact disappears after 30 days
```

```bash
npm ci                                    # on your machine
npm run build:vm                          # needs Rust
mkdir -p ../ts2vault-pkgs
npm pack -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite \
  --pack-destination ../ts2vault-pkgs
```

Leave `TS2VAULT_KEY_B` unset: the VM that is distributed is built with the public default key. Packing
`@ts2vault/vite` fails if there is no VM wasm, if it was built with a private `TS2VAULT_KEY_B` and so
cannot open a module with the default key, or if it is not what the Rust sources in the checkout give.
For that last check, `npm pack` builds the VM once more in a temporary folder.

---

## 5. Publish to npm (only when decided)

Publishing **cannot be undone**. A version number that was used once can never be used again.

1. **Remove `private` in the release PR (step 1).** Keep `private: true` in the root
   `package.json`.

   ```bash
   npm pkg delete private -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite
   ```

2. Merge it and wait for the Release (step 2). Then download the tarballs as in step 3.
3. Publish **the same files that are attached to the Release**, in the order compiler → runtime →
   vite (vite depends on compiler).

   ```bash
   npm login
   npm publish ../ts2vault-v0.2.0/ts2vault-compiler-0.2.0.tgz
   npm publish ../ts2vault-v0.2.0/ts2vault-runtime-0.2.0.tgz
   npm publish ../ts2vault-v0.2.0/ts2vault-vite-0.2.0.tgz
   ```

   Run it with `--dry-run` first to see what would be published. A dry run does not show whether
   npm will accept the package. In particular it says nothing about a `private: true` that is still
   there, but the real `npm publish` then stops with `EPRIVATE`, for a tarball too. If that happens,
   `private` was not removed in the release PR. Do not edit the tarballs: remove it and make a new
   release.

4. In an empty folder, run `npm i -D @ts2vault/vite && npm i @ts2vault/runtime`, and check that the
   app from [quickstart.en.md](quickstart.en.md) works.
5. Correct the notes that say the packages are not on npm, in both languages of `README`,
   `CHANGELOG`, `docs/quickstart`, `docs/getting-started`, `docs/architecture` and `docs/releasing`.
   This finds them (it also finds the word "unpublished" where it is right, such as in step 1 above):

   ```bash
   grep -rnE "未公開|まだ npm|npm に公開しません|npm 公開後|not (yet )?on npm|not published to npm|once published|unpublished" README* CHANGELOG* docs
   ```

   Then replace the install steps in `docs/quickstart` and `docs/cli`, which use tarballs, with
   `npm install` from npm.

---

## Checklist

- [ ] `npm run release:prepare` run, and the CHANGELOG read again in both languages
- [ ] CI passed on the release PR, and the text and the tarballs of its `package` job are right
- [ ] Merged, and no other PR merged until the Release was there
- [ ] The Release has the three `.tgz` files, and `check-release.mjs --tag --tarballs` is OK
- [ ] (If publishing to npm) the same tarballs published in the order compiler → runtime → vite,
      and the docs updated
