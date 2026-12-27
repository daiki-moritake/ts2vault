// Playground i18n — English and Japanese UI strings, with browser-language
// auto-detection and a persisted manual override.
//
// Scope (by design): UI chrome — buttons, tabs, hints, status lines, the
// Bytecode/Protection/State panes — plus each example's name and blurb. The
// `.ts2` source of the examples (identifiers, keywords, in-code comments) stays
// English: it is the language's own syntax, not UI copy.
//
// A string entry is either a plain string or a function of interpolation args
// (the dynamic lines — "compiled ✓ N slots", a VM trap with a line number, …).
// `t(key, args)` resolves either shape against the active language.

const DICT = {
  en: {
    // document
    htmlLang: "en",
    docTitle: "ts2vault playground",
    docDescription:
      "Write a strict-TypeScript-subset .ts2 program and compile it to encrypted custom bytecode that runs on the ts2vault Wasm VM — entirely in your browser.",

    // header
    brandSuffix: "playground",
    tagline:
      "A strict-TypeScript-subset <code>.ts2</code> program compiled to encrypted custom bytecode and run on the Wasm VM — in your browser.",
    langToggleTitle: "日本語に切り替え",
    langToggleLabel: "日本語",
    docsLink: "Docs ↗",
    docsLinkTitle: "Read the ts2vault README on GitHub",
    repoLink: "GitHub ↗",
    repoLinkTitle: "Open the ts2vault repository on GitHub",

    // editor pane
    sourceLabel: "source",
    sourceSuffix: " · .ts2",
    shareBtn: "Share link 🔗",
    shareBtnTitle: "Copy a link that reopens this exact program",
    runBtn: "Compile & Run ▶",

    // output tabs
    tabRun: "Run",
    tabBytecode: "Bytecode",
    tabProtection: "Protection",
    tabState: "State",

    // run controls
    tickBtn: "Tick ×1",
    loopBtn: "Loop ▶",
    pauseBtn: "Pause ⏸",
    resetBtn: "Reset",
    screenLabel: "What the program draws",
    runStats: (ticks, steps) => `ticks ${ticks} · ${steps} VM steps/tick`,

    // run hints
    hintCompileToRun: "Compile a program to run it.",
    hintRunning: "Running. Use Tick / Loop to advance frames.",
    hintNoDraw: "This program has no draw() output — watch the State tab.",

    // status line
    statusReady: "Ready. Press Compile & Run.",
    statusSharedLoaded: "Loaded a shared program from the link. Press Compile & Run.",
    statusCompiled: (slots, bytes, version) =>
      `compiled ✓  ${slots} state slot(s), ${bytes} bytecode bytes (VERSION ${version})`,
    statusTrap: (trap, line) =>
      `VM trap: ${trap}${line > 0 ? ` at .ts2:${line}` : ""} — loop stopped. Reset to recover.`,
    statusLoadFailed: (msg) => `load failed: ${msg}`,
    statusVmError: (msg) => `${msg}`,
    // Takes raw line/column (not a pre-resolved loc string) so the location
    // label re-localizes if the language toggles while an error is shown.
    statusCompileError: (line, column, reason) =>
      `compile error${line > 0 ? ` (line ${line}:${column})` : ""}: ${reason}`,
    statusCompileErrorGeneric: (msg) => `compile error: ${msg}`,
    statusShareFailed: (msg) => `could not build a share link: ${msg}`,
    statusShareCopied: "Share link copied to the clipboard — it reopens this exact program.",
    statusShareInBar:
      "Share link is in the address bar (clipboard was blocked) — copy it from there.",
    loc: (line, column) => `line ${line}:${column}`,

    // share button transient states
    shareCopied: "Copied ✓",
    shareInBar: "Link in address bar",

    // State pane
    stateHint: "Every state slot (declared <code>let x: i32;</code>), read back live from the VM.",
    stateColSlot: "slot",
    stateColValue: "i32 value",

    // Bytecode pane
    bytecodeIntro:
      "The module is <strong>encrypted at rest</strong> (XOR keystream from a split key) and uses a <strong>per-build opcode permutation</strong>, so the bytes below differ every compile and cannot be read as instructions without decrypting them. This is what ships to the client. The playground uses the public default key; set your own for a release.",
    bcVersion: "bytecode VERSION",
    bcModuleSize: "module size",
    bcPlaintextSize: "plaintext size",
    bcStateSlots: "state slots",
    bcAtRestSeed: "at-rest seed",
    bcLayoutSeed: "layout seed",
    bcFlattenSeed: "flatten seed",
    bcBytes: (n) => `${n} bytes`,
    bytecodeHexHint: "first 64 bytes of the encrypted module:",

    // Protection pane
    protIntro:
      "This is the <strong>measurement trilogy</strong>'s protection report: a tally of the obfuscation this exact compile applied. It is a build-side channel — reading it does <strong>not</strong> change the shipped bytes — and it reports WHAT was applied, never a de-obfuscation cost in time or money.",
    protRealOps: "VM ops (dispatcher and decoys included)",
    protFlatten: "control-flow flattening",
    protMba: "MBA substitutions",
    protFuse: "handler fusion (FUSE)",
    protConstsSplit: "constants split",
    protWeave: "dummy-op weave",
    protInterned: "constants interned",
    protPlaintextImm: "plaintext immediates surviving",
    protBytecodeVersion: "bytecode version",
    protOn: "on",
    protOff: "off",
    protDisabledSuffix: " (disabled)",
    protSplitValue: (leaves, depth) => `→ ${leaves} leaf addends (depth ≤ ${depth})`,
    protInternedValue: (pool) => `${pool} (masked pool)`,
    protVersionValue: (version, codeBytes) => `v${version} (code region ${codeBytes} bytes)`,
    protHonestLimit:
      "<strong>Honest limit:</strong> dynamic per-instruction tracing is NOT prevented",
    protSecurityLink: "security.md §7",

    // example chips (name) + tooltips (blurb). The .ts2 source stays English.
    exCalculatorName: "Calculator",
    exCalculatorBlurb: "Pure function of its inputs — no draw, watch the State tab.",
    exPriceName: "Price",
    exPriceBlurb: "Math.round, Math.max and .length, written as in TypeScript.",
    exCounterName: "Counter",
    exCounterBlurb: "State persists across ticks — press Loop and watch it climb.",
    exBouncingName: "Bouncing box",
    exBouncingBlurb: "A draw() program: logic + rendering inside the VM, one canvas out.",
    exClampName: "Clamp & bits",
    exClampBlurb: "Built-ins (clamp, min/max, abs) and bitwise ops in one tick.",
    exFixedName: "Fixed-point helpers",
    exFixedBlurb:
      "Q-format helpers: tofp/fromfp (convert), lerp (interpolate), avg (overflow-safe).",
    exIsqrtName: "Integer sqrt",
    exIsqrtBlurb: "isqrt(x): a dedicated VM opcode (floor(sqrt(x)), negatives clamp to 0).",
  },

  ja: {
    // document
    htmlLang: "ja",
    docTitle: "ts2vault プレイグラウンド",
    docDescription:
      "厳格な TypeScript サブセットの .ts2 プログラムを記述し、暗号化されたカスタムバイトコードにコンパイルして、ts2vault の Wasm VM 上で実行します — すべてブラウザ内で完結します。",

    // header
    brandSuffix: "プレイグラウンド",
    tagline:
      "厳格な TypeScript サブセットの <code>.ts2</code> プログラムを、暗号化されたカスタムバイトコードにコンパイルし、Wasm VM 上で実行します — ブラウザ内で。",
    langToggleTitle: "Switch to English",
    langToggleLabel: "English",
    docsLink: "ドキュメント ↗",
    docsLinkTitle: "GitHub で ts2vault の README を読む",
    repoLink: "GitHub ↗",
    repoLinkTitle: "GitHub で ts2vault のリポジトリを開く",

    // editor pane
    sourceLabel: "ソース",
    sourceSuffix: " · .ts2",
    shareBtn: "共有リンク 🔗",
    shareBtnTitle: "このプログラムをそのまま再現するリンクをコピー",
    runBtn: "コンパイル＆実行 ▶",

    // output tabs
    tabRun: "実行",
    tabBytecode: "バイトコード",
    tabProtection: "保護",
    tabState: "状態",

    // run controls
    tickBtn: "ティック ×1",
    loopBtn: "ループ ▶",
    pauseBtn: "一時停止 ⏸",
    resetBtn: "リセット",
    screenLabel: "プログラムが描いた画面",
    runStats: (ticks, steps) => `${ticks} ティック · ${steps} VMステップ/ティック`,

    // run hints
    hintCompileToRun: "プログラムをコンパイルすると実行できます。",
    hintRunning: "実行中。「ティック」/「ループ」でフレームを進めます。",
    hintNoDraw: "このプログラムに draw() 出力はありません — 「状態」タブを見てください。",

    // status line
    statusReady: "準備完了。「コンパイル＆実行」を押してください。",
    statusSharedLoaded:
      "リンクから共有プログラムを読み込みました。「コンパイル＆実行」を押してください。",
    statusCompiled: (slots, bytes, version) =>
      `コンパイル完了 ✓  状態スロット ${slots} 個、バイトコード ${bytes} バイト（VERSION ${version}）`,
    statusTrap: (trap, line) =>
      `VM トラップ: ${trap}${line > 0 ? `（.ts2:${line}）` : ""} — ループを停止しました。リセットで復帰できます。`,
    statusLoadFailed: (msg) => `読み込み失敗: ${msg}`,
    statusVmError: (msg) => `${msg}`,
    statusCompileError: (line, column, reason) =>
      `コンパイルエラー${line > 0 ? `（${line} 行 ${column} 列）` : ""}: ${reason}`,
    statusCompileErrorGeneric: (msg) => `コンパイルエラー: ${msg}`,
    statusShareFailed: (msg) => `共有リンクを作成できませんでした: ${msg}`,
    statusShareCopied:
      "共有リンクをクリップボードにコピーしました — このプログラムをそのまま再現します。",
    statusShareInBar:
      "共有リンクはアドレスバーにあります（クリップボードがブロックされました） — そこからコピーしてください。",
    loc: (line, column) => `${line} 行 ${column} 列`,

    // share button transient states
    shareCopied: "コピー完了 ✓",
    shareInBar: "アドレスバーにリンク",

    // State pane
    stateHint:
      "すべての状態スロット（<code>let x: i32;</code> で宣言）を、VM からライブで読み戻しています。",
    stateColSlot: "スロット",
    stateColValue: "i32 値",

    // Bytecode pane
    bytecodeIntro:
      "モジュールは<strong>静止時に暗号化</strong>されており（分割鍵による XOR キーストリーム）、<strong>ビルドごとのオペコード置換</strong>を使うため、下のバイト列はコンパイルのたびに変わり、復号しなければ命令として読めません。これがクライアントへ配布されるものです。プレイグラウンドは公開の既定の鍵を使います。リリースでは自分の鍵を設定してください。",
    bcVersion: "バイトコード VERSION",
    bcModuleSize: "モジュールサイズ",
    bcPlaintextSize: "平文サイズ",
    bcStateSlots: "状態スロット",
    bcAtRestSeed: "静止時シード",
    bcLayoutSeed: "レイアウトシード",
    bcFlattenSeed: "平坦化シード",
    bcBytes: (n) => `${n} バイト`,
    bytecodeHexHint: "暗号化モジュールの先頭 64 バイト:",

    // Protection pane
    protIntro:
      "これは<strong>計測三部作</strong>の保護レポートです。このコンパイルが適用した難読化の集計で、ビルド側のチャネルです — これを読んでも<strong>配布バイトは変わりません</strong> — そして「何を」適用したかを報告し、金額・時間での「解析コスト」は決して主張しません。",
    protRealOps: "VM 命令数（ディスパッチャとデコイを含む）",
    protFlatten: "制御フロー平坦化",
    protMba: "MBA 置換",
    protFuse: "ハンドラ融合（FUSE）",
    protConstsSplit: "定数分割",
    protWeave: "ダミーオペ織り込み",
    protInterned: "インターン化定数",
    protPlaintextImm: "残存する平文即値",
    protBytecodeVersion: "バイトコードバージョン",
    protOn: "有効",
    protOff: "無効",
    protDisabledSuffix: "（無効）",
    protSplitValue: (leaves, depth) => `→ ${leaves} 個の葉加算項（深さ ≤ ${depth}）`,
    protInternedValue: (pool) => `${pool}（マスク済みプール）`,
    protVersionValue: (version, codeBytes) => `v${version}（コード領域 ${codeBytes} バイト）`,
    protHonestLimit: "<strong>正直な限界:</strong> 命令単位の動的トレースは防げません",
    protSecurityLink: "security.md §7",

    // example chips (name) + tooltips (blurb). The .ts2 source stays English.
    exCalculatorName: "計算機",
    exCalculatorBlurb: "入力に対する純粋関数 — draw なし、「状態」タブを見てください。",
    exPriceName: "料金計算",
    exPriceBlurb: "Math.round・Math.max・.length を、TypeScript と同じ書き方で。",
    exCounterName: "カウンター",
    exCounterBlurb:
      "状態はティックをまたいで保持されます — 「ループ」を押して増えていく様子を見てください。",
    exBouncingName: "跳ねる箱",
    exBouncingBlurb: "draw() プログラム: ロジックと描画を VM 内で行い、canvas を1つ出力します。",
    exClampName: "クランプとビット演算",
    exClampBlurb: "組み込み関数（clamp, min/max, abs）とビット演算を1ティックで。",
    exFixedName: "固定小数点ヘルパー",
    exFixedBlurb: "Q 形式ヘルパー: tofp/fromfp（変換）、lerp（補間）、avg（オーバーフロー安全）。",
    exIsqrtName: "整数平方根",
    exIsqrtBlurb: "isqrt(x): 専用の VM オペコード（floor(sqrt(x))、負数は 0 にクランプ）。",
  },
};

