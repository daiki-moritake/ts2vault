# Releasing (for maintainers)

How to publish ts2vault's three packages (`@ts2vault/compiler` /
`@ts2vault/runtime` / `@ts2vault/vite`) to npm, and how to cut a version tag /
GitHub Release.

日本語: **[releasing.md](releasing.md)**

> **This is an owner-only operation.** It needs an npm token and a decision to
> drop `private: true` and pick a version. CI's
> [release-artifacts workflow](../.github/workflows/release-artifacts.yml) only
> builds and verifies the tarballs **without publishing** (anyone can download
> and inspect the artifacts).

---

## 0. Pre-publish recap (current state)

- All three packages are `private: true` + `publishConfig.access: "public"`, at
  version `0.1.0`. The root (`ts2vault-monorepo`) is `0.0.0` and is **never
  published**.
- `@ts2vault/vite` ships the VM wasm **bundled**. The wasm is a gitignored build
  artifact, so you **must run `npm run build:vm`** before pack/publish. The
  plugin's `prepack` (`scripts/copy-wasm.mjs`) copies the crate build into
  `packages/vite-plugin/wasm/`.
- Dependency order: `@ts2vault/vite` → `@ts2vault/compiler`; `@ts2vault/runtime`
  is independent. **Publish compiler → runtime → vite** (vite depends on
  compiler).

---

## 1. Pick a version

Follow semantic versioning. The first release can stay at `0.1.0`.

```bash
# To keep the three in lockstep (e.g. first release at 0.1.0)
# Either edit each package.json "version" by hand, or:
npm version --workspaces --no-git-tag-version <newversion>   # optional
```

> If you bump the version, keep `@ts2vault/vite`'s
> `dependencies["@ts2vault/compiler"]` range (`^0.1.0`) consistent.

---

## 2. Drop `private: true`

npm cannot publish a `private: true` package. Drop `private` **only on the
packages you publish** (keep it on the root).

```jsonc
// packages/{compiler,runtime,vite-plugin}/package.json
{
  // "private": true,   <- remove, or set to false
  "publishConfig": { "access": "public" }
}
```

---

## 3. Build and verify

```bash
npm install
npm run build:vm          # build the VM to wasm32 (source of vite's bundled wasm)
npm test                  # Rust + JS suites (the artifact you ship must be green)
npm run lint              # prettier / eslint / rustfmt / clippy
```

### Inspect the tarball contents (the exact published artifact)

```bash
npm pack -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite \
  --pack-destination /tmp/ts2vault-pkgs
# confirm the VM wasm is in the vite tarball
tar tzf /tmp/ts2vault-pkgs/ts2vault-vite-*.tgz | grep 'package/wasm/ts2vault_vm.wasm'
```

> CI's `release-artifacts.yml` does this pack + wasm-bundling check
> automatically and uploads the three `.tgz` as an artifact (manual or on a `v*`
> tag; it **does not publish**). Use that artifact to verify a build without a
> local Rust toolchain.

---

## 4. Publish

```bash
npm login                 # first time (npm auth)
# publish in dependency order (vite depends on compiler)
npm publish -w @ts2vault/compiler
npm publish -w @ts2vault/runtime
npm publish -w @ts2vault/vite
# each runs prepack; vite gets the wasm bundled
```

> **Verify**: after publishing, in a clean location run
> `npm i -D @ts2vault/vite @ts2vault/runtime` and confirm it works out of the box
> with `wasm: "plain"` (the default) — quickstart's path A becomes a plain
> `npm i`.

---

## 5. git tag and GitHub Release

```bash
git tag -a v0.1.0 -m "ts2vault v0.1.0"
git push origin v0.1.0
```

- Pushing a `v*` tag triggers `release-artifacts.yml` to build artifacts (it does
  not publish).
- Create the GitHub Release in the web UI or with `gh release create v0.1.0`, and
  paste the relevant section of [CHANGELOG.en.md](../CHANGELOG.en.md) into the body.
- A release-note draft can be prepared separately (the latest CHANGELOG section
  is the natural basis).

---

## 6. Update the docs after publishing

- Replace the "not on npm yet" note (paths A–C) in `docs/quickstart.en.md` /
  `.md` with the published `npm i -D @ts2vault/vite @ts2vault/runtime`.
- Update the status note ("not on npm") in `README.en.md` / `README.md`.
- If the CLI (`ts2vault`, [cli.en.md](cli.en.md)) is included, confirm
  `@ts2vault/compiler`'s `bin` ships (i.e. `bin` is listed in `files`).

---

## Checklist

- [ ] Version decided (three packages consistent; vite's compiler dep range too)
- [ ] `private: true` removed on the published packages (kept on the root)
- [ ] `npm run build:vm` → `npm test` → `npm run lint` green
- [ ] `npm pack`'s vite tarball contains `package/wasm/ts2vault_vm.wasm`
- [ ] `npm publish` in compiler → runtime → vite order
- [ ] Out-of-the-box install verified in a clean environment
- [ ] `v<version>` tag + GitHub Release (CHANGELOG pasted)
- [ ] quickstart / README install notes updated to "published"
