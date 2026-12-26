# Releasing (for maintainers)

How to release a new version of ts2vault's three packages (`@ts2vault/compiler` /
`@ts2vault/runtime` / `@ts2vault/vite`).

日本語: **[releasing.md](releasing.md)**

> **This is an owner-only operation.** For now the packages are not published to npm
> (`private: true`). A release is a **tag** on a commit of `main`, plus a **GitHub Release with
> the three tarballs attached** that CI built. Publishing to npm is an extra step, for when that
> is decided ([5](#5-publish-to-npm-only-when-decided)).

This is the order. **Tag only after the release changes are merged into `main`.** The other way
round, the tagged commit does not contain them.

```text
merge the release PR → tag that commit on main → CI builds the tarballs → attach them to a GitHub Release
```

The examples use version `0.2.0`. The first release is `0.1.0`, and the packages already have that
version, so the version change in step 1 is not needed then.

---

## 1. Open and merge a release PR

Pick the version by [semantic versioning](https://semver.org/), and update the three packages only,
on a branch.

```bash
git switch main && git pull
git switch -c release/v0.2.0

npm version 0.2.0 --no-git-tag-version --no-workspaces-update \
  -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite
npm pkg set "dependencies[@ts2vault/compiler]=0.2.0" -w @ts2vault/vite
npm install --package-lock-only

node scripts/check-release.mjs    # do the three versions and vite's dependency agree?
```

- `@ts2vault/vite` depends on **exactly the same version** of `@ts2vault/compiler`, without a `^`.
  The VM in the plugin and the compiler that encrypts for it have to come from one release. With a
  `^`, npm may combine the plugin with a later compiler, and if the module format has changed since,
  the VM cannot open the modules. `check-release.mjs` checks this.
- Do not use `--workspaces`. It changes the versions of the demos too, and it fails because it
  looks for the unpublished `@ts2vault/compiler` on npm.
- Turn `[Unreleased]` in `CHANGELOG.md` and `CHANGELOG.en.md` into the section of the new version.
- If this release goes to npm, also remove `private` from the three packages here
  ([5](#5-publish-to-npm-only-when-decided)).

Check it locally. Leave `TS2VAULT_KEY_B` unset: the VM that is distributed is built with the public
default key.

```bash
npm ci
npm test                  # builds the VM, then the Rust and JS tests
npm run lint
npm run test:install      # install as the quickstart says, and run it in a browser
```

Commit, open a PR, and merge it once CI has passed.

```bash
git add package-lock.json packages/*/package.json CHANGELOG.md CHANGELOG.en.md
git commit -m "chore(release): v0.2.0"
```

---

## 2. Tag the merged commit

```bash
git switch main && git pull
node scripts/check-release.mjs --tag v0.2.0    # may this commit be called v0.2.0?
git tag -a v0.2.0 -m "ts2vault v0.2.0"
git push origin v0.2.0
```

Pushing a `v*` tag starts
[`release-artifacts.yml`](../.github/workflows/release-artifacts.yml). It fails if the tag and the
package versions differ. Otherwise it runs the tests, builds the tarballs, checks what is in them
(licence, README, the plugin's VM wasm) and uploads them as a workflow artifact. **It does not
publish to npm, and it does not create the Release.**

---

## 3. Download the tarballs and try them

```bash
gh run list --workflow release-artifacts.yml --limit 3     # find the run id
gh run download <run-id> -n ts2vault-tarballs -D ../ts2vault-v0.2.0
node scripts/check-release.mjs --tag v0.2.0 --tarballs ../ts2vault-v0.2.0
```

A workflow artifact disappears after 30 days, and downloading it takes a GitHub login. What users
get is the copy attached to the Release in the next step.

You can also build the tarballs yourself. npm does not create the output folder, so create it
first.

```bash
npm run build:vm
mkdir -p ../ts2vault-pkgs
npm pack -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite \
  --pack-destination ../ts2vault-pkgs
```

Packing `@ts2vault/vite` fails if there is no VM wasm, if it was built with a private
`TS2VAULT_KEY_B` and so cannot open a module with the default key, or if it is not what the Rust
sources in the checkout give. For that last check, `npm pack` builds the VM once more in a temporary
folder, so it needs Rust as well.

---

## 4. Create the GitHub Release and attach the tarballs

This is not automated: **attach the three tarballs by hand**. Put the matching section of
[CHANGELOG.en.md](../CHANGELOG.en.md) into `notes.md` first.

```bash
gh release create v0.2.0 --verify-tag --title "ts2vault v0.2.0" \
  --notes-file notes.md ../ts2vault-v0.2.0/*.tgz
```

In the browser: Releases → Draft a new release, choose the tag, and drop the three `.tgz` files
into the attachment box.

Then check that all three are listed under "Assets" on the page of the Release. This is where
people without Rust install from ([quickstart.en.md](quickstart.en.md#try-it-without-rust)).

---

## 5. Publish to npm (only when decided)

Publishing **cannot be undone**. A version number that was used once can never be used again.

1. **Remove `private` in the release PR (step 1).** Keep `private: true` in the root
   `package.json`.

   ```bash
   npm pkg delete private -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite
   ```

2. Tag and create the Release as in steps 2 to 4.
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
   `private` was not removed before the tag. Do not edit the tarballs: remove it and make a new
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

- [ ] Release PR: the three versions, vite's dependency (the same version, no `^`), the lockfile,
      the CHANGELOG (both languages)
- [ ] `npm test`, `npm run lint` and `npm run test:install` pass
- [ ] PR merged, and `check-release.mjs --tag` is OK **on `main` after the merge**
- [ ] Tag pushed, and `release-artifacts.yml` passed
- [ ] Tarballs downloaded, and `check-release.mjs --tag --tarballs` is OK
- [ ] GitHub Release created with the three `.tgz` files attached
- [ ] (If publishing to npm) the same tarballs published in the order compiler → runtime → vite,
      and the docs updated
