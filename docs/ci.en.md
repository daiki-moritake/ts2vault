# CI & headless execution guide

A practical guide to running ts2vault's verification suite in **CI, containers,
and headless environments**. It covers what to run in what order so your machine
and CI agree, plus the prerequisites, environment variables, and pitfalls.

日本語: **[ci.md](ci.md)** / the contributor entry point is [../CONTRIBUTING.md](../CONTRIBUTING.md).

---

## 1. The CI workflows

Every job runs on a **GitHub-hosted runner** (free for public repositories).

| Workflow | Runner | Trigger | Runs |
| --- | --- | --- | --- |
| **`ci.yml`** | ubuntu | push to main / develop, **all PRs (incl. forks)** | lint / test / fuzz (2000 seeds) / browser e2e (the packages in Chromium, Firefox and WebKit) / install (follows the quickstart and the CLI page) / package (`release-artifacts.yml`, below). On main, once all have passed: release (creates the tag and the GitHub Release of a new version) |
| **`obfuscated.yml`** | ubuntu **arm64** + Docker | **weekly + on demand only** | builds the VM through the LLVM passes, then runs the runtime suite and the search for decrypted code in memory on it |
| **`pages.yml`** | ubuntu | push to main, on demand | publishes the playground |
| **`release-artifacts.yml`** | ubuntu | every `ci.yml` run, on demand | prepares a release: the tarballs and the text of the Release, for a version that has no tag yet; takes seconds if it has one; does not publish |

- **`ci.yml` runs the same six jobs for a push and for a fork PR.** There is no
  reduced version for forks. Only `release` is for pushes to main; on a PR it shows as
  skipped.
- **Merging a new version into main publishes it, once CI has passed there.** See
  [releasing.en.md](releasing.en.md).
