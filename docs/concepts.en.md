# Concepts — what ts2vault solves

日本語: **[concepts.md](concepts.md)**

## What we believe

**Protect the skill and the work of the people who make things.**

Somebody spent time thinking up your logic, trying it and fixing it. ts2vault is a tool that
protects that logic **and keeps it correct**. That protection must not change a result matters to
us as much as how strong the protection is.

Three rules follow from this:

- **Never change a result silently.** Code that cannot give the same result is a build error that
  says what to write instead.
- **Claim only what it does.** Protection makes analysis take more work; it does not make it
  impossible. The docs state the limits too ([security.en.md](security.en.md)).
- **Do not make more work for the people it protects.** Today you have to rewrite the part you want
  to protect. Reducing that is our first priority ([what comes next](ROADMAP.en.md#what-comes-next)).

## The problem

Putting an app's logic on the client (the browser) is fast and avoids server
round-trips — but **anyone can read the code**. A JS bundle can be
prettified and de-obfuscated, exposing formulas, thresholds, branch conditions,
and answer keys verbatim. That is a problem when you want to:

- keep license-key or entitlement validation logic out of sight
- hide a scoring formula, or A/B / pricing / discount decisions
- place a quiz's or a game's "answer" / "hit test" on the client without it being read

Putting everything on the server hides it but adds latency on every round-trip,
which fails offline or low-latency requirements. What you actually want is to
**keep logic on the client while hiding its contents**.

## The ts2vault approach

Write the logic you want to protect in a subset of TypeScript (`.ts2`) and
compile it at build time to a **custom bytecode**. That bytecode is encrypted,
polymorphized, and control-flow-flattened, and a **custom wasm VM** runs it.

- In a production build the protected logic arrives as encrypted bytes (no `.ts2` source and no
  JS version of it). The names of the state variables and the seed are in the bundle in plain text.
- Decompiling the `.wasm` reveals only a generic VM interpreter; your logic lives
  in linear memory merely as "data for a custom instruction set."
- An analyst must first recover the instruction set, undo the flattening, strip
  polymorphism / MBA / dummy ops, and then deal with tamper detection and key rotation.

The net effect is that **static analysis and tampering of the logic become much
costlier**. For the defense mechanisms and threat model, see [security.en.md](security.en.md).

## How it compares (honestly)

The obvious question is "how is this different from javascript-obfuscator?" This is
a **capability** comparison, without unfounded numbers such as "N× stronger" or "hours to
crack". Where other tools are better, it says so. The columns of the other tools are what
their official pages said on 2026-12-28 (listed below the table). "Not found" means that those
pages do not say; it does not mean that the feature is missing.

| Aspect | ts2vault | javascript-obfuscator | obfuscator.io VM obfuscation | Jscrambler | bytenode |
| --- | --- | --- | --- | --- | --- |
| How the logic runs | custom bytecode run by a **wasm VM** | transformed JS | custom bytecode run by a VM written in JavaScript | transformed JS, with an option to run chosen parts on a VM | V8 bytecode run by Node.js / Electron |
| Code it takes | **must be rewritten in `.ts2`** (32-bit integers and booleans only) | ordinary JS | ordinary JS | ordinary JS | ordinary JS |
| Differs per build | ✅ order of the opcodes, keys, layout | ✅ random by default (a seed makes it repeatable) | ✅ | ✅ | not found |
| Tamper detection | ✅ at load and every 240 ticks | ✅ `selfDefending` | ✅ | ✅ | not found |
| Amount of obfuscation measured | instructions added to default builds, checked in CI ([what the number means](design/deobf-cost-metric.en.md)) | not found | not found | rates its transformations (potency and so on); no measured figures found | n/a |
| **Checks that results do not change** | comparison with a separately written implementation (testing), and SMT proofs for some operations ([scope](security.en.md#9-equivalence-certificate-did-obfuscation-break-the-logic)) | tests in the public repository that run obfuscated code | says that it tests on current browsers, and tells users how to compare before and after | says that it tests against libraries and browser versions | n/a |
| States its limits | threat model in [security.en.md](security.en.md) | the comparison in the README names weaknesses | in the docs | not found | in the README |
| Runs in | browser (wasm) | browser / Node.js | browser / Node.js | browser / Node.js / mobile | Node.js / Electron |
| License / price | MIT (free) | BSD-2-Clause (free) | paid service (from $19 a month, billed monthly; free quota of 25 MB in total) | commercial (no price found) | MIT (free) |

Pages read:
the README and the tests of [javascript-obfuscator](https://github.com/javascript-obfuscator/javascript-obfuscator);
obfuscator.io's [pricing](https://obfuscator.io/pricing), [FAQ](https://obfuscator.io/docs/faq) and [testing guide](https://obfuscator.io/docs/testing);
Jscrambler's [product page](https://jscrambler.com/code-integrity/), [release history](https://jscrambler.com/whats-new/), [FAQ](https://docs.jscrambler.com/code-integrity/faq) and [browser compatibility](https://docs.jscrambler.com/code-integrity/documentation/browser-compatibility);
the README of [bytenode](https://github.com/bytenode/bytenode).
Jscrambler's list of transformations needs a login, so we did not read it.

**Where other tools are better:** all of them take ordinary JS as it is.
`javascript-obfuscator` is free, runs offline, and has plugins for the common bundlers.
obfuscator.io's VM obfuscation turns your code into custom bytecode without a rewrite.
`Jscrambler` is a commercial product with support. With `bytenode`, V8 runs the code itself, so
there is no extra VM layer. For a desktop app, look at other ways first: `bytenode` on Electron,
or writing the logic in Rust on Tauri.

**Neither running logic on a custom VM nor testing the obfuscated result is unique to
ts2vault.** obfuscator.io and Jscrambler have a VM option, and so do open-source tools such as
[KrakVm](https://github.com/krakes-dev/KrakVm) and
[KProtect](https://github.com/yang-zhongtian/KProtect). What ts2vault offers is this:

- The way it checks. It **compares the obfuscated result with a separately written
  implementation, and proves some of the operations with SMT**. The code of the checks is
  public too, so anyone can run them ([security.en.md](security.en.md) §9).
- It is MIT-licensed, and you build the VM yourself, with your own key. No outside service is
  involved.

In return it handles **32-bit integers and booleans only** and needs a rewrite (see below). To
obfuscate a whole JS app as it is, the other tools fit better.

## Not just for games — general use cases

At its core ts2vault is not a "game engine" but a **logic-protection toolchain**.
Any computation that reduces to integer arithmetic is in scope.

| Use case | What ts2vault hides |
| --- | --- |
| License / entitlement validation | key validation, expiry, feature-flag decisions |
| Anti-cheat / input validation | scoring, rate-limiting, validity-check formulas |
| Business rules | pricing / discount / A/B-bucketing decisions |
| Quizzes / grading | answer keys and grading algorithms |
| Watermark / fingerprint | the generation algorithm |
| Deterministic simulation | an integer-expressible computation core |
| Games | physics, collision, damage, state transitions (demo included) |

The typical pattern is to **place only the "computation core you want to protect"
in `.ts2`, and write the rest in ordinary JS/TS** — not the whole app. You pass
values in through state slots, run one step with `tick()`, and read the results out.

## Limits (honestly)

- **32-bit integers (`i32`) and `boolean` only.** No floats, strings, objects, or dynamic memory. Represent
  money and the like in a smallest unit (e.g. cents) or fixed point.
- **No string processing, crypto libraries, or network I/O.** The protectable scope
  is "logic that reduces to integer arithmetic."
- **Obfuscation is not impossibility.** It raises the cost of static analysis and
  tampering. Runtime dynamic tracing (observing instruction by instruction) is still
  possible; the threat model that includes this is in [security.en.md](security.en.md).

Because of these limits, ts2vault is designed not as "a replacement for a whole
app," but as a **supporting layer that seals away the particular logic you want to
keep secret**.

## Glossary

| Term | Meaning |
| --- | --- |
| Custom bytecode | the instruction format `.ts2` compiles to; its byte values are reshuffled in every build |
| Custom VM (wasm) | the Rust interpreter (WebAssembly) that executes those instructions |
| Polymorphism | obfuscation that shuffles the opcode order per build by a seed |
| Control-flow flattening | obfuscation turning branch structure into a dispatcher loop + state variable |
| Tamper-detection digest | a self-verifying value embedded in the module; detects rewrites |
| Key rotation | rotating the decryption key with a per-session/build nonce |
| State slot | the `let x: i32;` storage readable/writable from outside |
| tick | one step of execution (`export function tick()`) |
| trap | the mechanism that halts safely at runtime (division by zero, infinite loop, …) |

Next: [getting-started.en.md](getting-started.en.md) (onboarding) / [security.en.md](security.en.md) (defense)
