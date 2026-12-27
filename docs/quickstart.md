# クイックスタート（技術スタック別）

守りたいロジックを `.ts2` に書き、Web アプリに組み込んで、本番用にビルドするまでの手順です。
上から順に、そのまま実行すれば動きます。**このページのコマンドとコードは、変更のたびに CI が
ここから取り出して実行し、ブラウザで動くことを確かめています。**

概念や全体像は [concepts.md](concepts.md) を参照してください。

English: **[quickstart.en.md](quickstart.en.md)**

## 対応スタック

`@ts2vault/vite` は **Vite プラグイン**です。ビルドに Vite を使うスタックに組み込めます。

| スタック | 使うもの |
| --- | --- |
| **React + Vite** | `@ts2vault/runtime/react` の `useVault` / `useVaultCanvas`（このページの本文） |
| **Vue + Vite** | `@ts2vault/runtime/vue` の `useVault` / `useVaultCanvas`（[下記](#vue)） |
| **Svelte + Vite / SvelteKit** | `@ts2vault/runtime/svelte` の `createVault` / `vaultCanvas`（[下記](#svelte)） |
| **フレームワークなし** / その他の Vite ベース | `@ts2vault/runtime` の `loadVm` + `VaultController`（[下記](#フレームワークなしtypescript)） |
| **Next.js（既定）/ webpack など** | プラグインは使えません。CLI で成果物を書き出して読み込みます → [cli.md](cli.md) |

## 0. 前提

- **Node.js 20.19 以上、または 22.12 以上**（下で作るアプリの Vite 8 の要件です。ts2vault 自体は
  Node.js 20 以上、Vite 4 以上で動きます）
- **Git** と、bash か zsh の使えるターミナル（Windows では Git Bash か WSL）
- **Rust** — 必要かどうかは、することによって違います。

| すること | Rust |
| --- | --- |
| [プレイグラウンド](https://daiki-moritake.github.io/ts2vault/)で試す | 不要 |
| 誰かが作った tarball から導入し、開発サーバで動かす（[下記](#rust-なしで試す)） | 不要 |
| リポジトリを clone して導入する（下の手段 A・B） | **必要**（VM をビルドするため） |
| 本番用に、自分の鍵で VM をビルドする（[5](#5-本番用にビルドする)） | **必要**（鍵は VM のビルド時に埋め込まれるため） |
| その VM を使って、アプリをビルドし直す | 不要（VM のファイルと鍵があればよい） |

Rust は [rustup](https://rustup.rs/) で入れてください。必要なターゲット
（`wasm32-unknown-unknown`）は、リポジトリの `rust-toolchain.toml` に従って自動で入ります。

## 1. インストール

> ⚠️ **パッケージはまだ npm に公開していません**。`npm install @ts2vault/vite` は使えないので、
> 次のどちらかの方法で導入します。

| パッケージ | 役割 |
| --- | --- |
| `@ts2vault/vite` | ビルド時に `.ts2` を暗号化バイトコードにする Vite プラグイン。VM の wasm も配信する |
| `@ts2vault/compiler` | プラグインが使うコンパイラと、CLI |
| `@ts2vault/runtime` | ブラウザで VM を動かす部分と、React / Vue / Svelte のバインディング |

**3 つは、必ず同じバージョンで使います。** 更新するときは、3 つまとめて入れ直してください。

### 手段 A — tarball を作って入れる（推奨）

自分のアプリは、ts2vault のリポジトリの**外**に置きます。まず、リポジトリを取得して 3 つの
パッケージを tarball にします。

<!-- smoke: pack -->
```bash
git clone https://github.com/daiki-moritake/ts2vault.git
cd ts2vault
npm install
npm run build:vm                # VM をビルドする（Rust が必要）
mkdir -p ../ts2vault-pkgs
npm pack -w @ts2vault/compiler -w @ts2vault/runtime -w @ts2vault/vite --pack-destination ../ts2vault-pkgs
cd ..
```

次に、アプリに入れます。3 つとも必要です。（`create-vite` を入れてよいかと聞かれたら、`y` と答えて
ください。）

<!-- smoke: app-react -->
```bash
npm create vite@9 my-app -- --template react --no-interactive
cd my-app
npm install -D ../ts2vault-pkgs/ts2vault-compiler-*.tgz ../ts2vault-pkgs/ts2vault-vite-*.tgz
npm install ../ts2vault-pkgs/ts2vault-runtime-*.tgz
```

既にある Vite アプリに入れるときは、そのフォルダで最後の 2 行だけを実行します（tarball への
パスは合わせてください）。

### 手段 B — リポジトリの中にアプリを置く

アプリを ts2vault の npm workspace に入れる方法です。ts2vault 自体も変更しながら試すときに
向いています。

<!-- smoke: app-workspace -->
```bash
git clone https://github.com/daiki-moritake/ts2vault.git
cd ts2vault
npm create vite@9 examples/my-app -- --template react --no-interactive
npm install                     # ts2vault の 3 パッケージもアプリから使えるようになる
npm run build:vm                # VM をビルドする（Rust が必要）
cd examples/my-app
```

### Rust なしで試す

- **[プレイグラウンド](https://daiki-moritake.github.io/ts2vault/)** なら、インストールも不要です。
- [Releases](https://github.com/daiki-moritake/ts2vault/releases) に公開済みのリリースがあれば、
  そのページに 3 つの tarball が添付されています。ダウンロードして `ts2vault-pkgs` フォルダに
  置けば、手段 A の「アプリに入れます」から始められます。開発サーバで動かすところ（4 まで）には
  Rust は要りません。5 の本番用ビルドには、Rust とリポジトリが必要です。同じバージョンの
  リポジトリの取り方は、そこに書いてあります。

## 2. 守りたいロジックを `.ts2` で書く

`.ts2` は TypeScript のサブセットです。モジュール直下の `let x: i32;` が**外から読み書きできる
状態スロット**、`tick()` が **1 回ぶんの実行**です。書ける構文は [language.md](language.md) に
あります。

<!-- smoke: score -->
```ts
// src/logic/score.ts2
const ANSWER: i32 = 3776; // 正解。このファイルの外には書かない

let guess: i32; // 入力: アプリが書き込む
let score: i32; // 出力: アプリが読み取る

function grade(g: i32): i32 {
  return g === ANSWER ? 100 : max(90 - abs(ANSWER - g), 0);
}

export function tick(): void {
  score = grade(guess);
}
```

> **隠したい値は、`.ts2` の中の `const` に書いてください。** 状態スロットは秘密になりません。
> アプリの JS が書き込む値（`initial` や `set()` に渡すもの）は、バンドルに平文で残るからです。
> また、`tick()` は誰でも何度でも呼べるので、答えは試せば推測できます。正式な採点や回数の制限は
> サーバーで行ってください。

小数や文字列など、サブセットにないものを書くと、行と桁を示すビルドエラーになります。
エディタで `.ts2` を補完するには、[language.md](language.md#エディタ補完のセットアップ) の設定が
必要です。

## 3. Vite プラグインを有効にする

<!-- smoke: config-react -->
```js
// vite.config.js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [
    react(),
    ts2vault({
      // 本番用。鍵を渡したときだけ、その鍵でビルドした VM を使う（手順 5）
      wasmPath: process.env.TS2VAULT_KEY_B && "vendor/ts2vault_vm.wasm",
    }),
  ],
});
```

**手段 B の場合**は、次の内容にします。プラグインがリポジトリの VM を自分で見つけるので、
`wasmPath` は不要です。代わりに `dedupe` が必要です。リポジトリにはデモ用の別の React も入って
いて、これがないと React が 2 つ読み込まれ、ビルドは成功するのに画面が真っ白になります
（Vue なら `dedupe: ["vue"]`）。

<!-- smoke: config-workspace -->
```js
// vite.config.js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [react(), ts2vault()],
  resolve: { dedupe: ["react", "react-dom"] },
});
```

これで、`.ts2` に `?vault` を付けて import できます。得られる `logic` には、暗号化された
バイトコード、復号に使う seed、スロット名の表、VM wasm の場所が入っています。本番ビルドに
`.ts2` のソースコードは入りません（開発サーバは、エラー表示のためにソースの行を送ります）。

## 4. React に組み込む

| フック | 用途 | `tick()` |
| --- | --- | --- |
| `useVault` | 採点・検証・料金計算など、結果を画面に出す計算 | 自分で呼ぶ |
| `useVaultCanvas` | ゲームや物理など、`<canvas>` に描く処理 | 毎フレーム自動で呼ばれる |

### 4-a. `useVault` — 計算ロジックを隠す

スロットに `set` して `tick()` を呼び、結果を `state` から読みます。

<!-- smoke: quiz-react -->
```jsx
// src/App.jsx
import { useState } from "react";
import { useVault } from "@ts2vault/runtime/react";
import logic from "./logic/score.ts2?vault";

export default function App() {
  const { ready, error, trap, state, set, tick } = useVault(logic, {
    onTrap: (info) => console.warn("[ts2vault] trap:", info.name, info.message),
  });
  const [guess, setGuess] = useState("");

  if (error) return <p>読み込みに失敗しました: {error.message}</p>;
  if (!ready) return <p>読み込み中…</p>;

  const grade = (event) => {
    event.preventDefault();
    set("guess", Number(guess)); // スロットに書き込む
    tick(); // VM を 1 回実行する
  };

  return (
    <form onSubmit={grade}>
      <label>
        富士山の高さは何メートル？
        <input type="number" value={guess} onChange={(e) => setGuess(e.target.value)} required />
      </label>
      <button>採点する</button>
      <p role="status">得点: {state.score}</p>
      {trap && <p>VM trap: {trap}</p>}
    </form>
  );
}
```

開発サーバを起動し、表示された URL（`http://localhost:5173/` など）を開きます。`3776` と入力すると
100 点、`3770` なら 84 点です。

<!-- smoke: dev -->
```bash
npm run dev
```

「鍵が公開の既定値のまま」という警告が出ますが、開発中はそのままで構いません。

### 4-b. `useVaultCanvas` — canvas に描く

`canvasRef` を `<canvas>` に渡すと、毎フレーム `tick()` が呼ばれ、`.ts2` の中の `clear` / `rect` /
`number` が描画されます。次の例は、マウスで動かす板でボールを跳ね返すゲームです。

<!-- smoke: game -->
```ts
// src/logic/game.ts2
const W: i32 = 320;
const H: i32 = 180;
const BALL: i32 = 8;
const PADDLE: i32 = 48;

let paddleX: i32; // 入力: 板の左端
let lives: i32; // 残り。開始時にアプリが渡す
let score: i32;
let x: i32;
let y: i32;
let dx: i32;
let dy: i32;

export function tick(): void {
  if (dx === 0) {
    dx = 2;
    dy = 2;
  }
  if (lives > 0) {
    x += dx;
    y += dy;
    if (x <= 0 || x >= W - BALL) dx = -dx;
    if (y <= 0) dy = 2;
    if (dy > 0 && y >= H - 16 && x + BALL > paddleX && x < paddleX + PADDLE) {
      dy = -2;
      score++;
    } else if (y > H) {
      lives--;
      y = 0;
    }
  }
  clear(0x101820ff);
  rect(x, y, BALL, BALL, 0xffffffff);
  rect(paddleX, H - 8, PADDLE, 4, 0x66ccffff);
  number(8, 8, score, 0xffffffff);
}
```

<!-- smoke: game-react -->
```jsx
// src/App.jsx
import { useVaultCanvas } from "@ts2vault/runtime/react";
import logic from "./logic/game.ts2?vault";

const W = 320;
const H = 180;

export default function App() {
  const { ready, error, trap, canvasRef, set, recover } = useVaultCanvas(logic, {
    width: W,
    height: H,
    initial: { lives: 3 },
  });

  if (error) return <p>読み込みに失敗しました: {error.message}</p>;

  return (
    <div>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label="ボールを板で跳ね返すゲームの画面"
        style={{ width: W, height: H }}
        onPointerMove={(e) => set("paddleX", e.nativeEvent.offsetX - 24)}
      />
      <p role="status">{trap ? `停止しました（${trap}）` : ""}</p>
      <button onClick={() => recover({ lives: 3 })} disabled={!ready}>
        最初から
      </button>
    </div>
  );
}
```

描画には WebGPU・WebGL2・Canvas 2D のうち、使えるものをこの順に選びます（`backend: "2d"` のように
指定もできます）。キー入力を使う例は、デモの
[examples/demo-react/src/App.jsx](../examples/demo-react/src/App.jsx) にあります。

> **canvas の中身は、スクリーンリーダーには伝わりません。** 描かれるのは画素だけで、DOM には何も
> 残らないからです。上の例のように、`role="img"` と、何の画面かを説明する `aria-label` を必ず
> 付けてください。得点や残りなど、遊ぶのに必要な値は、`module.current?.get("score")`（`module` は
> `useVaultCanvas` の戻り値）で時々読み取り、`role="status"` の要素に文字でも出すことをお勧め
> します。その値は DOM に現れますが、画面に描いた時点で見える値なので、隠していたものが新たに
> 漏れるわけではありません。画面に出していない値は、文字にも出さないでください。

### フックの戻り値

- `useVault` → `{ ready, error, trap, state, tick, set, recover, getStats }`
- `useVaultCanvas` → `{ ready, error, trap, backendName, canvasRef, module, tick, set, recover, getStats }`

どちらも `initial`（スロットの初期値）、`onTrap`、`onError` を渡せます。trap は、ゼロ除算や無限
ループなどで VM が安全に停止した状態です。`recover(initial?)` で VM を作り直すと再開できます。

## 5. 本番用にビルドする

このままでは `npm run build` は**失敗します**。同梱の VM は公開の既定鍵でビルドされていて、誰でも
モジュールを復号できるからです。公開する前に、**自分だけの鍵で VM をビルド**します。

**リリースの tarball から導入した場合**は、手元にまだ ts2vault のリポジトリがありません。Rust を
入れたうえで、アプリのフォルダで次を 1 回だけ実行し、導入したバージョンのソースを取得します
（`main` を clone すると、入れたパッケージより新しい VM になることがあります）。

<!-- smoke: get-source -->
```bash
git clone --branch "v$(node -p 'require("@ts2vault/vite/package.json").version')" \
  https://github.com/daiki-moritake/ts2vault.git ../ts2vault
```

ここから先は、手段 A で導入した人に共通の手順です。

<!-- smoke: release -->
```bash
export TS2VAULT_KEY_B=$(node -p '"0x" + require("crypto").randomBytes(4).toString("hex")')
echo "$TS2VAULT_KEY_B"          # この値を、パスワードと同じように保管する

(cd ../ts2vault && npm run build:vm)
mkdir -p vendor
cp ../ts2vault/crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm vendor/

npm run build
```

`dist/` ができたら、手元で確認します。

<!-- smoke: preview -->
```bash
npm run preview
```

**手段 B の場合**は、VM をビルドし直すだけです。

<!-- smoke: release-workspace -->
```bash
export TS2VAULT_KEY_B=$(node -p '"0x" + require("crypto").randomBytes(4).toString("hex")')
echo "$TS2VAULT_KEY_B"          # この値を、パスワードと同じように保管する

(cd ../.. && npm run build:vm)
npm run build
```

手段 B では、開発サーバも同じ VM を使います。鍵を設定していないターミナルで開発に戻るときは、先に
VM を既定の鍵でビルドし直してください。そのまま `npm run dev` を実行すると、鍵が合わずに止まります。

<!-- smoke: dev-workspace -->
```bash
unset TS2VAULT_KEY_B
(cd ../.. && npm run build:vm)
npm run dev
```

- **鍵は、VM のビルドとアプリのビルドで同じ値にします。** 違っていると、動かないアプリができる前に
  `vite build` が止まります。VM を作り直さない限り、次からは同じ鍵を設定して `npm run build` する
  だけです。
- **パッケージを新しいバージョンに更新したら、VM も作り直します。** `../ts2vault` で
  `git fetch --tags` を実行し、`git checkout v0.2.0` のように導入したバージョンへ切り替えてから、
  上の手順で VM をビルドして `vendor/` にコピーします。鍵は同じ値で構いません。
- 鍵はシェルや CI の**環境変数**で渡します。`.env` に書いても、プラグインには読まれません。
- `vendor/ts2vault_vm.wasm` はアプリのリポジトリにコミットできます。どのみちブラウザに配信される
  ファイルだからです。こうしておけば、アプリの CI には Rust が要りません。鍵の値そのものは
  コミットせず、CI のシークレットに置いてください。
- tarball を作り直すときは、先に `unset TS2VAULT_KEY_B` して `npm run build:vm` を実行します。
  自分の鍵でビルドした VM や、Rust のソースより古い VM が残っていると、pack は失敗します。
- 公開しないデモなどで既定の鍵のままビルドしたいときだけ、`ts2vault({ allowDefaultKeyB: true })`
  を渡します。Rust は不要ですが、分割鍵による保護はなくなります。

鍵で守れるものと守れないものは [security.md](security.md) にまとめています。

## 他のスタック

どのスタックでも、1（導入）・2（`.ts2`）・5（本番ビルド）は同じです。違うのは、アプリの作り方と、
`vite.config.js`、画面のコードだけです。以下は手段 A で tarball を作った後の手順です。

### Vue

<!-- smoke: app-vue -->
```bash
npm create vite@9 my-vue-app -- --template vue --no-interactive
cd my-vue-app
npm install -D ../ts2vault-pkgs/ts2vault-compiler-*.tgz ../ts2vault-pkgs/ts2vault-vite-*.tgz
npm install ../ts2vault-pkgs/ts2vault-runtime-*.tgz
```

<!-- smoke: config-vue -->
```js
// vite.config.js
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [
    vue(),
    ts2vault({ wasmPath: process.env.TS2VAULT_KEY_B && "vendor/ts2vault_vm.wasm" }),
  ],
});
```

戻り値の `ready` / `error` / `trap` / `state` は Vue の ref です。テンプレートではそのまま、
スクリプトでは `state.value` のように使います。

<!-- smoke: quiz-vue -->
```vue
<!-- src/App.vue -->
<script setup>
import { ref } from "vue";
import { useVault } from "@ts2vault/runtime/vue";
import logic from "./logic/score.ts2?vault";

const { ready, error, state, set, tick } = useVault(logic);
const guess = ref("");

function grade() {
  set("guess", Number(guess.value));
  tick();
}
</script>

<template>
  <p v-if="error">読み込みに失敗しました: {{ error.message }}</p>
  <p v-else-if="!ready">読み込み中…</p>
  <form v-else @submit.prevent="grade">
    <label>富士山の高さは何メートル？ <input v-model="guess" type="number" required /></label>
    <button>採点する</button>
    <p role="status">得点: {{ state.score }}</p>
  </form>
</template>
```

canvas に描くときは `useVaultCanvas` です（`game.ts2` は [4-b](#4-b-usevaultcanvas--canvas-に描く) の
もの）。

<!-- smoke: game-vue -->
```vue
<!-- src/App.vue -->
<script setup>
import { useVaultCanvas } from "@ts2vault/runtime/vue";
import logic from "./logic/game.ts2?vault";

const { ready, trap, canvasRef, set, recover } = useVaultCanvas(logic, {
  width: 320,
  height: 180,
  initial: { lives: 3 },
});
</script>

<template>
  <canvas
    ref="canvasRef"
    role="img"
    aria-label="ボールを板で跳ね返すゲームの画面"
    style="width: 320px; height: 180px"
    @pointermove="(e) => set('paddleX', e.offsetX - 24)"
  />
  <p role="status">{{ trap ? `停止しました（${trap}）` : "" }}</p>
  <button :disabled="!ready" @click="recover({ lives: 3 })">最初から</button>
</template>
```

動くデモ: [examples/demo-vue](../examples/demo-vue)

### Svelte

<!-- smoke: app-svelte -->
```bash
npm create vite@9 my-svelte-app -- --template svelte --no-interactive
cd my-svelte-app
npm install -D ../ts2vault-pkgs/ts2vault-compiler-*.tgz ../ts2vault-pkgs/ts2vault-vite-*.tgz
npm install ../ts2vault-pkgs/ts2vault-runtime-*.tgz
```

<!-- smoke: config-svelte -->
```js
// vite.config.js
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [
    svelte(),
    ts2vault({ wasmPath: process.env.TS2VAULT_KEY_B && "vendor/ts2vault_vm.wasm" }),
  ],
});
```

`createVault` は store を返します。`$vault` で `{ ready, error, trap, state }` を読み、
`vault.set()` と `vault.tick()` で動かします。

<!-- smoke: quiz-svelte -->
```svelte
<!-- src/App.svelte -->
<script>
  import { createVault } from "@ts2vault/runtime/svelte";
  import logic from "./logic/score.ts2?vault";

  const vault = createVault(logic);
  let guess = $state();

  function grade(event) {
    event.preventDefault();
    vault.set("guess", guess);
    vault.tick();
  }
</script>

{#if $vault.error}
  <p>読み込みに失敗しました: {$vault.error.message}</p>
{:else if !$vault.ready}
  <p>読み込み中…</p>
{:else}
  <form onsubmit={grade}>
    <label>富士山の高さは何メートル？ <input type="number" bind:value={guess} required /></label>
    <button>採点する</button>
    <p role="status">得点: {$vault.state.score}</p>
  </form>
{/if}
```

canvas に描くときは、`vaultCanvas` という action を使います。action は値を返せないので、
`set` や `recover` は `onReady` で受け取ります。`svelte-ignore` の行があるのは、HTML では許されて
いる canvas の `role="img"` に、Svelte が警告を出すからです。

<!-- smoke: game-svelte -->
```svelte
<!-- src/App.svelte -->
<script>
  import { fromAction } from "svelte/attachments";
  import { vaultCanvas } from "@ts2vault/runtime/svelte";
  import logic from "./logic/game.ts2?vault";

  let game = $state();
  let trap = $state("");
  const params = {
    logic,
    width: 320,
    height: 180,
    initial: { lives: 3 },
    onReady: (handle) => (game = handle),
    onTrap: (info) => (trap = info.name),
  };

  function restart() {
    trap = "";
    game.recover({ lives: 3 });
  }
</script>

<!-- svelte-ignore a11y_no_interactive_element_to_noninteractive_role -->
<canvas
  {@attach fromAction(vaultCanvas, () => params)}
  role="img"
  aria-label="ボールを板で跳ね返すゲームの画面"
  style="width: 320px; height: 180px"
  onpointermove={(e) => game?.set("paddleX", e.offsetX - 24)}
></canvas>
<p role="status">{trap ? `停止しました（${trap}）` : ""}</p>
<button onclick={restart} disabled={!game}>最初から</button>
```

例は Svelte 5 の書き方です。Svelte 3・4 では、`let guess = $state();` を `let guess;` に、
`onsubmit` を `on:submit` に、`@attach` の行を `use:vaultCanvas={params}` に読み替えてください。
バインディング自体は 3・4・5 のどれでも同じように使えます。

SvelteKit では、VM はブラウザでだけ動きます。サーバーで描画する間、`createVault` は
`ready: false` のままです。

動くデモ: [examples/demo-svelte](../examples/demo-svelte)

### フレームワークなし（TypeScript）

<!-- smoke: app-vanilla -->
```bash
npm create vite@9 my-ts-app -- --template vanilla-ts --no-interactive
cd my-ts-app
npm install -D ../ts2vault-pkgs/ts2vault-compiler-*.tgz ../ts2vault-pkgs/ts2vault-vite-*.tgz
npm install ../ts2vault-pkgs/ts2vault-runtime-*.tgz
```

<!-- smoke: config-vanilla -->
```js
// vite.config.js
import { defineConfig } from "vite";
import ts2vault from "@ts2vault/vite";

export default defineConfig({
  plugins: [ts2vault({ wasmPath: process.env.TS2VAULT_KEY_B && "vendor/ts2vault_vm.wasm" })],
});
```

**TypeScript のアプリでは、`?vault` の import に型を付けるために、次のファイルを足します。**
React・Vue・Svelte でも同じです。

<!-- smoke: types -->
```ts
// src/ts2vault.d.ts
/// <reference types="@ts2vault/vite/client" />
```

<!-- smoke: quiz-vanilla -->
```ts
// src/main.ts
import { loadVm, VaultController } from "@ts2vault/runtime";
import logic from "./logic/score.ts2?vault";

document.querySelector("#app")!.innerHTML = `
  <form>
    <label>富士山の高さは何メートル？ <input type="number" required></label>
    <button>採点する</button>
    <p role="status"></p>
  </form>`;
const form = document.querySelector("form")!;
const input = document.querySelector("input")!;
const status = document.querySelector("[role=status]")!;

async function start() {
  const vm = await loadVm(logic.wasm);
  const quiz = new VaultController(vm, logic);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    quiz.set("guess", Number(input.value));
    const result = quiz.tick(); // "ok" か、trap の名前
    status.textContent = result === "ok" ? `得点: ${quiz.get("score")}` : `trap: ${result}`;
  });
}

start().catch((error) => {
  status.textContent = `読み込みに失敗しました: ${error.message}`;
});
```

**`loadVm()` は、`.ts2` モジュール 1 つにつき 1 回呼びます。** 1 つの VM に入るモジュールは 1 つだけ
です。同じ wasm を何度読み込んでも、ダウンロードは 1 回で済みます。

`VaultController` の下には、より低レベルの `VaultModule` があります。canvas に描く関数は
`@ts2vault/runtime/canvas` と `@ts2vault/runtime/backends` にあります。

## 次に読むもの

- [examples/recipes/](../examples/recipes/) — ゲーム以外の実用例が 7 つあります（ライセンス検証、
  採点、レート制限、固定小数点、合言葉、価格計算、A/B 振り分け）。どれも検証スクリプト付きです。
- [getting-started.md](getting-started.md) — プラグインのオプション、trap からの回復
- [integration.md](integration.md) — テスト（Vitest）、Web Worker、CSP などサーバーの設定
- [language.md](language.md) — `.ts2` の言語仕様
- [security.md](security.md) — 何を守り、何を守らないか。鍵の扱い
