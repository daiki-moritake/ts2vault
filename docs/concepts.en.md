# Concepts — what ts2vault solves

日本語: **[concepts.md](concepts.md)**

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
polymorphized, and control-flow-flattened, and only the **custom wasm VM** can
run it.

- The browser receives only encrypted bytes (no plaintext `.ts2`, no intermediate JS).
- Decompiling the `.wasm` reveals only a generic VM interpreter; your logic lives
  in linear memory merely as "data for a private instruction set."
- An analyst must first recover the instruction set, undo the flattening, strip
  polymorphism / MBA / dummy ops, and then deal with tamper detection and key rotation.

The net effect is that **static analysis and tampering of the logic become much
costlier**. For the defense mechanisms and threat model, see [security.en.md](security.en.md).

## How it compares (honestly)

The obvious question is "how is this different from javascript-obfuscator?" This is
a **capability** comparison — no invented "N× stronger" or "hours to crack" numbers
(that fabrication is exactly the dishonesty this project rejects). Where competitors
are stronger, it says so.

| Aspect | ts2vault | javascript-obfuscator / obfuscator.io | Jscrambler | bytenode |
| --- | --- | --- | --- | --- |
| How the logic runs | **custom-opcode data** interpreted by a custom VM | transformed **JS, still JS** | transformed JS, still JS | **V8 bytecode** (a documented format) run by Node |
| Per-build polymorphism | ✅ seed shuffles opcodes, keys, layout | partial (seed-dependent) | ✅ | ❌ (deterministic) |
| Tamper detection | ✅ self-verifying digest (load + runtime) | limited (self-defending) | ✅ (RASP) | ❌ |
| **Obfuscation measured** | ✅ instructions added to default builds, checked in CI ([what the number means](design/deobf-cost-metric.en.md)) | ❌ (argued in prose) | ❌ (no published figure) | ❌ |
| **Equivalence proven** | ✅ independent-oracle differential + SMT | ❌ | ❌ | n/a |
| Published threat model | ✅ [security.en.md](security.en.md) | partial | documented (paid) | ❌ |
| Runtime target | browser (wasm client) | browser / Node | browser / Node / mobile | **Node only** (no browser) |
| License / price | MIT (free, OSS) | MIT (free, OSS) | commercial (paid) | MIT (free, OSS) |

**Where competitors are stronger (honestly):** `bytenode` runs at native V8 speed
with no extra VM layer (but its protection rests on the known V8 bytecode format and
it cannot run in a browser). `Jscrambler` is a mature commercial product with RASP,
mobile support, and support contracts. `javascript-obfuscator` is the easiest to
adopt and fits "obfuscate my JS as-is."

**The axis only ts2vault has** is virtualizing the logic into **custom-VM data**
rather than leaving it as JS (a known stall point for LLM-driven reversing) *and*
**measuring, proving and CI-regressing its own obfuscation** (security.en.md §8/§9).
The trade-off is real: **integers and booleans only**, in the browser client only (see below), so for
obfuscating a whole JS app as-is, the alternatives fit better.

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
