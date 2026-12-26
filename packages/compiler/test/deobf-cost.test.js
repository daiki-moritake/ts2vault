// M53: the gate on how much arithmetic obfuscation a build really contains.
//
// The first version measured one operation outside any program and presented the result
// as what a default build ships. It was several times too high: flattening puts nearly
// all code into the dispatcher's loop, where the FUSE and weaving rates are divided by 8.
// So the headline here comes from whole programs built by compile() with its default
// options, and the documents that quote it are checked against the committed baseline.
//
// What the numbers are, and what they are not: see bench/deobf-cost/ and
// docs/design/deobf-cost-metric.md. After an intentional change run
// `npm run deobf-cost -- --update` and review the diff. A drop means that the modules
// people ship contain less obfuscation than before.

import { readdirSync, readFileSync } from "node:fs";
import test, { before, describe } from "node:test";
import assert from "node:assert/strict";
import { createZ3 } from "../test-support/z3.js";
import { measureKernels, KERNEL_OPS } from "../bench/deobf-cost/kernels.mjs";
import { mean, measurePrograms, measureProgram, PROGRAMS } from "../bench/deobf-cost/programs.mjs";

const REPO = new URL("../../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, REPO), "utf8");
const BASELINE = JSON.parse(read("packages/compiler/bench/deobf-cost/baseline.json"));
const UPDATE = "if intentional, run `npm run deobf-cost -- --update` and review the diff";

const growthOf = (programs) => mean(Object.values(programs).map((p) => p.growth));

describe("default builds of whole programs", () => {
  const { meanGrowth, programs: committed } = BASELINE.defaultBuilds;
  let shipped;
  before(() => {
    shipped = measurePrograms();
  });

  // A tolerance, not equality: the programs are the repository's demos and recipes,
  // and an edit to one of them is no regression. Half the FUSE rate or half the
  // weaving rate moves the mean by at least 0.04.
  test("FUSE and weaving add what the baseline says", () => {
    assert.deepEqual(Object.keys(shipped), Object.keys(committed));
    for (const [name, { growth }] of Object.entries(shipped)) {
      const was = committed[name].growth;
      assert.ok(Math.abs(growth - was) <= 0.05, `${name}: ${was} -> ${growth}; ${UPDATE}`);
    }
    const now = growthOf(shipped);
    assert.ok(Math.abs(now - meanGrowth) <= 0.02, `mean: ${meanGrowth} -> ${now}; ${UPDATE}`);
  });

  // These hold whatever the baseline says, so that --update cannot wave a loss through.
  test("neither layer has all but disappeared", () => {
    assert.ok(growthOf(shipped) >= 1.15, `FUSE and weaving add only ${growthOf(shipped)}x`);
    for (const [layer, options] of [
      ["weaving", { fuse: false }],
      ["FUSE", { weave: false }],
    ]) {
      const alone = growthOf(measurePrograms({ builds: 30, options }));
      assert.ok(alone >= 1.05, `${layer} alone adds only ${alone}x`);
    }
  });

  test("the headline is not the figure of an unflattened build", () => {
    const { growth } = measureProgram(PROGRAMS["license-check"], {
      builds: 30,
      options: { flatten: false },
    });
    assert.ok(growth > 1.5 * shipped["license-check"].growth, `unflattened: ${growth}x`);
  });

  test("the documents quote the committed headline, and not the old one", () => {
    const figure = meanGrowth.toFixed(1);
    for (const doc of ["README", "docs/security", "docs/design/deobf-cost-metric"]) {
      assert.ok(read(`${doc}.md`).includes(`平均 ${figure} 倍`), `${doc}.md: 平均 ${figure} 倍`);
      assert.ok(read(`${doc}.en.md`).includes(`${figure}× on average`), `${doc}.en.md: ${figure}×`);
    }
    // The security document also quotes ranges. Compare numbers, not spelling: each is
    // rounded there the way it reads best.
    const { baseline, default: atDefault, unflattened } = BASELINE.isolatedOperation;
    const ratios = (config) => KERNEL_OPS.map((op) => config[op].mean / baseline[op].mean);
    const growths = Object.values(committed).map((p) => p.growth);
    for (const doc of ["docs/security.md", "docs/security.en.md"]) {
      const quoted = [...read(doc).matchAll(/([\d.]+)(?:× to |〜)([\d.]+)(?:×| 倍)/g)];
      for (const measured of [growths, ratios(atDefault), ratios(unflattened)]) {
        const [low, high] = [Math.min(...measured), Math.max(...measured)];
        assert.ok(
          quoted.some(([, a, b]) => Math.abs(a - low) < 0.05 && Math.abs(b - high) < 0.05),
          `${doc} does not quote ${low.toFixed(2)} to ${high.toFixed(2)}`,
        );
      }
    }
    const docs = readdirSync(new URL("docs/", REPO), { recursive: true })
      .filter((f) => f.endsWith(".md"))
      .map((f) => `docs/${f}`);
    for (const doc of ["README.md", "README.en.md", ...docs]) {
      assert.doesNotMatch(read(doc), /4\.3\s*[x×〜–-]/, `${doc} quotes the unflattened kernel`);
    }
  });
});

describe("one operation on its own", () => {
  let measured;
  before(async () => {
    measured = await measureKernels(await createZ3("ts2vault-deobf-cost-test"));
  });

  // Exact: the kernels are fixed and the seeds pinned, so any difference is a change of
  // the obfuscation itself.
  test("the counts match the committed baseline", () => {
    for (const config of Object.keys(measured)) {
      for (const op of KERNEL_OPS) {
        const now = measured[config][op];
        const rounded = { ...now, mean: Math.round(now.mean * 100) / 100 };
        const was = BASELINE.isolatedOperation[config][op];
        assert.deepEqual(rounded, was, `${config} ${op}: ${UPDATE}`);
      }
    }
  });

  // The floor used to be 3x, on the unflattened kernel only. That one still holds, but
  // default builds do not reach it, so they get a floor of their own.
  test("the layers inflate it, at the rates of a default build as well", () => {
    for (const op of KERNEL_OPS) {
      const ratio = (config) => measured[config][op].mean / measured.baseline[op].mean;
      assert.ok(ratio("default") >= 1.3, `${op}: ${ratio("default")}x at default-build rates`);
      assert.ok(ratio("unflattened") >= 3, `${op}: ${ratio("unflattened")}x unflattened`);
    }
  });
});
