# CLI — `ts2vault compile`

> English version: [cli.en.md](cli.en.md)

Vite プラグインが最も手軽ですが、それは Vite 上でしか動きません。`ts2vault
compile` CLI はその制約を外します。`.ts2` モジュールを**ポータブルな成果物**
（JSON ファイル）にコンパイルし、Next.js / webpack・esbuild・素の `<script>`・
サーバなど、どんなツールチェーンでも読み込めるようにします。プラグインが生成する
のとまったく同じ暗号化モジュールを出力し、バイトは一切変えず、強度も下げません。

CLI は `@ts2vault/compiler` に同梱（その `bin`）されているので、そのパッケージを
入れれば `npx ts2vault`、monorepo のチェックアウトでは
`node packages/compiler/bin/ts2vault.js` で使えます。

## 使い方

```bash
# logic.ts2 -> logic.vault.json にコンパイルし、VM wasm を隣にコピー
ts2vault compile src/logic.ts2 -o public/logic.vault.json --copy-wasm

# テスト用の再現可能（バイト一致）ビルド：--seed が全難読化シードを固定します
# 公開するビルドには使わないでください（成果物から全シードを計算できます。後述）
ts2vault compile src/logic.ts2 -o logic.vault.json --seed 0x2024

# 独自の分割鍵で本番ビルド（VM wasm の keyB と一致している必要あり）
TS2VAULT_KEY_B=0x... ts2vault compile src/logic.ts2 -o logic.vault.json --require-key-b
```

全オプションは `ts2vault compile --help` を参照。主なもの:

| オプション | 意味 |
| --- | --- |
| `-o, --out <file>` | 成果物の出力先（既定: `<input>.vault.json`）。 |
| `--copy-wasm` | VM wasm を成果物の隣にコピーし、2 ファイルで自己完結に。 |
| `--wasm <file>` | 特定の VM wasm を指定（なければ `@ts2vault/vite` 同梱版、なければ monorepo の crate ビルド）。 |
| `--seed <n>` | ビルドを固定しバイト再現可能に（静止時/レイアウト/平坦化/ハッシュの各シードを導出）。テスト専用です。この数は成果物に載るため、誰でも同じシードを導出でき、難読化の多くを元に戻せます。使うと CLI が警告を出します。 |
| `--key-b <n>` | 分割鍵の秘密。VM wasm に焼き込んだ値と一致している必要があります。 |
| `--require-key-b` | `keyB` が公開既定値のままなら fail-closed（プラグインが本番ビルドに課すのと同じ M39 ハードニング）。 |
| `--no-flatten` | 制御フロー平坦化を無効化（小さく、難読化は弱く）。 |
| `--weave-rate <r>`・`--fuse-rate <r>` | ダミー命令と演算の融合の割合（0 と 1 の間の数。既定は 0.0625 と 0.5）。下げるとモジュールは小さく速く、難読化は薄くなります（[実測](design/deobf-cost-metric.md#2-量は何で決まり何を代償にするか)）。 |
| `--src-map` | 実行時トラップを `.ts2` の行に対応づける表を含めます。本物のコードとデコイの区別もつくため、公開するビルドでは付けないでください（[理由](security.md#7-限界正直に)）。 |
| `--diagnostics` | レイアウト・平坦化・ハッシュの各シードと保護レポートを含めます。シードがあると難読化の多くを元に戻せるので、この成果物は公開しないでください。 |

## 成果物

```jsonc
{
  "format": 1,
  "module": "<暗号化バイトコードの base64>",
  "seed": 8228,
  "nonce": 0,
  "globals": ["a", "b", "sum"],
  "globalIndex": [["a", 0], ["b", 1], ["sum", 2]],
  "srcMap": [], // --src-map を付けると、トラップ報告用の pc -> {line,col}
  "wasm": "ts2vault_vm.wasm",
  // 参考情報（実行には不要）:
  "bytecodeVersion": 9, "plaintextSize": 123
  // --diagnostics を付けると、さらに "build": { ... }, "report": { ... }
}
```

分割鍵の秘密半分（`keyB`）は成果物に**決して書き込まれません** — それは配布バンドル
ではなく VM wasm 側に存在します。

## 公開した成果物を再現する

この目的に `--seed` は使わないでください。成果物には、ロードに使う `seed` を必ず載せます。
`--seed` は、レイアウト・平坦化・ハッシュの各シードをその同じ数から導出します。代わりに、互いに
無関係な 32 ビットの乱数を 4 つ選び、公開せずに保管して、短いスクリプトでビルドします。

```js
import { readFileSync, writeFileSync } from "node:fs";
import { compile, serializeArtifact } from "@ts2vault/compiler";

// 非公開の記録: { seed, layoutSeed, flattenSeed, hashSeed, keyB }
const secrets = JSON.parse(readFileSync("build-seeds.json", "utf8"));
const result = compile(readFileSync("src/logic.ts2", "utf8"), secrets);
writeFileSync("public/logic.vault.json", JSON.stringify(serializeArtifact(result)));
```

記録・ソース・ts2vault のバージョンが同じなら、同じバイト列になります。4 つのシードのうち、成果物に
載るのは `seed` だけです。Vite プラグインでは、`rotateSeed: true` を指定すると、この記録を（鍵を
除いて）自動で残せます（[security.md](security.md#5-鍵ローテーション)）。

## 任意のバンドラで読み込む

```js
// /artifact から import すると、コンパイラ（と TypeScript）がバンドルに入りません。
import { deserializeArtifact } from "@ts2vault/compiler/artifact";
import { loadVm, VaultController } from "@ts2vault/runtime";

// 1. バンドラがアセットを公開する方法で JSON を読む（import / fetch / fs など）
const logic = deserializeArtifact(await (await fetch("/logic.vault.json")).json());

// 2. 成果物が指す VM wasm を読み込む
const vm = await loadVm(fetch(new URL(logic.wasm, location.href)));

// 3. 駆動する。VaultController はフレームワーク非依存
const ctrl = new VaultController(vm, logic, {
  onTrap: (info) => console.warn("trap", info),
});
ctrl.set("a", 6).set("b", 7);
ctrl.tick();
console.log(ctrl.get("sum")); // 13
```

`deserializeArtifact` は base64 の `module` を `Uint8Array` に、`globalIndex` の
エントリ配列を `Map` に戻すので、返り値は低レベルの
`VaultModule.create(vm, logic.module, logic.seed, logic.globalIndex, logic.nonce,
logic.srcMap)` にもそのまま渡せます。

## 正直な限界

成果物はプラグインが出荷するのと同じ難読化・暗号化済みモジュールで、CLI は配送
経路が違うだけです。[security.md](security.md) の記載はそのまま当てはまります —
難読化は静的解析のコストを上げますが、動的トレースを不可能にはしません。CLI も
それ以上を主張しません。本当の信頼境界（正となるチェック）はサーバに置いてください。
