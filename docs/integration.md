# テスト・Web Worker・公開時の設定

最初の `.ts2` モジュールが動いたあとに必要になることをまとめます。テストの書き方、Web Worker での
動かし方、サーバー側で許可が要る設定です。プラグインの導入は [quickstart.md](quickstart.md) を
参照してください。

English: **[integration.en.md](integration.en.md)**

## `.ts2` をテストする

[Vitest](https://vitest.dev/) は `vite.config.js` を読むので、追加の設定なしで `?vault` を import
できます。テストで動くのは、本物の VM と、難読化済みの本物のバイトコードです。次のモジュールを例に
します。

```ts
// src/score.ts2
const ANSWER: i32 = 42;

let guess: i32;
let score: i32;

export function tick(): void {
  score = max(100 - abs(ANSWER - guess), 0);
}
```

**ロジックだけのテスト**にブラウザは要りません。`VaultController` を使うと、スロットを名前で読み書き
できます。

```js
// src/score.test.js
import { expect, test } from "vitest";
import { loadVm, VaultController } from "@ts2vault/runtime";
import logic from "./score.ts2?vault";

test("2 だけ外れた解答は 98 点", async () => {
  const vault = new VaultController(await loadVm(logic.wasm), logic);
  vault.set("guess", 40);
  expect(vault.tick()).toBe("ok"); // trap したときは、その名前が返る
  expect(vault.get("score")).toBe(98);
});
```

**コンポーネントのテスト**には、DOM のある環境を使います（`npm i -D jsdom`）。

```jsx
// src/Grader.jsx
import { useVault } from "@ts2vault/runtime/react";
import logic from "./score.ts2?vault";

export function Grader() {
  const { ready, error, state, set, tick } = useVault(logic);
  const grade = () => {
    set("guess", 40);
    tick();
  };

  if (error) return <p>読み込めませんでした: {error.message}</p>;
  if (!ready) return <p>読み込み中…</p>;
  return <button onClick={grade}>得点: {state.score}</button>;
}
```

```jsx
// src/Grader.test.jsx
// @vitest-environment jsdom
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { Grader } from "./Grader.jsx";

test("ボタンに得点が出る", async () => {
  const page = document.createElement("div");
  createRoot(page).render(<Grader />);

  // VM の読み込みは非同期なので、ボタンが出るまで待つ（Testing Library なら
  // findByRole() が同じことをする）
  const button = await vi.waitUntil(() => page.querySelector("button"));
  button.click();
  await vi.waitUntil(() => button.textContent === "得点: 98");
});
```

- 難読化の結果はビルドごとに変わり、テストの実行ごとにも変わります。バイト列やステップ数ではなく、
  計算の結果を比べてください。
- jsdom は描画できません。canvas を使うコンポーネントは、[Playwright](https://playwright.dev/) などを
  使って本物のブラウザでテストしてください。
- Svelte の `createVault` は、サーバー上と同じく、ブラウザのない環境では準備完了になりません。これも
  jsdom でテストしてください。

## Web Worker で動かす

`?vault` のモジュールは、開発中も本番ビルドでも、そのまま Web Worker の中で動きます。Vite が Worker
用に作るバンドルにもプラグインが自動で入るので、`vite.config.js` の `worker.plugins` に書く必要は
ありません。対応している Vite のメジャーバージョン（4〜8）のすべてで同じです。

```js
// src/score.worker.js
import { loadVm, VaultController } from "@ts2vault/runtime";
import logic from "./score.ts2?vault";

const vault = loadVm(logic.wasm).then((vm) => new VaultController(vm, logic));

self.onmessage = async (event) => {
  const v = await vault;
  v.set("guess", event.data);
  const result = v.tick();
  self.postMessage(result === "ok" ? v.get("score") : `VM trap: ${result}`);
};
```

```js
// src/main.js
const worker = new Worker(new URL("./score.worker.js", import.meta.url), { type: "module" });
worker.onmessage = (event) => console.log(event.data); // 98
worker.postMessage(40);
```

- Worker にだけ別のオプションを渡したいときなどに、自分で `worker.plugins` へ書いた場合は、そちらが
  使われます。
- インラインの Worker（`?worker&inline`）では、`base` に相対パスを使えません。ファイルから読み込まれる
  わけではないので、VM までの相対パスの起点になるアドレスがないためです。

## 公開時の設定

ビルドすると、VM はスクリプトと同じ場所に、`ts2vault_vm-<ハッシュ>.wasm` という独立したファイルとして
出力されます。ほかのアセットと一緒にデプロイしてください。

サイトが **Content-Security-Policy** を送っている場合は、`script-src` で WebAssembly を許可する必要が
あります。

```text
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'
```

- `'wasm-unsafe-eval'` が許可するのは WebAssembly だけです。`'unsafe-eval'` は必要ありません。ブラウザの
  メッセージが勧めることもありますが、`eval()` まで許可してしまいます。
- この指定がないと VM は読み込めず、`error`／`onError` にその旨のエラーが届きます。
- ブラウザは VM を `fetch()` でダウンロードします。アセットを別のホストに置く場合は、`connect-src` に
  そのホストを加えてください。
- ファイルから読み込む Web Worker には、ページのポリシーではなく、**そのファイル**と一緒に送られた
  ポリシーが適用されます。
