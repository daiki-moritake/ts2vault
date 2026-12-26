// What the install smoke test (smoke.mjs) knows about docs/quickstart.md, docs/cli.md and
// their English pairs: how to take the code out of a page, which blocks make up one
// reader's path, and how to tell that a built app gives the answer away. Pure functions, so
// that the fast test suite can check the pages without installing anything.

// The pages of one language are read as one, because docs/cli.md starts from the tarballs
// of the quickstart.
export const PAGES = {
  ja: ["docs/quickstart.md", "docs/cli.md"],
  en: ["docs/quickstart.en.md", "docs/cli.en.md"],
};

// One path through the page per scenario, in the order a reader meets the blocks. A name is
// the step of a block, set by the comment above it (`<!-- smoke: score -->`, which a
// rendered page does not show). Two steps are not blocks of the page. "rebuild" is
// `npm run build` again, for an app that already has its VM and key. "deploy" installs the
// app the way a server does, without its development dependencies.
export const SCENARIOS = {
  // Method A. "pack" has run before each of these, in the folder that holds the app.
  react: [
    ...["app-react", "score", "config-react", "quiz-react", "dev", "release", "preview"],
    ...["game", "game-react", "rebuild", "preview"],
  ],
  vue: [
    ...["app-vue", "score", "config-vue", "quiz-vue", "dev", "release", "preview"],
    ...["game", "game-vue", "rebuild", "preview"],
  ],
  svelte: [
    ...["app-svelte", "score", "config-svelte", "quiz-svelte", "dev", "release", "preview"],
    ...["game", "game-svelte", "rebuild", "preview"],
  ],
  vanilla: [
    ...["app-vanilla", "score", "config-vanilla", "types", "quiz-vanilla"],
    ...["dev", "release", "preview"],
  ],
  // The tarballs of a release, downloaded: there is no clone until the production build.
  downloaded: [
    ...["app-vanilla", "score", "config-vanilla", "types", "quiz-vanilla"],
    ...["dev", "get-source", "release", "preview"],
  ],
  // Method B, in a clone of its own.
  workspace: [
    ...["app-workspace", "score", "config-workspace", "quiz-react"],
    ...["dev", "release-workspace", "preview", "dev-workspace"],
  ],
  // docs/cli.md, in an app without Vite, after "pack". Last on purpose: by then the clone has
  // the VM of a production build, as it does for a reader who comes from the quickstart.
  cli: [
    ...["cli-install", "cli-logic", "cli-compile", "cli-node", "cli-check"],
    ...["cli-release", "cli-check", "cli-rebuild", "cli-rebuild-run", "cli-check"],
    ...["deploy", "cli-check"],
  ],
};

// Blocks that another test checks: the browser example is bundled and run in
// packages/vite-plugin/test/app.test.js, the artifact's fields are compared with a real one
// in packages/compiler/test/docs.test.js.
const ELSEWHERE = ["cli-browser", "cli-artifact"];

// The code blocks of a page: { page, step, lang, code, line, file }. `file` is the path in the
// comment on the first line of a block that is a file; a shell block has none.
export function parsePage(markdown, page = "page") {
  const blocks = [];
  let step = null;
  let open = null;
  let indent = "";
  for (const [i, line] of markdown.split("\n").entries()) {
    if (open) {
      if (/^\s*```\s*$/.test(line)) {
        const code = open.code.join("\n") + "\n";
        const file = code.match(/^(?:\/\/|<!--) (\S+\.\w+)(?: -->)?\n/)?.[1] ?? null;
        blocks.push({ page, ...open, code, file });
        open = null;
      } else open.code.push(line.startsWith(indent) ? line.slice(indent.length) : line);
      continue;
    }
    const fence = line.match(/^(\s*)```(\w*)/);
    if (fence) {
      indent = fence[1]; // a block inside a list item is indented with it
      open = { step, lang: fence[2], line: i + 1, code: [] };
      step = null;
      continue;
    }
    const named = line.match(/^<!-- smoke: ([\w-]+) -->$/);
    if (named) step = named[1];
    else if (line.trim()) step = null;
  }
  return blocks;
}

// Why the smoke test could miss something on these pages. A block nobody runs is a block
// that can be wrong, so every block needs a step and every step needs a scenario.
export function pageProblems(blocks) {
  const problems = [];
  const used = new Set(["pack", ...ELSEWHERE, ...Object.values(SCENARIOS).flat()]);
  const seen = new Set(["rebuild", "deploy"]);
  for (const { page, step, line, lang, file } of blocks) {
    const at = `${page}:${line}`;
    if (!step) problems.push(`${at}: no "<!-- smoke: step -->" above this code block`);
    else if (seen.has(step)) problems.push(`${at}: a second block called "${step}"`);
    else if (!used.has(step)) problems.push(`${at}: no scenario runs "${step}"`);
    if (lang !== "bash" && !file && !ELSEWHERE.includes(step))
      problems.push(`${at}: the first line must name the file`);
    seen.add(step);
  }
  for (const step of used) if (!seen.has(step)) problems.push(`no block is called "${step}"`);
  return problems;
}

// The example's answer is a constant inside the .ts2 file. This finds it in a built app, in
// every form a reader of the bundle would spot: the number in decimal or hex, the name of
// the constant, or its four bytes in a module that was not encrypted.
// `files` is a list of { name, bytes }.
export function findAnswer(files, { name, value }) {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  const hex = value.toString(16);
  // Letters and digits on either side mean a longer number, a name, a hash or base64.
  // Operators do not, although + and / are in the base64 alphabet too: a minifier writes
  // `3776===x` and `1+3776`, and base64 has the number alone between two of them about once
  // in 10^10 characters. A trailing n makes it a BigInt.
  const number = new RegExp(`(?<![\\w$.])(?:${value}|0x0*${hex})n?(?![\\w$]|\\.\\d)`, "i");
  const word = new RegExp(`\\b${name}\\b`);
  const found = [];
  for (const file of files) {
    if (Buffer.from(file.bytes).includes(bytes)) found.push(`${file.name}: the bytes of ${value}`);
    if (file.name.endsWith(".wasm")) continue;
    const text = Buffer.from(file.bytes).toString("utf8");
    for (const pattern of [number, word]) {
      const at = text.search(pattern);
      if (at >= 0)
        found.push(`${file.name}: ${JSON.stringify(text.slice(Math.max(0, at - 30), at + 30))}`);
    }
    for (const [base64] of text.matchAll(/[A-Za-z0-9+/]{40,}={0,2}/g))
      if (Buffer.from(base64, "base64").includes(bytes))
        found.push(`${file.name}: the bytes of ${value}, in base64`);
  }
  return found;
}

// The constant the page tells the reader to keep in the .ts2 file, read from the page so
// that changing the example cannot leave the check looking for the old number.
export function answerOf(blocks) {
  const { code } = blocks.find(({ step }) => step === "score");
  const [, name, value] = code.match(/^const (\w+): i32 = (\d+);/m);
  return { name, value: Number(value) };
}