- `ci.yml` reads **no secrets**. The trigger is `pull_request` (not
  `pull_request_target`, which runs with the base repository's privileges). The only
  permission is `contents: read`. The exception is the `release` job, which has
  `contents: write` to create the tag and the Release. It runs no code of the repository
  or of its dependencies.
- A new push to a PR cancels that PR's older run. Runs for pushes to main and
  develop are never cancelled, so every push there keeps its own result.
- **main only changes through pull requests.** GitHub blocks the merge until all six jobs
  have passed (Rulesets, in the settings of the repository). The required checks are
  registered by job name. When you add or rename a job, change them too: with an old name
  left there, no PR can be merged.
- **The install job follows [quickstart.en.md](quickstart.en.md), [cli.en.md](cli.en.md) and
  their Japanese originals word for word.** It takes the commands and the code out of the
  pages, so to change the instructions you edit only the page. The apps are created with
  the newest `create-vite` 9 on npm, so a new upstream release can make the job fail. When
  that happens, readers are seeing the same failure.
- Every action is pinned to a commit SHA. When updating one, change the SHA and the
  version comment next to it together.

### For the maintainer: do not register a self-hosted runner

Moving the jobs to hosted runners does not protect your own machine by itself. On
`pull_request`, GitHub runs the workflow files **from the PR**, so a fork PR can add
a workflow with `runs-on: [self-hosted, ...]`. **As long as a self-hosted runner is
registered** on this public repository, such a job can reach it. Nothing written in
`ci.yml` prevents that.

- If one is registered, remove it (Settings → Actions → Runners), and do not
  register one again while the repository is public. To check:
  `gh api repos/daiki-moritake/ts2vault/actions/runners --jq .total_count` prints `0`.
- Until it is removed, set the fork PR approval setting (Settings → Actions →
  General) to **"Require approval for all external contributors"**, and read the PR's
  changes to `.github/**` before approving. Under the default setting, PRs from anyone
  who has had one merged before run without approval.

---

## 2. Reproduce the whole thing (shortest path)

What CI sees is reproducible locally / in a container with the same commands.

```bash
# Prereqs: Node.js >= 20, Rust (stable) + the wasm32-unknown-unknown target
#          (with rustup, the target/clippy/rustfmt install automatically)

npm ci               # set up the workspaces exactly as locked (once, at the root)
npm run build:vm     # build the VM to wasm32 (required before the JS suites)
npm test             # build:vm -> Rust tests -> JS suites (compiler/plugin/runtime)
npm run lint         # prettier --check + eslint + rustfmt --check + clippy -D warnings
```

`npm test` runs `build:vm` first. To run pieces individually, see §4. The fuzzer, the
browser e2e and the run through the quickstart and the CLI page are not part of `npm test` (§4).

CI installs ts2vault's own dependencies with `npm ci` only, which fails when
`package.json` and `package-lock.json` disagree. After changing a dependency, update the lockfile with `npm install` and
commit both.

---

## 3. Prerequisites and environment variables

### Tools

- **Node.js >= 20** (the workspaces use ESM + the built-in test runner `node --test`).
- **Rust (stable)** with the **`wasm32-unknown-unknown`** target (+ `clippy` / `rustfmt`).
  With `rustup` the target/components install automatically, as listed in
  `rust-toolchain.toml`.
- For the demos' e2e and `npm run test:install`, **Playwright's Chromium**
  (`npx playwright install chromium`). The packages' e2e (`npm run test:e2e:packages`)
  also uses **Firefox and WebKit** (`npx playwright install chromium firefox webkit`). On
  Linux, add `--with-deps` to install the system libraries they need (uses sudo).

### The built VM wasm artifact

Runtime, e2e, fuzz, and the certificate (`certify`) load the built VM wasm
**from disk**:

```
crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm
```

This path is **gitignored** (not committed). On a clean clone it doesn't exist,
so always run `npm run build:vm` once before the JS suites. Running
`npm run certify` et al. without it stops early with a clear message from
`scripts/require-wasm.mjs`.

### `TS2VAULT_KEY_B` (split key) — do **NOT** set it in CI

- `TS2VAULT_KEY_B` overrides split-key B. Set it to your own secret **only for a
  production release** ([security.en.md](security.en.md)).
- **Leave it unset for CI, tests, and learning.** The default `keyB` makes the
  tests pass, and M39's fail-closed only trips on a **production build**, so
  ordinary CI is unaffected.
- A module built with a custom `keyB` cannot be decrypted by a default-built wasm
  (and vice versa). Setting it in CI just desyncs the default-built test assets
  and breaks things.

---

## 4. Individual commands cheat-sheet

```bash
# Build
npm run build:vm          # build the VM to wasm32

# Tests (the CI test job)
npm run test:vm           # Rust unit tests (host target, via --manifest-path)
npm run test:compiler     # compiler suite
npm run test:plugin       # Vite plugin suite
npm run test:runtime      # runtime (real-wasm e2e: checks that JS and Rust agree byte for byte)
npm run test:js           # the three JS suites above together

# Lint (the CI lint job; must be green before a PR)
npm run lint              # prettier --check + eslint(0 warnings) + rustfmt --check + clippy -D warnings
npm run format            # auto-format JS/MJS with prettier --write

# Differential fuzzing (the CI fuzz job)
node packages/compiler/fuzz/run.mjs                 # default 400 seeds
FUZZ_COUNT=2000 FUZZ_START=1 FUZZ_JOBS=4 FUZZ_MIN_OK=0.4 \
  node packages/compiler/fuzz/run.mjs               # same size as CI (for its start seed see §5)
#   on a mismatch it prints a reproducing seed -> node packages/compiler/fuzz/run.mjs 1 <seed>

# Browser e2e (the CI browser job; needs Playwright)
npm run test:e2e:all      # React + Vue + Svelte demos + the playground + the packages
npm run test:e2e:packages # the packages only: loading, workers, pixels (packages/*/e2e), 3 browsers
npm run test:e2e:packages -- --project=chromium   # one browser only (or firefox, webkit)

# Following the quickstart and the CLI page (the CI install job; needs Playwright and a network)
npm run test:install                      # all steps in both languages; about 2 min on an 8-core Mac
npm run test:install -- ja react          # only the React steps of the Japanese page
npm run test:install -- --keep en vue     # keep the apps it creates

# The measurement trilogy (verification reproducible in one command)
npm run certify           # equivalence certificate (differential against a separately written interpreter + Z3 SMT). Needs build:vm
npm run deobf-cost        # de-obfuscation cost metric (instructions the obfuscation adds to default builds)
npm run protection-report # protection report (tally of applied obfuscation)
```

---

## 5. Tuning the fuzzer (environment variables)

`packages/compiler/fuzz/run.mjs` is controlled by environment variables (CLI
args win):

| Variable | Default | Meaning |
| --- | --- | --- |
| `FUZZ_COUNT` | 400 | how many seeds to run (CLI arg 1 wins) |
| `FUZZ_START` | 1 | first seed (CLI arg 2 wins). CI uses `N*2000+1` for run number N, so no two runs share a seed |
| `FUZZ_TICKS` | 150 | compared ticks per program |
| `FUZZ_JOBS` | 1 | how many processes to split the run over. CI uses `4`, one per core of the runner. It changes the time only, not what is checked or reported |
| `FUZZ_MIN_OK` | (unset) | generator-shrink guard. **A ratio when < 1** (e.g. `0.4` = 40% of compared ticks), an absolute count when >= 1. Below it, exit 3 |

The exit status tells you what it found:

| Exit status | Meaning |
| --- | --- |
| 0 | Everything agreed, and every program broken on purpose was refused at the right place |
| 1 | The reference interpreter and the VM disagree (`MISMATCH`), or the compiler accepted a broken program or put the error in the wrong place (`NOT REFUSED`), or the check itself crashed (`CRASHED`) |
| 2 | The compiler refused a valid program |
| 3 | The run did not test enough: too many programs do not fit in a module (more than 1% of the seeds or 5, whichever is larger), `FUZZ_MIN_OK` was not reached, or a setting is not a number or asks for 0 seeds |

On a mismatch it prints the exact reproducing seed:
`node packages/compiler/fuzz/run.mjs 1 <seed>` re-runs just that one. If several seeds
fail, it prints the lowest of them, whatever `FUZZ_JOBS` is. Re-running a CI
run keeps its run number, so it covers the same seeds again.

---

## 6. Contributing from a fork

- **All six `ci.yml` jobs run on a fork PR**, exactly as they do for a push.
- CI on a fork PR starts once a maintainer has approved the run (a GitHub setting), also
  after a new push. A waiting run is not a failure.
- Running `npm test` and `npm run lint` locally first saves a round trip.

---

## 7. Common pitfalls

- **`npm run certify` fails with ENOENT** → VM wasm not built. Run `npm run build:vm` first.
- **`npm ci` fails with "Missing: ... from lock file"** → the lockfile is out of date.
  Run `npm install` and commit the result.
- **Browser e2e fails with "no browser"** → `npx playwright install chromium firefox
  webkit`. If it reports missing shared libraries (Linux), add `--with-deps`.
- **Only Firefox on Linux fails, with `webgl2 unavailable`** → Firefox has no WebGL
  without a display. Run it as CI does: `xvfb-run --auto-servernum npm run test:e2e:packages`.
- **Tests break with a custom `TS2VAULT_KEY_B`** → leave it unset in CI/tests (§3).
- **Lint fails** → auto-fix with `npm run format` (JS) / `cargo fmt` (Rust), then
  re-run `npm run lint`.
