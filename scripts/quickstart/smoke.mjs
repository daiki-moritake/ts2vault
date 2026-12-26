// The install smoke test: does somebody who follows docs/quickstart.md word for word get a
// working app? And docs/cli.md, a working artifact?
//
//   npm run test:install                        both languages, every scenario
//   npm run test:install -- en react workspace  one language, some scenarios
//   npm run test:install -- --keep              keep the temporary folder
//
// It takes the commands and the files out of the page and runs them in an empty folder
// outside this repository, the way a reader would: clone, pack, create an app, install,
// write the files, start the dev server, build for production with a new key, preview. The
// `git clone` on the page is answered with a snapshot of this working tree, tagged as the
// release of its version, so that it tests the change at hand and not what is on GitHub.
// Everything else is real, including the downloads from npm.
//
// What it proves for each app: the dev server and the production build both run the logic
// in a real browser, a production build without a private key is refused, the hidden answer
// is not in the bundle, and Rust is needed exactly where the page says so.

import { spawn, execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { chromium } from "@playwright/test";
import { PAGES, SCENARIOS, answerOf, findAnswer, pageProblems, parsePage } from "./page.mjs";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const REMOTE = "https://github.com/daiki-moritake/ts2vault.git";
const STEP_TIMEOUT = 5 * 60_000;

const args = process.argv.slice(2);
const keep = args.includes("--keep");
const pick = (names) => {
  const picked = names.filter((name) => args.includes(name));
  return picked.length ? picked : names;
};
const unknown = args.filter((a) => a !== "--keep" && !(a in PAGES) && !(a in SCENARIOS));
if (unknown.length) {
  console.error(`unknown argument: ${unknown.join(" ")}`);
  console.error(
    `usage: smoke.mjs [--keep] [${Object.keys({ ...PAGES, ...SCENARIOS }).join("|")}]…`,
  );
  process.exit(2);
}

const root = await mkdtemp(join(tmpdir(), "ts2vault-quickstart-"));
const running = new Set();
const killAll = () => running.forEach((child) => stop(child));
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    killAll();
    process.exit(130);
  });

// The environment of a fresh terminal: nothing from the `npm run` this was started with (it
// would make npm act on this repository), and no key that is already set.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/^(npm_|TS2VAULT_|NODE_OPTIONS$|NODE_ENV$|INIT_CWD$)/i.test(name),
  ),
);
cleanEnv.PATH = cleanEnv.PATH.split(delimiter)
  .filter((dir) => !dir.includes("node_modules") && !dir.includes("node-gyp-bin"))
  .join(delimiter);

const origin = await snapshot();
Object.assign(cleanEnv, {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
  GIT_CONFIG_VALUE_0: REMOTE,
});
const noRust = await rustTrap();

const browser = await chromium.launch();
const results = await Promise.allSettled(pick(Object.keys(PAGES)).map(runPage));
await browser.close();
killAll();
if (keep) console.log(`kept ${root}`);
else await rm(root, { recursive: true, force: true });

const failures = results.filter((r) => r.status === "rejected");
for (const { reason } of failures) console.error(`\n${reason.stack ?? reason}`);
if (failures.length) process.exit(1);
console.log("The documented steps work as written.");

// ---------------------------------------------------------------------------

async function runPage(lang) {
  const texts = await Promise.all(PAGES[lang].map((path) => readFile(join(REPO, path), "utf8")));
  const blocks = texts.flatMap((text, i) => parsePage(text, PAGES[lang][i]));
  const problems = pageProblems(blocks);
  if (problems.length) throw new Error(problems.join("\n"));
  const block = (step) => blocks.find((b) => b.step === step);
  const answer = answerOf(blocks);
  const scenarios = pick(Object.keys(SCENARIOS));

  // One after the other: every "release" step rebuilds the VM of the same clone.
  let packed = null;
  for (const scenario of scenarios) {
    const label = `${lang}/${scenario}`;
    let shell;
    if (scenario === "workspace") {
      shell = await newShell(join(root, lang, "workspace"));
    } else {
      packed ??= await run(
        await newShell(join(root, lang, "tarballs")),
        block("pack"),
        `${lang}/pack`,
      );
      shell = packed;
    }
    if (scenario === "downloaded") {
      shell = await newShell(join(root, lang, "downloaded"));
      const tarballs = "ts2vault-pkgs";
      await cp(join(packed.cwd, tarballs), join(shell.cwd, tarballs), { recursive: true });
    }
    if (scenario === "cli") {
      const other = "mkdir my-other-app && cd my-other-app && npm init --yes";
      shell = await run(shell, { code: other }, `${label}: an app without Vite`);
    }
    await runScenario(
      label,
      shell,
      SCENARIOS[scenario].map((step) => ({ step, ...block(step) })),
      answer,
    );
  }
}

