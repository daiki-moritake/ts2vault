// Runnable proof that the quiz-grading recipe behaves as documented.
//
//   node examples/recipes/quiz-grading/verify.mjs
//
// Build the VM wasm first: `npm run build:vm`.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { compile } from "../../../packages/compiler/src/index.js";
import { loadVm, VaultModule } from "../../../packages/runtime/src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const WASM = resolve(
  here,
  "../../../crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm",
);

const prog = compile(readFileSync(resolve(here, "quiz.ts2"), "utf8"), {
  seed: 3,
  srcMap: false,
});
const vm = await loadVm(readFileSync(WASM));

// The key is hidden inside the VM; the test knows it only to construct inputs.
const KEY = [2, 0, 3, 1, 1, 2, 0, 3];

function grade(answers, elapsed) {
  const m = VaultModule.create(vm, prog.module, prog.seed, prog.globalIndex, prog.nonce, null);
  for (let i = 0; i < 8; i++) m.set(`answers[${i}]`, answers[i]);
  m.set("elapsed", elapsed);
  m.tick();
  return { correct: m.get("correct"), score: m.get("score"), perfect: m.get("perfect") };
}

// A perfect, fast run: 8*100 + streak bonus (1+2+…+8)*10 = 360 + fast bonus 250.
assert.deepEqual(grade(KEY, 20), { correct: 8, score: 800 + 360 + 250, perfect: 1 });

// Perfect but slow: still perfect, but no speed bonus.
assert.deepEqual(grade(KEY, 60), { correct: 8, score: 800 + 360, perfect: 1 });

// One wrong answer in the middle breaks the streak and the perfect flag. With
// a miss at index 4 the streak runs 1..4 (bonus 100), resets, then rebuilds
// 1..3 (bonus 60): 7*100 + 160 = 860, and no speed bonus (not perfect).
const miss = KEY.slice();
miss[4] = (miss[4] + 1) % 4;
assert.deepEqual(grade(miss, 20), { correct: 7, score: 700 + 160, perfect: 0 });

// All wrong → zero.
assert.deepEqual(
  grade(
    KEY.map((k) => (k + 1) % 4),
    20,
  ),
  { correct: 0, score: 0, perfect: 0 },
);

console.log("quiz-grading: OK (streak bonus, speed bonus, and misses all score as documented)");
