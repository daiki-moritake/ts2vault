// The editor setup in docs/language.md, tried on the server that VS Code talks to
// (tsserver). The two configuration files are taken out of the page, and the app around
// them is a strict one, because the setup must help with .ts2 without loosening the rest.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "../src/index.js";
import { parsePage } from "../../../scripts/quickstart/page.mjs";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const TSSERVER = createRequire(import.meta.url).resolve("typescript/lib/tsserver.js");
const read = (path) => readFileSync(join(REPO, path), "utf8");
const PAGES = ["docs/language.md", "docs/language.en.md"];

// Every feature that an editor could stumble over: state arrays in one and two dimensions,
// of numbers and of booleans, their length, for-of over them, enums, tables, unsigned colors, assertions, and each
// built-in and Math function.
const FEATURES = `
enum Phase { Idle, Run = 4 }
const TABLE: i32[] = [3, 5, 8];
const COLOR: i32 = 0xff8800ff;
const DEBUG = false;
const SOLID: boolean[] = [true, false, !DEBUG];
let hp: i32;
let alive: boolean;
let seen: boolean[9];
let walls: boolean[4][3];
let start: i32;
let board: i32[9];
let grid: i32[4][3];
let phase: i32;
function sum(n: i32): i32 {
  let total: i32 = 0;
  for (const x of board) total += x;
  for (let i: i32 = 0; i < n; i++) {
    if (i === 2 || !start) continue;
    total += TABLE[i % TABLE.length];
  }
  for (let r: i32 = 0; r < grid.length; r++) {
    for (let c: i32 = 0; c < grid[r].length; c++) total += grid[r][c] ** 2;
  }
  return total;
}
function near(a: i32, b: i32, wide: boolean): boolean {
  return abs(a - b) < (wide ? 8 : 4);
}
export function tick(): void {
  let speed = 2;
  let hit = near(hp, start, alive) && !seen[2];
  hit ||= SOLID[hp & 1] !== walls[1][2];
  for (const s of seen) if (s) hit = true;
  alive = hp > 0 || hit;
  seen[hash(seen, 2) & 7] &&= alive === true;
  walls[0][seen.length % 3] = (hp > 3) as boolean;
  switch (alive) {
    case true:
      speed ||= hp && start;
      break;
  }
  hp = clamp(hp - speed, 0, 100);
  board[0] = min(hp, start) + max(1, 2) + abs(-hp) + sign(hp);
  grid[1][2] = min3(1, 2, hp) + max3(1, 2, hp) + (hp & 0xff) as i32;
  grid[2][0] = mulfp(hp, 3, 8) + divfp(hp, 3, 8) + avg(hp, 2) + isqrt(hp);
  grid[3][1] = tofp(hp, 8) + fromfp(hp, 8) + lerp(0, 9, hp, 8);
  hp = Math.floor(hp / 3) + Math.ceil(hp * 7 / 3) + Math.round(hp * 11 / 10) + Math.trunc(hp / 2);
  hp = Math.max(hp, 1, start) + Math.min(hp, 9) + Math.abs(-hp) + Math.sign(hp) + Math.imul(hp, 5);
  hp += Math.pow(hp, 3) + Math.floor(Math.sqrt(hp));
  hp **= 2;
  phase = hp > 0 && start > 0 ? Phase.Run : Phase.Idle;
  if (hash("open") === hash(board, 4) || hash("wide open") === hash(board, board.length)) hp = sum(3);
  switch (phase) {
    case Phase.Run:
      hp++;
      break;
    default:
      hp += 1;
  }
  clear(COLOR);
  rect(1, 2, 3, 4, COLOR);
  number(5, 6, hp, 0xffffffff);
}
`;

