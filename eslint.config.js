// Flat ESLint config (ESLint 9) for the ts2vault monorepo.
//
// Scope: correctness/bug lints only. Formatting is intentionally NOT handled
// here — a separate Prettier pass owns whitespace/quotes/semicolons — so this
// config sticks to rules that catch real defects (undeclared vars, unused
// bindings, bad React hook deps) and leaves style alone. That keeps the lint
// gate signal, not noise, and avoids fighting Prettier.
//
// The React runtime (packages/runtime/src/react.js) uses hooks, so the
// react-hooks plugin enforces rules-of-hooks + exhaustive-deps there. Several
// deliberate `exhaustive-deps` omissions are documented inline at their call
// sites; those stay as explicit `// eslint-disable-next-line` with a reason.

import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";

export default [
  // Never lint build output, deps, or the Rust target dir.
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/target/**",
      ".claude/**",
      "crates/**",
    ],
  },

  js.configs.recommended,

  // Library + plugin source and tests: Node + browser globals (the runtime
  // touches both: wasm/Node in tests, DOM/canvas in the browser backends).
  {
    files: ["packages/**/*.{js,mjs}", "examples/**/*.{js,mjs}"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
    rules: {
      // Catch real mistakes without being pedantic about style.
      "no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "no-undef": "error",
      "no-constant-condition": ["error", { checkLoops: false }],
      "no-empty": ["warn", { allowEmptyCatch: true }],
    },
  },

  // React hooks rules apply only to the React entry point.
  {
    files: ["packages/runtime/src/react.js"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
    },
  },
];
