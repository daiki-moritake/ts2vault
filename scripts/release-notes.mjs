// The text of a GitHub Release, for the version the packages have:
//
//   node scripts/release-notes.mjs > notes.md
//
// It is the section of that version in both changelogs, or docs/releases/v<version>.md
// if somebody wrote one. Links to files of the repository become links to the tagged
// version of them, because a Release has no folder that they could be relative to.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "https://github.com/daiki-moritake/ts2vault";
export const VERSION = /^\d+\.\d+\.\d+$/;

/** What stands between the heading of `name` and the next one. */
export function sectionOf(changelog, name) {
  const [, ...sections] = changelog.replace(/^\[[^\]]+\]: \S+$/gm, "").split(/^## \[/m);
  const section = sections.find((s) => s.startsWith(`${name}]`));
  if (section === undefined) return null;
  const end = section.indexOf("\n");
  return { heading: section.slice(name.length + 1, end).trim(), body: section.slice(end).trim() };
}

const absolute = (markdown, path, tag) =>
  markdown.replace(/\]\((?![a-z]+:)([^()\s]+)\)/gi, (_, link) => {
    const [file, anchor] = link.split("#");
    const target = file ? posix.join(posix.dirname(path), file) : path;
    return `](${REPO}/blob/${tag}/${target}${anchor ? `#${anchor}` : ""})`;
  });

// GitHub shows a line break inside a paragraph of a Release as a line break, unlike in a
// file, and the changelogs are wrapped. No space belongs where a line ended between two
// Japanese characters, or next to full-width punctuation.
const WIDE = /[\p{Script=Han}\u3000-\u30ff\uff00-\uffef]/u;
const WIDE_PUNCTUATION = /[\u3000-\u303f\u30fb\uff01-\uff0f\uff1a-\uff20\uff3b-\uff65]/;
const STARTS = /^(#{1,6} |[-*+] |\d+\. |---$|>|\||```|<)/;
const ENDS = /^(#{1,6} |---$|\||```|$)/;
function unwrap(markdown) {
  const out = [];
  let code = false;
  for (const line of markdown.split("\n")) {
    const text = line.trim();
    const before = out.at(-1)?.trimEnd() ?? "";
    if (code || !text || STARTS.test(text) || ENDS.test(before.trim())) out.push(line);
    else {
      const ends = [[...before].at(-1), [...text][0]];
      const glued = ends.every((c) => WIDE.test(c)) || ends.some((c) => WIDE_PUNCTUATION.test(c));
      out[out.length - 1] = `${before}${glued ? "" : " "}${text}`;
    }
    if (text.startsWith("```")) code = !code;
  }
  return out.join("\n");
}

const INSTALL = {
  ja:
    "導入: npm にはまだ公開していません。下の Assets の 3 つの `.tgz` をダウンロードして、" +
    "[クイックスタート](docs/quickstart.md#rust-なしで試す)のとおりに入れてください。",
  en:
    "Installing: the packages are not on npm yet. Download the three `.tgz` files under Assets " +
    "and follow the [quickstart](docs/quickstart.en.md#try-it-without-rust).",
};

/** @param {string} root the repository */
export function releaseNotes(root) {
  const read = (path) => readFileSync(join(root, path), "utf8");
  const { version, private: unpublished } = JSON.parse(read("packages/compiler/package.json"));
  if (!VERSION.test(version)) throw new Error(`${version} is not a version like 1.2.3`);
  const tag = `v${version}`;

  const [ja, en] = ["CHANGELOG.md", "CHANGELOG.en.md"].map((path) => {
    const section = sectionOf(read(path), version);
    if (!section) throw new Error(`${path} has no section "## [${version}] - <date>"`);
    if (!/^- \d{4}-\d\d-\d\d$/.test(section.heading))
      throw new Error(`${path}: the heading of ${version} has no date like 2026-01-31`);
    if (!section.body) throw new Error(`${path}: the section of ${version} is empty`);
    return unwrap(absolute(section.body, path, tag));
  });

  const own = `docs/releases/${tag}.md`;
  if (existsSync(join(root, own))) return unwrap(absolute(read(own), own, tag));
  const install = (lang) => (unpublished ? [absolute(INSTALL[lang], "README.md", tag)] : []);
  return `${[...install("ja"), ja, "---", "## English", ...install("en"), en].join("\n\n")}\n`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(releaseNotes(fileURLToPath(new URL("..", import.meta.url))));
  } catch (e) {
    console.error(`No release notes: ${e.message}`);
    process.exit(1);
  }
}