// Valid .ts2 that TypeScript cannot accept, and what the page says to write instead. The page
// shows both, so a mark that it does not explain is a gap in the page.
const FALSE_MARKS = [
  ["x = a > b", "x = a > b ? 1 : 0", "Type 'boolean' is not assignable to type 'number'"],
  ["x = !a", "x = a ? 0 : 1", "Type 'boolean' is not assignable to type 'number'"],
  ["x = 'A'", "x = 65", "Type 'string' is not assignable to type 'number'"],
  [
    "const K: i32[3] = [1, 2, 3]",
    "const K: i32[] = [1, 2, 3]",
    "Type 'number[]' is not assignable to type 'number'",
  ],
];
const moduleWith = (code) => {
  const [top, body] = code.startsWith("const") ? [`${code};`, "x = K[a];"] : ["", `${code};`];
  return `let a: i32;\nlet b: i32;\nlet x: i32;\n${top}\nexport function tick(): void {\n  ${body}\n}\n`;
};

const page = (path) => {
  const text = read(path);
  const heading = text.search(/^## (エディタ補完のセットアップ|Editor-completion setup)$/m);
  const section = text.slice(heading, text.indexOf("\n## ", heading + 1));
  return parsePage(section).filter((block) => block.lang === "json");
};
const json = (block) => JSON.parse(block.code.replace(/^\/\/.*\n/, ""));

// The part of the tsserver protocol this needs: requests one at a time, by sequence number.
function startServer(cwd) {
  const child = spawn(process.execPath, [TSSERVER, "--disableAutomaticTypingAcquisition"], {
    cwd,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const waiting = new Map();
  let buffer = Buffer.alloc(0);
  let seq = 0;
  child.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const header = buffer.toString("latin1").match(/Content-Length: (\d+)\r?\n\r?\n/);
      if (!header) return;
      const from = header.index + header[0].length;
      const to = from + Number(header[1]);
      if (buffer.length < to) return;
      const message = JSON.parse(buffer.subarray(from, to).toString("utf8"));
      buffer = buffer.subarray(to);
      if (message.type === "response") waiting.get(message.request_seq)?.(message);
    }
  });
  const send = (command, args) => {
    child.stdin.write(
      `${JSON.stringify({ seq: ++seq, type: "request", command, arguments: args })}\n`,
    );
    return seq;
  };
  const ask = (command, args) =>
    new Promise((resolve, reject) => {
      waiting.set(send(command, args), (reply) =>
        reply.success ? resolve(reply.body) : reject(new Error(`${command}: ${reply.message}`)),
      );
    });
  return {
    // As VS Code does it for a file that settings.json associates with TypeScript.
    open: (file) =>
      send("open", { file, fileContent: readFileSync(file, "utf8"), scriptKindName: "TS" }),
    ask,
    async problems(file) {
      const found = [];
      for (const command of ["syntacticDiagnosticsSync", "semanticDiagnosticsSync"])
        for (const { start, text } of await ask(command, { file }))
          found.push(`${start.line}:${start.offset} ${text}`);
      return found;
    },
    stop: () => child.kill(),
  };
}

