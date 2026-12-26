// docs/quickstart.md, docs/cli.md and their English pairs, checked without installing
// anything. The real proof is scripts/quickstart/smoke.mjs, which runs them in CI; these
// tests make sure that it runs all of them, and that its search for the hidden answer finds
// what it should.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compile } from "../src/index.js";
import {
  answerOf,
  findAnswer,
  PAGES,
  pageProblems,
  parsePage,
  SCENARIOS,
} from "../../../scripts/quickstart/page.mjs";

const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const blocksOf = (paths) => paths.flatMap((path) => parsePage(read(path), path));
const languages = { ja: blocksOf(PAGES.ja), en: blocksOf(PAGES.en) };
const { ja, en } = languages;

test("quickstart: the smoke test runs every code block in both languages", () => {
  for (const blocks of [ja, en]) {
    assert.ok(blocks.length > 30, `${blocks.length} blocks`);
    assert.deepEqual(pageProblems(blocks), []);
  }
});

test("quickstart: both languages give the same steps, commands and logic", () => {
  assert.deepEqual(
    ja.map((b) => b.step),
    en.map((b) => b.step),
  );
  // The words a user of the app reads are translated. Everything else must not differ.
  const code = (b) => b.code.replace(/\s*(?:# |\/\/ (?!src|vite)).*$/gm, "");
  for (const [i, b] of ja.entries())
    if (!/^(quiz|game)-|^cli-artifact$/.test(b.step)) assert.equal(code(b), code(en[i]), b.step);
});

// Whoever edits one of these pages has to know that this run will check it.
test("quickstart: the guide for contributors names every page that the smoke test runs", () => {
  const guide = read("CONTRIBUTING.md");
  const template = read(".github/PULL_REQUEST_TEMPLATE.md");
  for (const page of [...PAGES.ja, ...PAGES.en])
    assert.ok(guide.includes(`\`${page}\``), `CONTRIBUTING.md does not name ${page}`);
  for (const page of PAGES.ja)
    assert.ok(template.includes(page.replace(".md", "*")), `the PR template leaves out ${page}`);
});

test("quickstart: a block that no scenario runs is reported", () => {
  const cli = blocksOf(["docs/cli.en.md"]);
  const problems = (md) => pageProblems([...parsePage(md), ...cli]).join("\n");
  assert.equal(problems(read("docs/quickstart.en.md")), "");
  const page = read("docs/quickstart.en.md");
  assert.match(problems(page.replace("<!-- smoke: types -->\n", "")), /no "<!-- smoke: step -->"/);
  assert.match(problems(`${page}\n\`\`\`bash\nnpm i nope\n\`\`\`\n`), /above this code block/);
  assert.match(problems(page.replace("smoke: types", "smoke: tpyes")), /no scenario runs "tpyes"/);
  assert.match(problems(page.replace("// src/logic/score.ts2\n", "")), /must name the file/);
  // Every path ends where the reader sees a result.
  for (const steps of Object.values(SCENARIOS))
    assert.match(steps.at(-1), /^(preview|dev-workspace|cli-check)$/);
});

test("quickstart: a code block inside a list is read like any other", () => {
  const page = "1. Do this:\n\n   ```bash\n   a \\\n     b\n   ```\n\n```ts\nc\n```\n";
  const blocks = parsePage(page).map(({ lang, code }) => [lang, code]);
  assert.deepEqual(blocks[0], ["bash", "a \\\n  b\n"]);
  assert.deepEqual(blocks.at(-1), ["ts", "c\n"]);
});

test("quickstart: the answer is in the .ts2 file only, and not in a state slot", () => {
  for (const [lang, blocks] of Object.entries(languages)) {
    const answer = answerOf(blocks);
    const others = blocks
      .filter((b) => b.file && b.step !== "score")
      .map((b) => ({ name: b.step, bytes: Buffer.from(b.code) }));
    assert.deepEqual(findAnswer(others, answer), [], lang);
    const score = blocks.find((b) => b.step === "score");
    assert.deepEqual([...compile(score.code, { seed: 1 }).globalIndex.keys()], ["guess", "score"]);
    compile(blocks.find((b) => b.step === "game").code, { seed: 1 });
  }
});

test("quickstart: the search finds the answer in every readable form, and nothing else", () => {
  const answer = { name: "ANSWER", value: 3776 };
  const search = (text, name = "a.js") => findAnswer([{ name, bytes: Buffer.from(text) }], answer);
  const le = Buffer.from([0xc0, 0x0e, 0, 0]);
  const module = Buffer.concat([Buffer.alloc(40, 7), le, Buffer.alloc(9, 7)]);

  for (const leak of [
    "useVault(logic,{initial:{answer:3776}})",
    "x=3776;",
    "[1,3776,2]",
    "x===0xEC0",
    // As minifiers write a comparison, a sum and a BigInt.
    "if(3776===Number(g.value))win()",
    "3776==g&&win()",
    "x=1+3776",
    "s+=+3776",
    "g/3776",
    "3776/g+1",
    "x===3776n",
    "const ANSWER=1",
    `_b64="${module.toString("base64")}"`,
  ])
    assert.equal(search(leak).length, 1, leak);
  assert.equal(findAnswer([{ name: "vm.wasm", bytes: module }], answer).length, 1);

  const others = ["x=13776", "x=37760", "index-3776ab.js", "x=1.3776", "x=3776.5", "ANSWERS"];
  for (const fine of [...others, "0xec01", "sha384-Ab+3776c/3776Qz=="])
    assert.deepEqual(search(fine), [], fine);
  // The module really is encrypted: the same constant, compiled.
  const { module: sealed } = compile(en.find((b) => b.step === "score").code, { seed: 7 });
  assert.deepEqual(search(`_b64="${Buffer.from(sealed).toString("base64")}"`), []);
});