async function runScenario(label, shell, steps, answer) {
  let check = null;
  for (const block of steps) {
    const { step, file, code } = block;
    const name = `${label}: ${step}`;
    if (file) {
      const path = join(shell.cwd, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, code);
      if (step.startsWith("quiz")) check = checkQuiz;
      if (step.startsWith("game-")) check = checkGame;
    } else if (step.startsWith("dev") || step === "preview") {
      const output = await serve(shell, block, name, check, { rust: step === "dev-workspace" });
      // The page says that the default key is fine here, but is warned about.
      if (step.startsWith("dev") && !/TS2VAULT_KEY_B/.test(output))
        throw new Error(`${name}: no warning about the default key\n${output}`);
    } else if (step.startsWith("release")) {
      await expectRefusal(shell, `${label}: build without a key`);
      shell = await run(shell, block, name);
      await expectSecret(shell, answer, name);
    } else if (step === "rebuild") {
      shell = await run(shell, { code: "npm run build" }, name, { rust: false });
    } else if (step === "cli-rebuild-run") {
      const artifact = () => readFile(join(shell.cwd, "public/logic.vault.json"), "utf8");
      // A rebuild often happens much later, in a new terminal where the key is not set.
      const shipped = await artifact();
      await expectRefusal({ ...shell, env: cleanEnv }, `${name}, without the key`, code);
      if ((await artifact()) !== shipped) throw new Error(`${name}: wrote a file without the key`);
      shell = await run(shell, block, name, { rust: false });
      const first = await artifact();
      shell = await run(shell, block, `${name}, again`, { rust: false });
      if ((await artifact()) !== first) throw new Error(`${name}: the bytes are not the same`);
    } else if (step === "deploy") {
      shell = await run(shell, { code: "npm ci --omit=dev" }, name, { rust: false });
    } else {
      // Method A gets this far without Rust. The others build the VM here.
      const rust = ["app-workspace", "cli-compile", "cli-release"].includes(step);
      const next = await run(shell, block, name, { rust });
      if (step === "cli-check" && next.output.trim() !== "13")
        throw new Error(`${name}: printed ${next.output}`);
      shell = next;
    }
  }
}

// A shell is the state that a terminal keeps from one block to the next.
async function newShell(cwd) {
  await mkdir(cwd, { recursive: true });
  return { cwd, env: cleanEnv };
}

function start(shell, code, { rust = true } = {}) {
  const env = rust ? shell.env : { ...shell.env, PATH: `${noRust}${delimiter}${shell.env.PATH}` };
  const child = spawn("bash", ["-e", "-o", "pipefail", "-c", code], {
    cwd: shell.cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // a group of its own, so that stop() reaches what npm starts
  });
  running.add(child);
  child.output = "";
  const collect = (chunk) => {
    child.output += stripVTControlCharacters(String(chunk));
    child.emit("text");
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status, signal) => {
      running.delete(child);
      resolve(status ?? signal);
    });
  });
  return child;
}

function stop(child) {
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    // It has already ended.
  }
}

async function run(shell, { code }, name, { rust, expect = 0 } = {}) {
  const began = Date.now();
  const state = join(root, `state-${name.replace(/\W+/g, "-")}.json`);
  const save = `node -p "JSON.stringify({ cwd: process.cwd(), env: process.env })" > "${state}"`;
  const child = start(shell, `${code}\n${save}\n`, { rust });
  const timer = setTimeout(() => stop(child), STEP_TIMEOUT);
  const status = await child.done;
  clearTimeout(timer);
  if ((status === 0) !== (expect === 0))
    throw new Error(`${name}: exit status ${status}\n${code}\n${child.output.slice(-6000)}`);
  console.log(`ok  ${name} (${((Date.now() - began) / 1000).toFixed(1)} s)`);
  if (expect !== 0) return child.output;
  const next = JSON.parse(await readFile(state, "utf8"));
  next.env.PATH = shell.env.PATH;
  return { ...next, output: child.output };
}

