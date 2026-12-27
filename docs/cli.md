# CLI — `ts2vault compile`

> English version: [cli.en.md](cli.en.md)

Vite プラグインは Vite でしか動きません。Next.js・webpack・esbuild・素の `<script>`・サーバーなど、
ほかの環境で使うときは CLI を使います。`.ts2` を**成果物**（JSON ファイル 1 つ）にコンパイルし、
VM の wasm と一緒に配信します。暗号化と難読化の内容は、プラグインが出力するものと同じです。

## 準備

CLI は `@ts2vault/compiler` に、実行側は `@ts2vault/runtime` に入っています。
[quickstart.md の手段 A](quickstart.md#手段-a--tarball-を作って入れる推奨) で tarball を作り、
自分のアプリのフォルダで次を実行します。

<!-- smoke: cli-install -->
```bash
npm install ../ts2vault-pkgs/ts2vault-compiler-*.tgz ../ts2vault-pkgs/ts2vault-runtime-*.tgz
```

**サーバーで成果物を読み込むなら、コンパイラに `-D` を付けないでください。** 読み込むコードは、
実行時に `@ts2vault/compiler/artifact` を import します。本番用のインストール
（`npm ci --omit=dev`）では開発用の依存が入らないので、`-D` だと起動に失敗します。成果物を読むのが
ブラウザ向けのバンドルだけなら、コンパイラは `-D` でも構いません。

コンパイルだけなら Rust は不要です。一緒に配信する VM の wasm は、`ts2vault` のリポジトリで
`npm run build:vm` を実行して作ります。こちらには Rust が必要です。

## 使い方

例として、2 つの数を足すだけのロジックを用意します。

<!-- smoke: cli-logic -->
```ts
// src/logic.ts2
let a: i32;
let b: i32;
let sum: i32;

export function tick(): void {
  sum = a + b;
}
```

VM をビルドし、ロジックをコンパイルして、VM の wasm を成果物の隣にコピーします。`public/` が
なければ作られます。

<!-- smoke: cli-compile -->
```bash
VM=../ts2vault/crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm
(cd ../ts2vault && npm run build:vm)
npx ts2vault compile src/logic.ts2 -o public/logic.vault.json --copy-wasm --wasm "$VM"
```

**この 2 ファイルを一緒に配信すれば、そのまま動きます。** VM のビルドは、一度済ませれば鍵を
変えるまで省けます。コピーの前に、その VM でモジュールが開けることを確かめるので、鍵の違う
組み合わせはここでエラーになります。`@ts2vault/vite` も入っているアプリや、ts2vault のリポジトリの
中では、`--wasm` を省略できます。

**本番用には、自分だけの鍵を使います。** 同じ鍵で VM とモジュールの両方をビルドしてください。
`--require-key-b` を付けると、鍵の設定を忘れたときに失敗します。

<!-- smoke: cli-release -->
```bash
export TS2VAULT_KEY_B=$(node -p '"0x" + require("crypto").randomBytes(4).toString("hex")')
echo "$TS2VAULT_KEY_B"          # この値を、パスワードと同じように保管する

VM=../ts2vault/crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm
(cd ../ts2vault && npm run build:vm)
npx ts2vault compile src/logic.ts2 -o public/logic.vault.json --copy-wasm --wasm "$VM" --require-key-b
```

主なオプションです。全部を見るには `npx ts2vault compile --help` を実行してください。

| オプション | 意味 |
| --- | --- |
| `-o, --out <file>` | 成果物の出力先（既定は `<入力のパス>.vault.json`）。フォルダがなければ作る |
| `--copy-wasm` | VM の wasm を成果物の隣にコピーする。モジュールを開けない VM ならエラーにする |
| `--wasm <file>` | 使う VM の wasm。省略すると、インストール済みの `@ts2vault/vite`、ts2vault のリポジトリのビルド結果の順に探す |
| `--key-b <n>` | 分割鍵。VM に埋め込んだ値と同じにする。環境変数 `TS2VAULT_KEY_B` で渡すほうが安全（コマンドの履歴に残らない） |
| `--require-key-b` | 鍵が公開の既定値のままなら失敗する |
| `--seed <n>` | 毎回同じバイト列を出力する。**テスト専用**（下記） |
| `--no-flatten` | 制御フローの平坦化をやめる。小さくなるが、保護は弱くなる |
| `--weave-rate <r>`・`--fuse-rate <r>` | ダミー命令の割合と、演算を融合する割合（0 と 1 の間の数。既定は 0.0625 と 0.5）。下げると小さく速くなるが、難読化は薄くなる（[実測](design/deobf-cost-metric.md#2-量は何で決まり何を代償にするか)） |
| `--src-map` | trap が起きた `.ts2` の行を引く表を含める。本物のコードとデコイ（偽の経路）を見分ける手がかりにもなるので、**公開するビルドでは付けない**（[理由](security.md#7-限界正直に)） |
| `--diagnostics` | 残りのシード・保護レポート・暗号化する前のサイズを含める。シードがあると難読化の多くを元に戻せるので、**この成果物は公開しない** |
| `--pretty` | JSON を読みやすく整形する |

> **`--seed` を本番ビルドに使わないでください。** 何も指定しなければ、難読化に使う乱数（シード）は
> 毎回変わります。`--seed` を付けると、そのすべてが 1 つの値から計算されます。その値は成果物に
> 書かれるので、本来は公開されないシードまで、誰でも計算できるようになります。使うと CLI が警告を
> 出します。同じ成果物を後から作り直したいときは、
> [別の方法](#公開した成果物を再現する)を使ってください。

## 動かす

成果物は、`@ts2vault/compiler/artifact` の `deserializeArtifact` で読み込みます。この入口は
コンパイラ本体を含まないので、アプリのバンドルは大きくなりません。

<!-- smoke: cli-browser -->
```js
import { deserializeArtifact } from "@ts2vault/compiler/artifact";
import { loadVm, VaultController } from "@ts2vault/runtime";

// 1. 成果物を取得する
const url = new URL("/logic.vault.json", location.href);
const logic = deserializeArtifact(await (await fetch(url)).json());

// 2. 隣にある VM の wasm を読み込む
const vm = await loadVm(new URL(logic.wasm, url));

// 3. スロットに書き込み、実行し、読み取る
const ctrl = new VaultController(vm, logic, {
  onTrap: (info) => console.warn("trap", info),
});
ctrl.set("a", 6).set("b", 7);
ctrl.tick();
console.log(ctrl.get("sum")); // 13
```

サーバーなど Node.js で動かすときは、ファイルから読み込みます。ビルドが正しくできたかを手元で
確かめるのにも使えます。

<!-- smoke: cli-node -->
```js
// check.mjs
import { readFile } from "node:fs/promises";
import { deserializeArtifact } from "@ts2vault/compiler/artifact";
import { loadVm, VaultController } from "@ts2vault/runtime";

const logic = deserializeArtifact(await readFile("public/logic.vault.json", "utf8"));
const vm = await loadVm(await readFile(`public/${logic.wasm}`));

const ctrl = new VaultController(vm, logic);
ctrl.set("a", 6).set("b", 7);
ctrl.tick();
console.log(ctrl.get("sum"));
```

<!-- smoke: cli-check -->
```bash
node check.mjs                  # 13 と表示される
```

React・Vue・Svelte のバインディングにも、`logic` をそのまま渡せます。その場合は、`logic.wasm` を
`new URL(logic.wasm, url).href` に置き換えてから渡してください。

## 成果物の中身

<!-- smoke: cli-artifact -->
```json
{
  "format": 1,
  "module": "暗号化されたバイトコード（base64）",
  "seed": 8228,
  "nonce": 0,
  "globals": ["a", "b", "sum"],
  "globalIndex": [["a", 0], ["b", 1], ["sum", 2]],
  "srcMap": [],
  "wasm": "ts2vault_vm.wasm",
  "bytecodeVersion": 10
}
```

- 入っているのは、読み込みに必要なものと、どの VM が必要かを示す `bytecodeVersion` だけです。
  プラグインの本番ビルドと同じく、難読化に使った残りのシードや、適用した難読化の集計は書かれません。
- **鍵（`keyB`）は決して書き込まれません。** 鍵は VM の wasm の中にだけあります。
- `srcMap` は、`--src-map` を付けなければ空です。trap が起きても、`onTrap` には名前とコード上の
  位置（`pc`）が渡されます。付けると、`.ts2` の行と桁も分かるようになります（ソースコードは
  含みません）。
- `--diagnostics` を付けると、`plaintextSize`（暗号化する前のサイズ）・`build`（残りのシード）・
  `report`（保護レポート）が加わります。
- `wasm` は、成果物から見た VM のファイル名です。VM が成果物と同じフォルダ（か、その下）に
  ないときは、この項目は書かれません。その場合は、VM の URL を自分で `loadVm()` に渡してください。

## 公開した成果物を再現する

出荷したものと同じバイト列を後から作り直したいときも、`--seed` は使わないでください（理由は
[上記](#使い方)）。代わりに、互いに無関係な乱数を 4 つ選んで記録しておき、短いスクリプトで
ビルドします。

<!-- smoke: cli-rebuild -->
```js
// rebuild.mjs
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { compile, serializeArtifact } from "@ts2vault/compiler";
import { parseU32 } from "@ts2vault/compiler/keys";

// この確認がないと、鍵の設定を忘れたときに、公開されている既定の鍵が黙って使われる
const keyB = parseU32(process.env.TS2VAULT_KEY_B, "TS2VAULT_KEY_B");
if (keyB === undefined) throw new Error("set TS2VAULT_KEY_B to the key of the VM you shipped");

// 1 回目はシードを選んで記録し、2 回目からは同じ記録を使う
const RECORD = "build-seeds.json";
if (!existsSync(RECORD)) {
  const [seed, layoutSeed, flattenSeed, hashSeed] = crypto.getRandomValues(new Uint32Array(4));
  writeFileSync(RECORD, JSON.stringify({ seed, layoutSeed, flattenSeed, hashSeed }));
}

const seeds = JSON.parse(readFileSync(RECORD, "utf8"));
const result = compile(readFileSync("src/logic.ts2", "utf8"), { ...seeds, keyB });
writeFileSync("public/logic.vault.json", JSON.stringify(serializeArtifact(result)));
```

<!-- smoke: cli-rebuild-run -->
```bash
node rebuild.mjs                # VM の wasm は、先に --copy-wasm で隣にコピーしておく
```

`TS2VAULT_KEY_B` には、VM をビルドしたときと同じ値を設定しておきます。設定がなければ、スクリプトは
何も書かずに止まります。記録・鍵・ソース・ts2vault のバージョンが同じなら、同じバイト列になります。
4 つのシードのうち、成果物から直接読めるのは `seed` だけです。**`build-seeds.json` は公開もコミットも
しないでください。** Vite プラグインでは、`rotateSeed: true` を指定すると、同じ役割の台帳が自動で
残ります（[security.md](security.md#5-鍵ローテーション)）。

## 限界

CLI で作った成果物の強さは、プラグインで作ったものと同じで、[security.md](security.md) の説明が
そのまま当てはまります。難読化は静的解析のコストを上げますが、実行の様子を追う動的トレースは
防げません。最終的な判定（正となるチェック）はサーバーに置いてください。
