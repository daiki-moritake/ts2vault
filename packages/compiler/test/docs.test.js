// What the docs show is what the tools do: every .ts2 example compiles, every error message
// is the one the compiler prints, the artifact has the fields the CLI page lists, and every
// link leads somewhere. (Commands are run by scripts/quickstart/smoke.mjs.)

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, serializeArtifact } from "../src/index.js";
import { parsePage } from "../../../scripts/quickstart/page.mjs";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path) => readFileSync(join(REPO, path), "utf8");

// Tracked files and new ones, so that a page is checked before it is committed.
const list = ["ls-files", "--cached", "--others", "--exclude-standard", "*.md"];
const PAGES = execFileSync("git", list, { cwd: REPO, encoding: "utf8" })
  .split("\n")
  .filter((path) => path && existsSync(join(REPO, path)));

const isModule = (block) => /^ts2?$/.test(block.lang) && /\bfunction tick\(/.test(block.code);
const messageOf = (source) => {
  try {
    compile(source, { seed: 1 });
  } catch (e) {
    return e.message;
  }
  return "it compiles";
};

test("docs: every complete .ts2 example compiles", () => {
  let checked = 0;
  for (const path of PAGES)
    for (const block of parsePage(read(path), path).filter(isModule)) {
      assert.equal(messageOf(block.code), "it compiles", `${path}:${block.line}`);
      checked++;
    }
  assert.ok(checked >= 16, `${checked} examples found`);
});

// The reference explains the language in pieces. Together they have to make one program:
// the declarations as they are, and the statements inside tick().
test("docs: the pieces of the language reference compile together", () => {
  for (const path of ["docs/language.md", "docs/language.en.md"]) {
    const pieces = parsePage(read(path), path)
      .filter((b) => b.lang === "ts" && !isModule(b))
      .map((b) => b.code);
    const statements = pieces.filter((code) => /^switch /m.test(code));
    const declarations = pieces.filter((code) => !statements.includes(code));
    assert.ok(declarations.length >= 5 && statements.length >= 1, `${pieces.length} pieces`);
    const source =
      `${declarations.join("\n")}\nlet state: i32;\nlet hp: i32;\nlet over: i32;\n` +
      `export function tick(): void {\n${statements.join("\n")}\n}\n`;
    assert.equal(messageOf(source), "it compiles", path);
  }
});

// A sample shows line N of an example on the same page, changed. Putting it into that
// example has to print the sample again, with its column and its caret.
test("docs: every error message is the one the compiler prints", () => {
  let checked = 0;
  for (const path of PAGES) {
    const blocks = parsePage(read(path), path);
    for (const sample of blocks.filter((b) => /^ts2vault: .*\(line \d+:\d+\)/.test(b.code))) {
      const [, number, text] = sample.code.match(/^(\d+) \| (.*)$/m);
      const printed = blocks.filter(isModule).map(({ code }) => {
        const lines = code.split("\n");
        if (Number(number) > lines.length) return "";
        return messageOf(lines.with(Number(number) - 1, text).join("\n"));
      });
      assert.ok(
        printed.includes(sample.code.trimEnd()),
        `${path}:${sample.line} shows\n${sample.code}\nand the compiler prints\n${printed.join("\n")}`,
      );
      checked++;
    }
  }
  assert.ok(checked >= 6, `${checked} samples found`);
});

test("docs: the CLI page shows the artifact as it is", () => {
  for (const path of ["docs/cli.md", "docs/cli.en.md"]) {
    const blocks = parsePage(read(path), path);
    const code = (step) => blocks.find((b) => b.step === step).code;
    const shown = JSON.parse(code("cli-artifact"));
    const real = serializeArtifact(compile(code("cli-logic"), { seed: shown.seed }));
    assert.deepEqual(Object.keys(shown), Object.keys(real), path);
    for (const field of ["format", "seed", "nonce", "globals", "globalIndex", "bytecodeVersion"])
      assert.deepEqual(shown[field], real[field], `${path}: ${field}`);
    assert.equal(shown.wasm, real.wasm);
    // The first entry only, and `pc` moves with every build.
    const [{ line, col }] = real.srcMap;
    assert.deepEqual({ line: shown.srcMap[0].line, col: shown.srcMap[0].col }, { line, col });
  }
});

// GitHub's rule for heading anchors: lower case, no punctuation, spaces to hyphens, and a
// number on a repeated one.
function anchorsOf(markdown) {
  const seen = new Map();
  const anchors = new Set([...markdown.matchAll(/<a (?:id|name)="([^"]+)"/g)].map((m) => m[1]));
  for (const [, heading] of markdown.replace(/^```.*?^```/gms, "").matchAll(/^#{1,6} (.+)$/gm)) {
    const slug = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
      .replace(/ /g, "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    anchors.add(n ? `${slug}-${n}` : slug);
  }
  return anchors;
}

test("docs: every link to a file or a heading leads there", () => {
  const broken = [];
  let checked = 0;
  for (const path of PAGES) {
    const text = read(path)
      .replace(/^```.*?^```/gms, "")
      .replace(/`[^`\n]*`/g, "");
    for (const [, link] of text.matchAll(/\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)/g)) {
      if (/^[a-z]+:/i.test(link)) continue;
      checked++;
      const [file, anchor] = decodeURI(link).split("#");
      const target = file ? join(dirname(join(REPO, path)), file) : join(REPO, path);
      if (!existsSync(target)) broken.push(`${path}: ${link}: no such file`);
      else if (anchor && !statSync(target).isDirectory()) {
        if (!anchorsOf(readFileSync(target, "utf8")).has(anchor))
          broken.push(`${path}: ${link}: no such heading in ${relative(REPO, target)}`);
      }
    }
  }
  assert.deepEqual(broken, []);
  assert.ok(checked > 100, `${checked} links found`);
});

test("docs: every npm script the docs name exists", () => {
  const { scripts } = JSON.parse(read("package.json"));
  const missing = [];
  // The scripts of the reader's own app, in pages that create one.
  for (const path of PAGES)
    for (const [, name] of read(path).matchAll(/\bnpm run ([\w:-]+)/g))
      if (!scripts[name] && !["dev", "build", "preview"].includes(name))
        missing.push(`${path}: npm run ${name}`);
  assert.deepEqual(missing, []);
});

// After the packages are published, the release guide has the maintainer correct these notes,
// and gives a command that finds them. A note that is worded in another way is one that stays.
test("docs: the release guide finds every note that the packages are not on npm", () => {
  if (!JSON.parse(read("packages/compiler/package.json")).private) return; // published since
  const notes =
    /npm\S{0,2} ?(未公開|に(まだ)?(公開して(い)?ません|ない))|not( yet)?( published)? (on|to) npm/;
  for (const path of ["docs/releasing.md", "docs/releasing.en.md"]) {
    const command = parsePage(read(path), path).find((b) => b.code.startsWith("grep ")).code;
    const hits = execFileSync("bash", ["-c", command], { cwd: REPO, encoding: "utf8" });
    const found = new Set(hits.split("\n").map((line) => line.split(":")[0]));

    const item = read(path).match(/^5\. [^]*?(?=^ {3}```)/m)[0];
    const named = [...item.matchAll(/`((?:docs\/)?[\w-]+)`/g)].map((m) => m[1]);
    assert.ok(named.length >= 6, `${path} names ${named}`);
    for (const name of named)
      for (const page of [`${name}.md`, `${name}.en.md`])
        assert.ok(found.has(page), `${path}: the command finds nothing in ${page}`);
    for (const page of PAGES)
      if (notes.test(read(page).replace(/\n(> )?\s*/g, " ")))
        assert.ok(found.has(page), `${path}: the command misses the note in ${page}`);
  }
});

test("docs: a Japanese page and its English pair have the same sections and examples", () => {
  const outline = (path) => {
    const text = read(path);
    const headings = text.replace(/^```.*?^```/gms, "").match(/^#{1,6} /gm);
    return { headings, blocks: parsePage(text, path).map((b) => b.lang) };
  };
  // The Japanese architecture page has three more sections than the English one.
  const pairs = PAGES.filter((path) => path.endsWith(".en.md") && !path.includes("architecture"));
  assert.ok(pairs.length >= 10, `${pairs.length} pairs found`);
  for (const en of pairs) {
    const ja = en.replace(".en.md", ".md");
    assert.ok(existsSync(join(REPO, ja)), `${en} has no Japanese page`);
    assert.deepEqual(outline(ja), outline(en), `${ja} and ${en}`);
  }
});