// Starts the block's server, opens the URL it prints, and looks at the page.
async function serve(shell, { code }, name, check, { rust }) {
  const began = Date.now();
  const child = start(shell, code, { rust });
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no URL after 60 s")), 60_000);
      child.on("text", () => {
        const found = child.output.match(/http:\/\/localhost:\d+\/\S*/);
        if (!found) return;
        clearTimeout(timer);
        resolve(found[0]);
      });
      child.done.then((status) => reject(new Error(`the server ended (${status})`)));
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    try {
      await page.goto(url);
      await check(page);
      if (errors.length) throw new Error("the page reported errors");
    } catch (e) {
      const text = await page.textContent("body").catch(() => "");
      throw new Error(`${e.message}\nerrors: ${errors.join("\n")}\npage: ${text.slice(0, 500)}`);
    }
    await page.close();
  } catch (e) {
    throw new Error(`${name}: ${e.message}\n${child.output.slice(-3000)}`);
  } finally {
    stop(child);
    await child.done;
  }
  console.log(`ok  ${name} (${((Date.now() - began) / 1000).toFixed(1)} s)`);
  return child.output;
}

// The two results the page promises, one near miss and the answer.
async function checkQuiz(page) {
  for (const [guess, score] of [
    ["3770", "84"],
    ["3776", "100"],
  ]) {
    await page.fill("input", guess);
    await page.click("button");
    await page.locator("[role=status]", { hasText: new RegExp(`(^|\\D)${score}$`) }).waitFor();
  }
}

// The picture must move, and must say what it is to somebody who cannot see it.
async function checkGame(page) {
  const canvas = page.locator('canvas[role="img"][aria-label]');
  await page.locator("button:enabled").waitFor();
  await canvas.hover();
  const first = await canvas.screenshot();
  await page.waitForTimeout(300);
  if (first.equals(await canvas.screenshot())) throw new Error("the canvas does not move");
  await page.click("button");
}

// Without a private key a production build has to fail and to say what is missing.
async function expectRefusal(shell, name, code = "npm run build") {
  const output = await run(shell, { code }, name, { rust: false, expect: 1 });
  if (!/TS2VAULT_KEY_B/.test(output))
    throw new Error(`${name}: failed for another reason\n${output.slice(-3000)}`);
}

async function expectSecret(shell, answer, name) {
  const dist = join(shell.cwd, "dist");
  const files = [];
  for (const entry of await readdir(dist, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.push({ name: path.slice(dist.length + 1), bytes: await readFile(path) });
  }
  if (!files.some((f) => f.name.endsWith(".js"))) throw new Error(`${name}: no JS in ${dist}`);
  const found = findAnswer(files, answer);
  if (found.length)
    throw new Error(`${name}: the answer is in the bundle\n  ${found.join("\n  ")}`);
}

// A Git repository with the current state of the working tree, committed or not.
async function snapshot() {
  const dir = join(root, "origin");
  const git = (cwd, ...rest) => execFileSync("git", rest, { cwd, env: cleanEnv, encoding: "utf8" });
  const list = git(REPO, "ls-files", "-z", "--cached", "--others", "--exclude-standard");
  for (const path of list.split("\0").filter(Boolean)) {
    if (!existsSync(join(REPO, path))) continue; // deleted, but not committed yet
    await mkdir(join(dir, dirname(path)), { recursive: true });
    await copyFile(join(REPO, path), join(dir, path));
  }
  git(dir, "init", "--quiet");
  git(dir, "add", "--all");
  const who = ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid"];
  git(dir, ...who, "-c", "commit.gpgsign=false", "commit", "--quiet", "--message", "snapshot");
  const { version } = JSON.parse(
    await readFile(join(dir, "packages/compiler/package.json"), "utf8"),
  );
  git(dir, "-c", "tag.gpgsign=false", "tag", `v${version}`);
  return dir;
}

// Put in front of PATH, these make a step fail if it uses Rust although the page says that
// it does not.
async function rustTrap() {
  const dir = join(root, "no-rust");
  await mkdir(dir);
  for (const tool of ["cargo", "rustc", "rustup"])
    await writeFile(
      join(dir, tool),
      `#!/bin/sh\necho "${basename(tool)}: the quickstart says that this step needs no Rust" >&2\nexit 1\n`,
      { mode: 0o755 },
    );
  return dir;
}
