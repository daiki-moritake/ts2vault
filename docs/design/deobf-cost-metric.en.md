# Design note: measuring the obfuscation instead of asserting it (De-obfuscation Cost)

> 日本語: [deobf-cost-metric.md](deobf-cost-metric.md)
>
> Obfuscation is usually argued "strong" in prose. This note describes what
> `npm run deobf-cost` measures (M53), what the number means, and what it does not mean.
> Verdict: **GO**. It touches no VM, wire format or VERSION; it only measures.

> **Correction.** The first version measured one arithmetic operation outside any program
> and reported its result as what a build contains by default. It was several times too high:
> the rates depend on the program around the operation. The measurement now starts from whole
> programs built with the default options.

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
| All nine programs | **2.3× on average** (2.26) |
| Lowest and highest program | 1.79× (`quiz-grading`) and 2.71× (`secret-code`) |
| Single builds, 5th to 95th percentile | 1.39× to 3.27×, over all programs |

The four lowest figures belong to the only four programs with a loop (§2): `quiz-grading`, which is
mostly one loop, then `breakout`, `game` and `fixed-point`.

**Second figure: one operation on its own.** `bench/deobf-cost/kernels.mjs` assembles just
`g0 = g0 OP g1`, 400 times per operator, and counts the values that have to be computed to
get back to `a OP b`: loads, constants and operators, including the FUSE key and dead filler.
A bare operation has 3.

| | Layers off | In a loop | Outside loops |
| --- | --- | --- | --- |
| ADD | 3.9 | 6.8 (1.75×) | 28.9 (7.5×) |
| SUB | 3.9 | 6.8 (1.75×) | 30.3 (7.8×) |
| MUL | 4.7 | 7.6 (1.6×) | 30.6 (6.5×) |
| BAND, BOR | 5.8 | 8.5 (1.5×) | 31.1 (5.4×) |
| BXOR | 6.6 | 9.3 (1.4×) | 31.5 (4.7×) |

These are means. In a loop the mean hides an uneven picture: the median is 4 to 7 values, because
about 15 of 16 operations are not fused, while the largest seen is 71. Outside loops the median is
27 to 30. "Layers off" is above 3 because MBA rewrites about half of the operations and has no
switch.

## 2. What decides the amount, and what it costs

An added instruction costs time every time it runs. The two rates (`fuseRate`: 1 operation in 2,
`weaveRate`: a dummy snippet before 1 instruction in 16) therefore hold for code that runs once per
tick, and are divided for the rest:

| Code | Rates divided by |
| --- | --- |
| Outside loops, run once per tick | 1 |
| A function called from n places | n, at most 8 |
| A loop, a function a loop calls, a recursion, the dispatcher that flattening adds | 8 |

A module that would have more than about 32 KB of code at these rates gets lower ones outside loops,
down to those of a loop. A program that is close to the 64 KB limit is therefore no larger than if
everything counted as a loop.

**The loops of the source count, not those of the emitted code.** Flattening turns every program into
a dispatcher loop. The assembler used to look for loops in its input, found that one, and gave
1 operation in 16 to all code, with or without a loop in the source. Now the flattener passes on how
often each instruction can run. Compared on the same programs (steps are instructions executed per
tick, mean of 3,000 builds):

| | Growth of the nine programs | Steps, `counter-loop` | Steps, `pricing-rules` (no loop) |
| --- | --- | --- | --- |
| Everything counts as a loop (before) | 1.2× | 10,527 | 1,542 |
| Nothing does (both divisors set to 1) | 2.6× | 25,153 | 3,084 |
| **Loops of the source (now)** | **2.3×** | 10,664 | 2,697 |

Raising the rates everywhere would have made hot loops more than twice as slow, for little more.
`counter-loop` now takes 1.3% more steps than before: its loop gets the same rates, the few
instructions around it higher ones. The growth comes from `npm run deobf-cost`, the steps from
`node packages/compiler/bench/steps.mjs --seeds 3000`, which takes about a minute.

**What it costs.** A module takes 1.8 to 2.8 times the bytes it would without the two layers. The
largest of the nine, `breakout`, has 24.8 KB instead of 13.6 KB. A tick of `pricing-rules` executes
2,697 instructions instead of 1,343, which is 0.3% of the step limit. In the three loop programs of
`steps.mjs` it is 15 to 20% more.

**A side effect.** Because loops get less, the density of added code hints at which parts of a module
run in a loop. Decoy arms get the rates of a real arm, so that they do not stand out by it.

**For a lighter module** lower the rates: with `fuseRate: 1/8` and `weaveRate: 1/64` the nine programs
grow by 1.3× on average, and take 1.2 to 1.4 times the bytes
(`npm run deobf-cost -- --fuse-rate 0.125 --weave-rate 0.015625`). `compile()` and the Vite plugin take
both as options, the CLI as `--fuse-rate` and `--weave-rate`. Turning flattening off instead is the
wrong trade: it is what hides the order of the program, and no figure here counts it.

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

- **Default builds**: each program within ±0.1 and the mean within ±0.04 of the baseline. A
  tolerance is needed because the programs are the repository's own demos and recipes, and
  editing one is no regression. Halving either rate moves the mean by 0.3 or more.
- **Floors that `--update` cannot lower**: 2× for both layers together, 1.25× for weaving alone and
  1.5× for FUSE alone. A flattened program without loops must keep at least 70% of the growth it has
  unflattened.
- **The single operation**: exact, since code and seeds are fixed. The floors are 3× outside loops and
  1.3× in a loop.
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
