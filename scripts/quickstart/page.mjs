// What the install smoke test (smoke.mjs) knows about docs/quickstart.md and its English
// pair: how to take the code out of the page, which blocks make up one reader's path, and
// how to tell that a built app gives the answer away. Pure functions, so that the fast
// test suite can check the pages without installing anything.

// One path through the page per scenario, in the order a reader meets the blocks. A name is
// the step of a block, set by the comment above it (`<!-- smoke: score -->`, which a
// rendered page does not show). "rebuild" is not on the page: it is `npm run build` again,
// for an app that already has its VM and key.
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
  // Method B, in a clone of its own.
  workspace: [
    ...["app-workspace", "score", "config-workspace", "quiz-react"],
    ...["dev", "release-workspace", "preview"],
  ],
};

// The code blocks of a page: { step, lang, code, line, file }. `file` is the path in the
// comment on the first line of a block that is a file; a shell block has none.
export function parsePage(markdown) {
  const blocks = [];
  let step = null;
  let open = null;
  for (const [i, line] of markdown.split("\n").entries()) {
    if (open) {
      if (line === "```") {
        const code = open.code.join("\n") + "\n";
        const file = code.match(/^(?:\/\/|<!--) (\S+\.\w+)(?: -->)?\n/)?.[1] ?? null;
        blocks.push({ ...open, code, file });
        open = null;
      } else open.code.push(line);
      continue;
    }
    const fence = line.match(/^\s*```(\w*)/);
    if (fence) {
      open = { step, lang: fence[1], line: i + 1, code: [] };
      step = null;
      continue;
    }
    const named = line.match(/^<!-- smoke: ([\w-]+) -->$/);
    if (named) step = named[1];
    else if (line.trim()) step = null;
  }
  return blocks;
}

// Why the smoke test could miss something on this page. A block nobody runs is a block
// that can be wrong, so every block needs a step and every step needs a scenario.
export function pageProblems(blocks) {
  const problems = [];
  const used = new Set(["pack", ...Object.values(SCENARIOS).flat()]);
  const seen = new Set(["rebuild"]);
  for (const { step, line, lang, file } of blocks) {
    if (!step) problems.push(`line ${line}: no "<!-- smoke: step -->" above this code block`);
    else if (seen.has(step)) problems.push(`line ${line}: a second block called "${step}"`);
    else if (!used.has(step)) problems.push(`line ${line}: no scenario runs "${step}"`);
    if (lang !== "bash" && !file) problems.push(`line ${line}: the first line must name the file`);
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
  // Letters, digits, + and / on either side mean a hash or base64, not a number.
  const number = new RegExp(`(?<![\\w+/$.])(?:${value}|0x0*${hex})(?![\\w+/=$])`, "i");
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