for (const path of PAGES) {
  test(`editor: the setup in ${path} completes .ts2 and reports no false errors`, async (t) => {
    const app = mkdtempSync(join(tmpdir(), "ts2-editor-"));
    const [config, settings] = page(path);
    assert.equal(settings.file, ".vscode/settings.json");
    assert.deepEqual(json(settings), { "files.associations": { "*.ts2": "typescript" } });

    // What `npm install` puts there: the package as it is published, not a link.
    const installed = join(app, "node_modules/@ts2vault/compiler");
    for (const part of ["package.json", "types"])
      cpSync(join(REPO, "packages/compiler", part), join(installed, part), { recursive: true });

    const logic = dirname(join(app, config.file));
    mkdirSync(logic, { recursive: true });
    const sources = new Map([["features.ts2", FEATURES]]);
    for (const block of parsePage(read(PAGES[0].replace("language", "quickstart"))))
      if (block.lang === "ts" && block.file.endsWith(".ts2"))
        sources.set(block.file.split("/").at(-1), block.code);
    for (const dir of readdirSync(join(REPO, "examples/recipes"), { withFileTypes: true }))
      for (const name of dir.isDirectory() ? readdirSync(join(dir.parentPath, dir.name)) : [])
        if (name.endsWith(".ts2"))
          sources.set(`${dir.name}-${name}`, read(`examples/recipes/${dir.name}/${name}`));
    assert.ok(sources.size >= 10, [...sources.keys()].join());
    // The page lists its example by name. The reader is told to add the others.
    assert.ok(json(config).files.every((name) => sources.has(name)));
    sources.set(
      "wrong.ts2",
      'let a: i32;\nexport function tick(): void {\n  a = mni(1, 2);\n  a = min(1);\n  a = "x";\n}\nfunction f(): i32 {\n  if (a > 1) return 1;\n}\n',
    );
    for (const [i, codes] of FALSE_MARKS.entries())
      for (const [j, code] of codes.slice(0, 2).entries())
        sources.set(`mark-${i}-${j}.ts2`, moduleWith(code));
    for (const [name, code] of sources) writeFileSync(join(logic, name), code);
    writeFileSync(
      join(app, config.file),
      JSON.stringify({ ...json(config), files: [...sources.keys()] }),
    );

    writeFileSync(
      join(app, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          noEmit: true,
        },
        include: ["src"],
      }),
    );
    writeFileSync(
      join(app, "src/app.ts"),
      "export const x: string = null;\nexport const y = min(1, 2);\n",
    );

    const server = startServer(app);
    t.after(() => {
      server.stop();
      rmSync(app, { recursive: true, force: true });
    });

    const compiled = compile(FEATURES, { seed: 1 });
    assert.ok(compiled.module.length > 0, "the fixture is valid .ts2");
    for (const name of sources.keys()) server.open(join(logic, name));
    for (const name of sources.keys())
      if (!/^wrong|^mark-\d-0/.test(name))
        assert.deepEqual(await server.problems(join(logic, name)), [], name);

    const section = read(path).replace(/\s+/g, " ");
    for (const [i, [marked, instead, message]] of FALSE_MARKS.entries()) {
      for (const code of [marked, instead]) {
        assert.ok(section.includes(`\`${code}\``), `${path} shows ${code}`);
        assert.ok(compile(moduleWith(code), { seed: 1 }).module.length > 0, code);
      }
      const found = await server.problems(join(logic, `mark-${i}-0.ts2`));
      assert.equal(found.length, 1, `${marked}: ${found}`);
      assert.ok(found[0].includes(message), `${marked}: ${found}`);
    }

    const mistakes = (await server.problems(join(logic, "wrong.ts2"))).join("\n");
    assert.match(mistakes, /^3:7 Cannot find name 'mni'/m);
    assert.match(mistakes, /^4:7 Expected 2 arguments, but got 1/m);
    assert.match(mistakes, /^5:3 Type 'string' is not assignable to type 'number'/m);
    // It gives 0 here and undefined in JavaScript.
    assert.match(mistakes, /^7:15 Not all code paths return a value/m);

    const at = { file: join(logic, "wrong.ts2"), line: 3, offset: 3 };
    const { entries } = await server.ask("completionInfo", at);
    const names = new Set(entries.map((e) => e.name));
    for (const name of ["a", "min", "clamp", "mulfp", "isqrt", "lerp", "hash", "rect"])
      assert.ok(names.has(name), `completion offers ${name}`);
    assert.ok(!names.has("document"), "completion offers nothing from the browser");

    // The app's own files are checked as strictly as before and see no .ts2 names.
    server.open(join(app, "src/app.ts"));
    const inApp = (await server.problems(join(app, "src/app.ts"))).join("\n");
    assert.match(inApp, /^1:14 Type 'null' is not assignable to type 'string'/m);
    assert.match(inApp, /^2:18 Cannot find name 'min'/m);
  });
}

test("editor: the declarations cover every built-in function", () => {
  const types = read("packages/compiler/types/ts2.d.ts");
  const declared = new Set([...types.matchAll(/^declare function (\w+)/gm)].map((m) => m[1]));
  const documented = read("docs/language.md").match(/\b[a-z]\w*(?=\()/g);
  for (const name of new Set(documented)) {
    // A name is a built-in if the compiler accepts it without a definition.
    if (declared.has(name) || ["tick", "for", "if", "while", "switch", "function"].includes(name))
      continue;
    let message = "";
    try {
      compile(`let a: i32;\nexport function tick(): void { a = ${name}(1); }`, { seed: 1 });
    } catch (e) {
      message = e.message;
    }
    assert.match(message, /unknown function/i, `${name} is a built-in without a declaration`);
  }
});
