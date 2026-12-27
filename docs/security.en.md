# Security — threat model and layered defense

日本語: **[security.md](security.md)**

What ts2vault defends against (and what it does not), and how those defenses
stack. The thing being protected is **your logic** — formulas, thresholds,
branches, answer data — not just games. For the implementation mechanics of each
layer, see [bytecode.en.md](bytecode.en.md) / [architecture.en.md](architecture.en.md) /
[ROADMAP.en.md](ROADMAP.en.md).

## 1. Threat model

| Target | ts2vault's stance |
| --- | --- |
| Static analysis of the bundle | **Made harder** (no plaintext ships; even after decryption you must recover the instruction set, undo flattening, and strip the obfuscation) |
| Patching / tampering (decrypt and rewrite instructions) | **Made harder** (a self-verifying digest catches it at load and during execution, unless the digest is rebuilt to match) |
| Offline decryption from the bundle seed | **Made harder** (the split key's `seedB` is not in the JS. It is in the wasm, which the browser downloads too, so it takes analyzing the wasm to get it) |
| Runtime dynamic tracing (observing instruction by instruction) | **Not defended** (stated honestly: obfuscation raises cost, it does not make analysis impossible) |
| Cryptographically *hiding the logic* (e.g. iO) | **Not a goal** (§10; impossible in principle under the executor-is-adversary model, and iO does not fit either — see below) |

In short, ts2vault aims to **substantially raise the cost of static analysis and
tampering**. Dynamic analysis that single-steps a running VM remains possible,
and the design assumes that.

## 2. The double wall

An analyst is forced through two stages of decoding.

1. **The wasm wall** — decompiling the `.wasm` in Ghidra or similar shows only
   the "custom VM interpreter"; your logic never appears as instructions.
   Dispatch is further obfuscated into a `call_indirect` through a function-pointer
   table built at runtime (ordering is seed-dependent), so the instruction-key
   `br_table` never appears. **The interpreter itself is not obfuscated by default**:
   the VM that ships with the plugin is an ordinary optimized Rust build, so its
   handlers can be read in a decompiler. Obfuscating it with our LLVM pass plugin is
   a separate, opt-in build (below).
2. **The custom instruction-set wall** — logic is laid out in linear memory as
   encrypted custom bytecode that the custom VM interprets. Which byte means which
   instruction is shuffled anew for every build, so an analyst must first recover
   that mapping (the same principle as Denuvo / TrustSig VM protection). The
   instructions themselves are documented in this repository. The bytecode's
   control flow is also flattened, so even after recovering the instruction set
   you cannot follow the flow linearly.

## 3. Layered obfuscation

Read-blocking layers stacked per build, all seed-driven (conceptual only; see
[bytecode.en.md](bytecode.en.md) / [architecture.en.md](architecture.en.md) for details).

- **Opcode polymorphism** — the physical-byte to logical-opcode mapping is a
  permutation derived from `layout_seed`, so instruction bytes change per build.
  VM-side dispatch is a seed-shuffled `call_indirect`.
- **Control-flow flattening** — the CFG is turned into a dispatcher loop plus a
  state variable, with block IDs/placement shuffled by seed. **Decoy arms** (fake
  paths dressed up as real computation) and **opaque predicates** (branches that
  always take the real path at runtime but cannot be stripped without proving
  them constant) are woven in. Besides algebraic identities, the opaque
  predicates include **number-theoretic ones** (quadratic-residue identities on
  squares mod 2ᵏ, verified under the 2³² wrap). The variety is there so that one
  pattern does not remove them all; an SMT solver proves each of them constant in a
  fraction of a second (M44-B; [design/numtheory-opaque-predicates.en.md](design/numtheory-opaque-predicates.en.md)).
- **Interpreter IR obfuscation (opt-in, not in the default VM)** — a custom LLVM
  New-PassManager plugin (`tools/obfuscator-pass/`) applies control-flow flattening,
  bogus control flow, and instruction substitution to the IR as the VM crate is
  compiled to wasm, hiding the interpreter implementation itself (no dependency on an
  OLLVM fork). To ship it, run the Docker build in `tools/README.md` and set
  `wasm: "obfuscated"`. The npm package, the demos and the playground all use the
  plain VM.
- **Constant masking** — all immediates are interned into a constant pool, and
  each entry is stored XOR-masked with a seed-derived key, so **no plaintext
  constants remain even in the decrypted module**; the VM unmasks only for an
  instant at runtime. Immediates are also **split** to be produced by runtime
  arithmetic.
- **MBA / instruction substitution** — add/subtract, XOR, multiply, divide, and
  modulo are substituted by seed into other instruction sequences that are
  exactly i32-equivalent, so "which operation is this" is no longer one-to-one.
  Substitutions are drawn from a **verified diverse pool** (each rewrite auto-
  checked for value/trap/stack equivalence) and applied **recursively** (nested),
  so they do not peel in a single simplification pass (M44;
  [design/mba-hardening.en.md](design/mba-hardening.en.md)).
- **Handler fusion (FUSE)** — some additions, multiplications and the like are
  replaced by one combined instruction that computes eight operations and picks the
  result by a key computed at runtime
  ([design/handler-semantic-merging.en.md](design/handler-semantic-merging.en.md)).
- **Dummy-op weaving** — short, self-contained, net-zero, non-trapping sequences
  are inserted at seed-chosen instruction boundaries, breaking the reader's
  assumption that "every instruction is live". Fusion and weaving are deliberately
  sparse in a default build; §8 has the numbers.
- **Hash reduction of secret strings** (`hash()`) — a passphrase or answer key is
  reduced to an i32 hash and checked as `hash(input) === constant`, so **no
  plaintext string sits in the bundle or in VM memory**. The finalizer is **keyed
  per build** (M43-B), breaking cross-build analysis reuse. But this is
  **obfuscation, not encryption** (low-entropy secrets fall to dictionary/brute
  force, and the brute-force unit cost does not rise); real secret protection
  belongs on the server. (M43/M43-B;
  [design/hash-reduction.en.md](design/hash-reduction.en.md))

These layers are **dials** whose amount you can tune, bundled into named
**strength presets** (`profile`: `none`/`light`/`balanced`/`max`) that you can
switch per file (`overrides`). Making only a sensitive core `max` while the rest
stays `light` is what section 10 means by "**a strength dial on the one VM**, not a
different VM" (the full option list is in
[getting-started.en.md](getting-started.en.md#configuring-the-vite-plugin)).
Encryption and opcode permutation are not dials — they are always on, so they
apply even under `none`.

## 4. Tamper detection

- Each module embeds a **self-verifying digest**, so a patch attack that decrypts
  and rewrites instructions is rejected with `bad-digest` (the attacker is forced
  to recompute the digest and re-encrypt).
- The digest is verified again **on the first tick and on every 240th tick after
  it**, so code rewritten in linear memory while the program runs is caught at the
  next check, **within at most 240 ticks**. It is not caught at once: up to 239
  ticks can run the altered code and return `ok` before that. Logic that ticks
  only a few times, such as a license check, may be finished by then.
- A refused load gives its reason, as far as the VM can tell. Bytes altered or cut
  off after the build give `bad-digest`; damage to the header can also show as
  `truncated`, `bad-version` or `bad-magic`. A wrong `seedA`, a `keyB` that is not
  the one in the wasm, a wrong `nonce` and bytes that are not a module all give
  `bad-magic`: each of them decrypts to noise, so the VM cannot tell them apart, and
  the error `VaultModule.create()` throws names all four.
- **The decrypted instructions are in linear memory only while a module loads and
  while a tick runs.** Between ticks the code is masked. Loading decrypts it into
  one temporary buffer and each tick unmasks it into one scratch buffer. Both are
  zeroed before control returns to JS, also when the load is refused or the tick
  traps. So is the operand stack, which held unmasked constants and intermediate
  values. The tests search the whole linear memory for the plaintext at each of
  these points.
- What this does **not** hide:
  - **During a tick all of the code is unmasked at once.** A breakpoint inside the
    wasm shows every instruction.
  - The seed the mask is derived from sits in the same memory. Someone who has
    worked out the derivation from the wasm can unmask a dump taken at any time.
  - State slots and draw commands are plain values. They are how the host talks to
    the logic.
  - The names of the state variables are in the JS bundle in plain text, because the
    host reads and writes state by name. Do not put a secret in a name.

## 5. Key rotation

The decryption key is a split key, derived from `key_schedule3(seedA, seedB, nonce)`.

- **`seedA`** — the value JS passes in the bundle (the conventional seed).
- **`seedB`** — a secret that `build.rs` **bakes into the VM wasm**; it never
  appears in the JS bundle. Its purpose is to close the "read the seed in the bundle
  and decrypt offline" shortcut. In the default VM it is an ordinary constant in the
  wasm; only the opt-in LLVM build (§3) obfuscates the code around it.
- **`nonce`** — per-session/per-build key rotation (default `0` = identity, for
  backward compatibility). Modules with a different `nonce` have a different key. The
  `nonce` is in the bundle in plain text, though, so it is no protection once somebody knows
  the key of one module.

For a hardening release, pass the same `TS2VAULT_KEY_B` (a u32 in decimal or `0x`
hex) as an environment variable to **both** the wasm build and the plugin, for a
per-release key. The VM has to be built from a checkout of this repository: the
wasm inside the npm package is built with the public default, and its key is fixed
when it is compiled.

```bash
export TS2VAULT_KEY_B=0xA1B2C3D4   # pick your own random value, not this one
npm run build:vm                   # in the ts2vault checkout
npm run build                      # in your app; the plugin reads the same variable
```

Which wasm the app then ships:

- **Your app is inside the checkout** (such as `examples/my-app`): nothing else to
  do. With the default `wasm: "plain"` the plugin considers the copy bundled in its
  own package and the crate build, and ships the first one that opens modules
  encrypted with your key.
- **Your app uses the installed npm package**: point the plugin at the wasm you
  built, with
  `ts2vault({ wasmPath: "/path/to/ts2vault/crates/ts2vault-vm/target/wasm32-unknown-unknown/release/ts2vault_vm.wasm" })`.
- **You ship the obfuscated VM** (`wasm: "obfuscated"`): instead of `npm run build:vm`,
  run the Docker build in `tools/README.md` with `-e TS2VAULT_KEY_B` added to
  `docker run`. Both builds write to the same path, and the plugin cannot tell an
  obfuscated VM from a plain one, so a later `npm run build:vm` silently replaces it.
  The Docker build ends by running the runtime tests, which encrypt with the public
  default key: with any other key they fail, although the VM has already been written.
  To have the obfuscated build tested, run it once without `TS2VAULT_KEY_B` first, and
  with the key last.

The plugin checks the result: it loads every module it compiles into the wasm it is
about to ship. If the two keys differ, or the wasm is from an incompatible version,
**the build fails** with `key mismatch or stale VM` instead of producing an app that
cannot start. A value that is not a whole u32 stops the build too. Neither message
prints the key.

The `ts2vault compile` CLI validates the value as well. With `--copy-wasm` it also
opens the module in the VM before it copies the wasm, and if that fails, the command
fails and writes nothing. Pass the wasm you built with your key as `--wasm`. Without
`--copy-wasm` there is no such check, because the CLI does not know which VM you will
serve. A mismatch then only shows up when the module fails to load.

If unset, both sides use a shared default (development and tests just work).

With `rotateSeed: true`, the seed ledger (`ts2vault-build-manifest.json`) records the
seeds of each module but **not** `keyB`, only whether it was the default. An entry,
the same source, your key and the same ts2vault version together reproduce the module
byte for byte. Keep your key in a secret store of your own; if you lose it, you can
still build again, but not reproduce that build. Do not deploy or commit the ledger.

> ⚠️ **The default `seedB` (`keyB`) is not a secret.** The default value lives in
> the source tree in the clear (`DEFAULT_KEY_B`), so **in a public repository
> anyone can read it**. Shipping a release with the default effectively disables
> the split-key defense. For this reason a **production build (`vite build`)
> fails closed when `keyB` is left at the default (M39)**, and also when it is set to
> that same published value explicitly. For a release, always
> set `TS2VAULT_KEY_B` to your own secret value (only a demo / CI / learning
> build that intentionally uses the default may opt out with
> `ts2vault({ allowDefaultKeyB: true })`). The dev server (`vite` / serve) only
> warns and never blocks.

## 6. Does publishing the source weaken it? (open-sourcing)

**In short: most of the design does not lose strength when the source is public.**
ts2vault relies not on *hiding the algorithm* but on a structure that cannot be
solved without the per-build random seeds and keys (the same stance as Kerckhoffs's
principle in cryptography). Even with the algorithm in the README, what an attacker
must recover from an artifact is **that build's seeds/keys**. Not all of them are
equally hidden: `seedA` and `nonce` are in the JS bundle in plain text, `seedB` is a
constant in the wasm, `layout_seed` is inside the encrypted module, and `flatten_seed`
is not shipped at all.

The CLI has two options that give that up. `--diagnostics` writes the seeds into the
artifact. `--seed` derives them all from the one number that the artifact has to carry in
plain text, so anyone who has the file can compute them, `flatten_seed` included. Use
neither for a public build ([cli.en.md](cli.en.md#rebuilding-a-public-artifact) has a way
to rebuild one).

| Element | Easier to break if public? | Secret it depends on |
| --- | --- | --- |
| Opcode polymorphism / control-flow flattening shape | No | `layout_seed` / `flatten_seed` |
| Encryption & key schedule | No | `seedA` + `seedB` (`keyB`) + `nonce` |
| Constant masking & constant splitting | No | `const_mask_seed` (from `layout_seed`) |
| MBA / opaque predicates / dummy ops | **Somewhat** (a known algorithm makes an auto-deobfuscator easier to write) | — |
| **The default `keyB`** | **Yes (fatal)** | Require `TS2VAULT_KEY_B` in production |

The MBA / opaque-predicate / dummy-op families get easier to strip once an
analyst knows *which* transforms are present. But that is an **inherent limit
regardless of publishing** (a skilled analyst can infer them from the disassembly
even when the source is closed); publishing only saves the inference effort.
Obfuscation remains cost-raising, not impossibility — the stance of §1 and the end
of this section is unchanged.

**The one practical caveat is `keyB`.** Its default is in the source in the clear,
so publishing exposes it to everyone. Set `TS2VAULT_KEY_B` to your own secret for
releases (§5; a production build fails closed on the default).

## 7. Limits (stated honestly)

Obfuscation **raises the cost** of static analysis and tampering; it does **not
make analysis impossible**. Runtime dynamic tracing (observing instruction by
instruction) remains possible. Beyond the read-blocking layers, ts2vault uses the
digest against tampering and raises the cost of dynamic analysis with runtime
re-verification, code that is masked in memory between ticks, and key rotation — but
it is a foundation for stacking "high enough cost", not a promise of absolute secrecy.

**The source position table is a side channel.** To report a runtime trap as a `.ts2`
line, the compiler produces a table from code offsets to lines and columns (`srcMap`).
It has entries only for code that came from your source, never for decoy arms or dummy
ops. Someone who has decoded the bytecode can therefore use it to tell the real code
from the noise, and to see which pieces belong to the same line. That undoes a good
part of what flattening and decoys are for.

- **Production builds of the Vite plugin leave it out** (the export is an empty array),
  and so does `ts2vault compile`. The dev server includes it, with the source text.
- `ts2vault({ srcMap: true })`, or `--src-map` on the CLI, puts it into the shipped
  output: positions only, no source text. You get line numbers in production trap
  reports and give an analyst the table above. Use it where that trade is fine.
- Without the table a trap still reports its name and its VM offset (`pc`). To find the
  line later, keep the seed ledger of that build (`rotateSeed: true`, §5): `compile()`
  with its entry and your key returns the same module, and the table for it as
  `srcMap`.

## 8. Measured, not asserted

`npm run deobf-cost` counts what the two layers that inflate arithmetic, handler fusion (FUSE) and dummy
ops, add to a **default build**. It compiles nine programs from this repository 100
times each and compares the number of VM instructions with the same builds without the
two layers.

- A module becomes **2.3× on average** as long: 1.8× to 2.9× depending on the program,
  and 1.4× to 3.4× for nine in ten single builds. In bytes it is 1.8 to 3.0 times the
  size.
- For a single arithmetic operation the tool counts something else: the values that have to
  be computed to get its result (loads, constants and operators, dead filler included).
  How much that count grows depends on how often the code runs. Outside loops it grows
  4.7× to 7.8×, and about every second operation is fused.
- In a loop it grows 1.4× to 1.75× on average, but unevenly: only about one operation in 16
  is fused, and most are touched by neither layer. There, every added instruction costs time
  on every pass, so the two layers are applied at an eighth of the rate. Functions called
  from several places are in between.

These numbers are **amounts of code**. They are not a difficulty, a time or a price, and
they do not cover flattening, the shuffled instruction bytes or the encryption. They do not
weaken the §7 stance either: whoever has rebuilt the VM's semantics removes the added
arithmetic automatically, and dynamic tracing is not prevented. CI fails if they drop.
Method and limits: [design/deobf-cost-metric.en.md](design/deobf-cost-metric.en.md).

## 9. Equivalence certificate (did obfuscation break the logic?)

The thing an author fears most about heavy obfuscation is that it got **stronger but
quietly changed behaviour**. In the ts2vault repository, `npm run certify` prints an
**equivalence certificate** (dev tooling; the packages do not contain it, and it does not
change the emitted module bytes). Despite the name, for the module as a whole it is a test.
For honesty it labels **two halves of different scope** explicitly.

- **Differential (N seeds)** — the real "same function?" answer. It compiles the source
  again with the default options (flatten + fuse on), runs that **complete module** on the real
  wasm VM against an **AST interpreter written separately from the compiler**
  (`fuzz/reference.js`), and compares trap, state and draw tick by tick over N seeds × T ticks.
  It is the only half that runs control flow, loops, CALL, state across ticks, traps and draw.
  It uses ten fixed seeds and the default key, so the modules are made in the same way as the
  one you ship but are not the same bytes; builds with another `profile` or other dials are not
  covered. The interpreter loads no code of the compiler; the two share only the TypeScript
  parser. Some built-ins, such as `isqrt` and `avg`, follow the same formula on both sides,
  though, so a mistake in the formula itself would not show. And it is **sampling, not
  proof** — it cannot see a divergence on an input or branch it never reaches. A **minimum compared-tick floor** is part of the
  pass condition, so a short-circuited run cannot masquerade as a near-zero-coverage
  "pass". As a **sensitivity self-check**, every run also pushes a **deliberately broken
  VM** (one state slot bit-flipped) through the same differential harness and confirms it
  is **rejected** — if the planted miscompile is not caught, the certificate fails. This is
  the evidence that "N seeds agreed" is a real comparison, not a vacuous one.

- **SMT (exhaustive, tiny scope)**. For each straight-line pure-i32 arithmetic kernel, Z3
  proves (over **all** inputs, `neq → unsat`) that the obfuscation layers
  (FUSE/MBA/const-split/weave) preserve the kernel's value. This can only run on a
  `flatten:false` re-compile — on the shipped `flatten:true` the lift stops at the
  comparison/dispatcher ops. So the SMT half proves **emission === emission** (the layers
  preserve arithmetic), not the shipped module or the frontend lowering. It covers 24
  calculations with a single add, subtract, multiply, bitwise or shift operation (the same
  whatever the source). Separately, the compiler's tests prove every MBA rewrite of add,
  subtract, multiply, and, or and xor, and the FUSE superoperator, over all inputs. The
  rewrites of division and modulo are only tested on chosen values, not proven.

The honest split: **SMT = emission ≡ emission** (layers preserve arithmetic, all inputs);
**differential = separately written interpreter ≡ real VM** (sampled). Only the differential
half compares with another implementation, and only it runs the default flatten:on build.
The **residual risk that slips past both** (a miscompile only under flatten:true *and* only
on inputs the N seeds miss) is stated, not hidden. It does **not** claim the program is
proven equivalent. Mechanism and boundary:
[design/equivalence-cert.en.md](design/equivalence-cert.en.md).

## 10. Data vs logic, and a note on iO

"Can't we compute while encrypted and cover the places obfuscation can't reach?"
"Can't we use **iO** (indistinguishability obfuscation) to hide the logic
cryptographically?" These come up often. The short answer: **under the
executor-is-adversary model, keeping your logic secret from the user who runs it is
impossible in principle** — by any means. Here is the honest split.

**Data and logic are different things.**

- **Hiding logic (your code's behaviour) from the user who runs it** — this is
  ts2vault's domain, and there is no way to guarantee it cryptographically. Because
  the user's browser runs the code, the user necessarily holds any key the code needs
  to run. FHE, MPC and homomorphic computation all assume the **mirror-image** model —
  a trusted key-holding client and an untrusted server that must not see plaintext — so
  they do not apply to client-side protection. That is why ts2vault's axis is **raising
  analysis cost plus verifying behaviour preservation** (§7–§9), not secrecy.
- **Hiding data (a user's input values) from an untrusted server that computes on it** —
  this is the one place FHE genuinely fits, but it protects *data*, not *logic*, and it
  is a **different feature in a different direction** from ts2vault's goal (and the
  client code doing the encryption is itself still fully visible to the browser
  executor).

**On iO (honestly).** iO is the one primitive that could, in principle, hide logic
from someone who can run it — but it is not ts2vault's answer, for two reasons.

1. **Definition mismatch (the more fundamental one).** iO hides only **which of two
   equal-size, functionally-equivalent implementations you shipped** — never what the
   program computes or any property you can learn by evaluating it (*best-possible
   obfuscation*, Goldwasser–Rothblum, TCC 2007). Anyone holding iO-obfuscated code can
   compute its output on any input, clone the functionality (code-lifting), and extract
   any constant or threshold that is learnable from input/output. ts2vault's small i32
   circuits (price math, scores, thresholds, short checks) are largely that
   I/O-learnable case — exactly where iO protects the **least**. The guarantee you
   actually want — "reveal nothing beyond the I/O behaviour" (VBB obfuscation) — is
   **provably impossible** in general (Barak et al., CRYPTO 2001).
2. **Not implementable.** The one runnable implementation to date (Diamond iO, 2025)
   needs about 6 hours, 88 GB of output and 270 GB of RAM for a 4-input-bit toy circuit,
   leaves its security-critical hash step unimplemented, and rests on a lattice
   assumption that is still unsettled. ts2vault's domain is iO's friendliest case, and
   even so a single real program is far out of reach.

So iO is treated as a **monitored research horizon, not a deployment candidate**.

**Principle: what you cannot hide, you prove or move to the server.** Logic that must
truly stay secret (a high-value license check, billing logic, answer data) belongs
**on the server, enforced there** — or the client sends only a **proof that it is
entitled** (a signed challenge-response, or ZK if needed), rather than shipping the
secret and obfuscating it. One narrow exception: a **high-entropy equality check** (a
license-key check of the form `H(input) === secret`) can be hidden cryptographically by
LWE-based compute-and-compare / lockable obfuscation — but even then the secret must
live on the server, and it does nothing for thresholds, scores or general arithmetic
([design/hash-reduction.en.md](design/hash-reduction.en.md) §2).
