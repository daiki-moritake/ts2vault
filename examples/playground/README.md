# ts2vault プレイグラウンド

ブラウザ上で `.ts2`（厳格な TypeScript サブセット）を書き、**その場でコンパイル**して
暗号化カスタムバイトコードにし、Wasm VM で実行します。ビルド時ではなく**実行時に
ブラウザ内でコンパイル**する唯一の例です（デモは Vite プラグインがビルド時にコンパイル）。
バニラ JS 実装なので、フレームワーク非依存 API（`loadVm` + `VaultModule`）の参照にもなります。

English: **[README.en.md](README.en.md)**

## 動かす

VM wasm を先にビルドしてから起動します（一度だけ）。

```bash
npm install          # リポジトリのルートで
npm run build:vm     # VM を wasm32 にビルド
npm run playground   # http://localhost:5180
```

本番ビルドと確認:

```bash
npm -w ts2vault-playground run build
npm -w ts2vault-playground run preview
```

## 公開（GitHub Pages）

`main` への push ごとに `.github/workflows/pages.yml` がプレイグラウンドをビルドして
GitHub Pages に自動デプロイします（完全静的・バックエンド不要）。プロジェクトサイトは
`https://<owner>.github.io/<repo>/` のサブパスで配信されるため、Pages 用ビルドは
そのサブパスを base に設定します（wasm の fetch は `import.meta.env.BASE_URL` 経由で追従）。

ローカルで同じビルドを再現:

```bash
PLAYGROUND_BASE=/ts2vault/ npm -w ts2vault-playground run build:pages
```

> **前提**: リポジトリ設定の Settings → Pages で **Source: GitHub Actions** を有効化して
> ください。private リポジトリの Pages は有料プランが必要で、public 化後は無料枠で使えます。
> 有効化前はデプロイ step が「Pages not enabled」で失敗するだけで、他には影響しません。

## できること

- 左エディタに `.ts2` を書く（サンプルをワンクリックで切替。計算・状態・描画・組み込み・
  固定小数点ヘルパ・整数平方根 `isqrt` を一通り用意）
- **Compile & Run** で実コンパイラがブラウザ内でコンパイル → VM にロード → tick 実行
- **Run** タブ: `draw()` 出力を `<canvas>` に描画、Tick / Loop でフレーム送り
- **Bytecode** タブ: 出荷されるモジュールの姿（**暗号化済み**・毎ビルドで変わるバイト列・
  オペコード置換）とサイズ・各種シード
- **Protection** タブ: この 1 回のコンパイルが**実際に適用した難読化**のレポート（MBA 置換数・
  FUSE 融合数・定数分割・平文 immediate=0 など＝測定三部作の②）。コンパイラが返す
  `result.report` をそのまま表示するビルド側サイドチャネルで、出荷バイトは不変。
  「動的トレースは防げない」という正直な限界も明記（解析コストの金額/時間は出さない）
- **State** タブ: 全状態スロット（`let x: i32;`）の値を VM から毎フレーム読み出し
- コンパイルエラーは行・桁・コードフレーム付きで表示
- **Share link 🔗**: 現在のソースを URL のフラグメント（`#` 以降＝サーバーに送られない）に
  gzip 圧縮して埋め込んだリンクをクリップボードへコピー。リンクを開くとそのソースが復元される
  （バックエンド不要・プライバシー保持）

## 仕組み・注意

- `@ts2vault/compiler` の唯一の外部依存は `typescript` で、Node API を使っていないため
  **ブラウザでそのまま動きます**。その代わり `typescript` をバンドルするので JS が大きめ
  （gzip 約 1MB）です。開発ツールとしては許容範囲で、公開ライブラリ本体のサイズとは無関係です。
- VM wasm はビルド時に静的アセットとして同梱し、実行時に `fetch` します。
- 言語仕様は [../../docs/language.md](../../docs/language.md)、バイトコード／VM は
  [../../docs/bytecode.md](../../docs/bytecode.md) を参照。
