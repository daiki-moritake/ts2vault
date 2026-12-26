# Design note: measuring the obfuscation instead of asserting it (De-obfuscation Cost)

> 日本語: [deobf-cost-metric.md](deobf-cost-metric.md)
>
> Obfuscation is usually argued "strong" in prose. This note describes what
> `npm run deobf-cost` measures (M53), what the number means, and what it does not mean.
> Verdict: **GO**. It touches no VM, wire format or VERSION; it only measures.

> **Correction.** The first version measured one arithmetic operation outside any program
> and reported its result, several times the figure below, as what a build contains by
> default. It does not: that operation got the rates of straight-line code, and a default
> build has almost none. The measurement now starts from whole programs built with the
> default options.

---

## 1. What is measured

**Main figure: how much longer a default build is because of FUSE and dummy ops.**

FUSE ([handler-semantic-merging.en.md](handler-semantic-merging.en.md)) and weaving (dummy
ops) are the two layers that add arithmetic. `bench/deobf-cost/programs.mjs` takes the nine
`.ts2` programs of the demos and recipes and builds each with `compile()` and no options, 100
times with pinned seeds. It builds the same program with the same seeds once more with only
those two layers off, and divides the numbers of VM instructions. Flattening, constant
splitting and MBA are in both builds.

| | Growth |
| --- | --- |
| All nine programs | **1.2× on average** (1.19) |
| Lowest and highest program | 1.15× (`game`) and 1.24× (`license-check`) |
| Single builds, 5th to 95th percentile | 1.02× to 1.41×, over all programs |

**Second figure: one operation on its own.** `bench/deobf-cost/kernels.mjs` assembles just
`g0 = g0 OP g1`, 400 times per operator, and counts the values that have to be computed to
get back to `a OP b`: loads, constants and operators, including the FUSE key and dead filler.
A bare operation has 3.

| | Layers off | At the rates of a default build | `flatten: false` (not the default) |
| --- | --- | --- | --- |
| ADD | 3.9 | 6.8 (1.75×) | 28.9 (7.5×) |
| SUB | 3.9 | 6.8 (1.75×) | 30.3 (7.8×) |
| MUL | 4.7 | 7.6 (1.6×) | 30.6 (6.5×) |
| BAND, BOR | 5.8 | 8.5 (1.5×) | 31.1 (5.4×) |
| BXOR | 6.6 | 9.3 (1.4×) | 31.5 (4.7×) |

These are means, and at the default rates the mean hides an uneven picture: the median is 4
to 7 values, because about 15 of 16 operations are not fused, while the largest seen is 71.
"Layers off" is above 3 because MBA rewrites about half of the operations and has no switch.

## 2. Why the default build is so far from the unflattened one

Weaving and fusion are applied at an eighth of their rate inside loops
(`LOOP_WEAVE_DIVISOR`, `FUSE_LOOP_DIVISOR`), because there every added instruction costs time
on every pass. Flattening is on by default and turns the program into a dispatcher loop, so
nearly all of its code is inside one: 1 operation in 16 is fused instead of 1 in 2.

Turning flattening off raises these two figures and is still the wrong trade. Flattening is
what hides the order of the program, and neither figure counts it. Raising `fuseRate` and
`weaveRate` adds more of both, for more code and more steps per tick.

## 3. What the number is not

- **Not a difficulty.** It is an amount of code. Twice as many instructions are not twice as
  hard to analyze. Whoever has rebuilt the VM's semantics folds the FUSE keys (they consist of
  constants) and drops the dead filler automatically. `npm run certify` shows the same thing
  from the other side: Z3 proves the obfuscated operations equal to the plain ones.
- **Not the whole protection.** Flattening, decoys, the shuffled opcodes, the masked constants
  and the encryption are not in it.
- **Not a statement about dynamic analysis.** Instruction-level tracing is not prevented
  ([../security.en.md](../security.en.md) §7).
- **Not a time or a price.** The tool never prints one, because we could not back it up.

Z3's solving time was considered as a metric and rejected: it hardly differs between
obfuscated and plain operations, so it would measure nothing.

## 4. The regression gate

`packages/compiler/test/deobf-cost.test.js` compares a fresh measurement with the committed
`bench/deobf-cost/baseline.json`:

- **Default builds**: each program within ±0.05 and the mean within ±0.02 of the baseline. A
  tolerance is needed because the programs are the repository's own demos and recipes, and
  editing one is no regression. Halving either rate moves the mean by 0.04 or more.
- **Floors that `--update` cannot lower**: 1.15× for both layers together, and 1.05× for each
  layer alone.
- **The single operation**: exact, since code and seeds are fixed. The former floor of 3× still
  holds for the unflattened case. **Default builds do not reach 3×**; they have a floor of
  their own, 1.3×.
- **The documents**: the README, the security document and this note must quote the mean of the
  baseline.

After an intentional change run `npm run deobf-cost -- --update`, review the diff and update the
tables above. A drop means that the modules people ship contain less obfuscation.

## 5. Next step — an external de-obfuscator

GAMBA/SiMBA (Denuvo, **GPL-3.0**) could be run in CI at a pinned commit as an outside check. GPL
code cannot be vendored into this MIT repository, so it would have to be cloned on the runner and
never distributed. MBA on its own is expected to be reducible by such a tool.

See also: [mba-hardening.en.md](mba-hardening.en.md),
[handler-semantic-merging.en.md](handler-semantic-merging.en.md),
[../security.en.md](../security.en.md) §7 and §8.