export const LANGS = Object.keys(DICT);
const STORAGE_KEY = "ts2vault.lang";

let current = "en";

// Resolve the initial language: an explicit ?lang= wins (lets e2e pin a known
// language), then a persisted choice, then the browser's preference, then en.
// A ?lang= override is also persisted so a shared "?lang=ja" link sticks.
export function detectLang() {
  try {
    const q = new URLSearchParams(location.search).get("lang");
    if (q && LANGS.includes(q)) {
      try {
        localStorage.setItem(STORAGE_KEY, q);
      } catch {
        // storage blocked — the query param still applies for this load
      }
      return q;
    }
  } catch {
    // no location/URLSearchParams (non-browser) — fall through
  }
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && LANGS.includes(saved)) return saved;
  } catch {
    // storage blocked — fall through to browser preference
  }
  try {
    const navLangs =
      navigator.languages && navigator.languages.length
        ? navigator.languages
        : [navigator.language];
    for (const l of navLangs) {
      if (l && l.toLowerCase().startsWith("ja")) return "ja";
    }
  } catch {
    // no navigator — fall through
  }
  return "en";
}

export function getLang() {
  return current;
}

export function setLang(lang) {
  if (!LANGS.includes(lang)) return;
  current = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // storage blocked — the choice still applies for this session
  }
}

export function initLang() {
  current = detectLang();
  return current;
}

// Resolve a key against the active language. Dynamic entries are functions;
// call them with the given args. Falls back to English, then the raw key.
export function t(key, ...args) {
  const entry = DICT[current][key] ?? DICT.en[key];
  if (entry === undefined) return key;
  return typeof entry === "function" ? entry(...args) : entry;
}
