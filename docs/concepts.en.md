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

- **i32 integers only.** No floats, strings, objects, or dynamic memory. Represent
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
| Custom bytecode | the undisclosed instruction format `.ts2` compiles to |
| Custom VM (wasm) | the Rust interpreter (WebAssembly) that executes those instructions |
| Polymorphism | obfuscation that shuffles the opcode order per build by a seed |
| Control-flow flattening | obfuscation turning branch structure into a dispatcher loop + state variable |
| Tamper-detection digest | a self-verifying value embedded in the module; detects rewrites |
| Key rotation | rotating the decryption key with a per-session/build nonce |
| State slot | the `let x: i32;` storage readable/writable from outside |
| tick | one step of execution (`export function tick()`) |
| trap | the mechanism that halts safely at runtime (division by zero, infinite loop, …) |

Next: [getting-started.en.md](getting-started.en.md) (onboarding) / [security.en.md](security.en.md) (defense)
