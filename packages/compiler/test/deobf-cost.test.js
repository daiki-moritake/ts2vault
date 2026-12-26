// M53: the gate on how much arithmetic obfuscation a build really contains.
//
// The first version measured one operation outside any program and presented the result
// as what a default build ships. It was several times too high: the rates of FUSE and
// weaving depend on the program around the operation. So the headline here comes from
// whole programs built by compile() with its default options, and the documents that
// quote it are checked against the committed baseline.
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
  // weaving rate moves the mean by at least 0.3.
  test("FUSE and weaving add what the baseline says", () => {
    assert.deepEqual(Object.keys(shipped), Object.keys(committed));
    for (const [name, { growth }] of Object.entries(shipped)) {
      const was = committed[name].growth;
      assert.ok(Math.abs(growth - was) <= 0.1, `${name}: ${was} -> ${growth}; ${UPDATE}`);
    }
    const now = growthOf(shipped);
    assert.ok(Math.abs(now - meanGrowth) <= 0.04, `mean: ${meanGrowth} -> ${now}; ${UPDATE}`);
  });

  // These hold whatever the baseline says, so that --update cannot wave a loss through.
  test("neither layer has all but disappeared", () => {
    assert.ok(growthOf(shipped) >= 2, `FUSE and weaving add only ${growthOf(shipped)}x`);
    for (const [layer, options, least] of [
      ["weaving", { fuse: false }, 1.25],
      ["FUSE", { weave: false }, 1.5],
    ]) {
      const alone = growthOf(measurePrograms({ builds: 30, options }));
      assert.ok(alone >= least, `${layer} alone adds only ${alone}x`);
    }
  });

  // Flattening makes a loop of the whole program. While the two layers took that for a
  // loop of the program's own, a default build had about 1.2x and only `flatten: false`
  // had more. Some difference remains, because the dispatcher itself gets little of them.
  test("flattening does not cost a program most of the two layers", () => {
    const { growth } = measureProgram(PROGRAMS["license-check"], {
      builds: 30,
      options: { flatten: false },
    });
    const flattened = shipped["license-check"].growth;
    assert.ok(flattened > 0.7 * growth, `${flattened}x, but ${growth}x unflattened`);
  });

  test("the documents quote the committed headline, and not the old one", () => {
    const figure = meanGrowth.toFixed(1);
    for (const doc of ["README", "docs/security", "docs/design/deobf-cost-metric"]) {
      assert.ok(read(`${doc}.md`).includes(`平均 ${figure} 倍`), `${doc}.md: 平均 ${figure} 倍`);
      assert.ok(read(`${doc}.en.md`).includes(`${figure}× on average`), `${doc}.en.md: ${figure}×`);
    }
    // The security document also quotes ranges. Compare numbers, not spelling: each is
    // rounded there the way it reads best.
    const { baseline, inLoop, outsideLoops } = BASELINE.isolatedOperation;
    const ratios = (config) => KERNEL_OPS.map((op) => config[op].mean / baseline[op].mean);
    const growths = Object.values(committed).map((p) => p.growth);
    for (const doc of ["docs/security.md", "docs/security.en.md"]) {
      const quoted = [...read(doc).matchAll(/([\d.]+)(?:× to |〜)([\d.]+)(?:×| 倍)/g)];
      for (const measured of [growths, ratios(inLoop), ratios(outsideLoops)]) {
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
      assert.doesNotMatch(read(doc), /4\.3\s*[x×〜–-]/, `${doc} quotes a figure of one operation`);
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

  test("the layers inflate it, in a loop as well", () => {
    for (const op of KERNEL_OPS) {
      const ratio = (config) => measured[config][op].mean / measured.baseline[op].mean;
      assert.ok(ratio("inLoop") >= 1.3, `${op}: ${ratio("inLoop")}x in a loop`);
      assert.ok(ratio("outsideLoops") >= 3, `${op}: ${ratio("outsideLoops")}x outside loops`);
    }
  });
});
