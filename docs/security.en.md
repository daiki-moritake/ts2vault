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
| Static analysis of the bundle | **Defended** (no plaintext ships; even after decryption you must recover the instruction set, undo flattening, and strip the obfuscation) |
| Patching / tampering (decrypt and rewrite instructions) | **Defended** (a self-verifying digest catches it at load and during execution) |
| Offline decryption from the bundle seed | **Defended** (the split key's `seedB` is baked into the wasm and absent from JS) |
| Runtime dynamic tracing (observing instruction by instruction) | **Not defended** (stated honestly: obfuscation raises cost, it does not make analysis impossible) |

In short, ts2vault aims to **substantially raise the cost of static analysis and
tampering**. Dynamic analysis that single-steps a running VM remains possible,
and the design assumes that.

## 2. The double wall

An analyst is forced through two stages of decoding.

1. **The wasm wall** — decompiling the `.wasm` in Ghidra or similar shows only
   the "custom VM interpreter"; your logic never appears as instructions.
   Dispatch is further obfuscated into a `call_indirect` through a function-pointer
   table built at runtime (ordering is seed-dependent), so the instruction-key
   `br_table` never appears. The interpreter implementation itself is obfuscated
   with a custom LLVM pass plugin (below).
2. **The custom instruction-set wall** — logic is laid out in linear memory as
   encrypted custom bytecode that the custom VM interprets. The instruction
   encoding is not published, so an analyst must first recover the instruction
   set (the same principle as Denuvo / TrustSig VM protection). The bytecode's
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
  them constant) are woven in.
- **Interpreter IR obfuscation** — a custom LLVM New-PassManager plugin
  (`tools/obfuscator-pass/`) applies control-flow flattening, bogus control flow,
  and instruction substitution to the IR as the VM crate is compiled to wasm,
  hiding the interpreter implementation itself (no dependency on an OLLVM fork).
- **Constant masking** — all immediates are interned into a constant pool, and
  each entry is stored XOR-masked with a seed-derived key, so **no plaintext
  constants remain even in the decrypted module**; the VM unmasks only for an
  instant at runtime. Immediates are also **split** to be produced by runtime
  arithmetic.
- **MBA / instruction substitution** — add/subtract, XOR, multiply, divide, and
  modulo are substituted by seed into other instruction sequences that are
  exactly i32-equivalent, so "which operation is this" is no longer one-to-one.
- **Dummy-op weaving** — short, self-contained, net-zero, non-trapping sequences
  are inserted at seed-chosen instruction boundaries, breaking the reader's
  assumption that "every instruction is live".

## 4. Tamper detection

- Each module embeds a **self-verifying digest**, so a patch attack that decrypts
  and rewrites instructions is rejected with `bad-digest` (the attacker is forced
  to recompute the digest and re-encrypt).
- The digest is re-verified **not only at load but periodically during execution
  (every 240 ticks)**, so rewriting the code in linear memory after execution
  has started trips `bad-digest` on the spot.
- **Decrypted plaintext instructions are never resident in linear memory.** Code
  is kept masked even in memory and decrypted per tick into dedicated scratch to
  run, then zeroed immediately afterward. Dumping memory between ticks therefore
  shows no plaintext instructions.

## 5. Key rotation

The decryption key is a split key, derived from `key_schedule3(seedA, seedB, nonce)`.

- **`seedA`** — the value JS passes in the bundle (the conventional seed).
- **`seedB`** — a secret that `build.rs` **bakes into the VM wasm**; it never
  appears in the JS bundle (and is a target of the LLVM obfuscation). Its purpose
  is to close the "read the seed in the bundle and decrypt offline" shortcut.
- **`nonce`** — per-session/per-build key rotation (default `0` = identity, for
  backward compatibility). Analyzing one blob does not yield a key reusable for
  other sessions.

For a hardening release, pass the same `TS2VAULT_KEY_B` (a u32 in decimal or `0x`
hex) as an environment variable to **both** the wasm build and the plugin, for a
per-release key.

```bash
export TS2VAULT_KEY_B=0xA1B2C3D4
( cd crates/ts2vault-vm && cargo build --release --target wasm32-unknown-unknown )
npm run build   # the plugin picks up process.env.TS2VAULT_KEY_B automatically
```

If unset, both sides use a shared default (development and tests just work). A
module encrypted with a `keyB` that does not match the wasm side fails to load
with `bad-digest`.

## 6. Limits (stated honestly)

Obfuscation **raises the cost** of static analysis and tampering; it does **not
make analysis impossible**. Runtime dynamic tracing (observing instruction by
instruction) remains possible. Beyond the read-blocking layers, ts2vault uses the
digest against tampering and raises the cost of dynamic analysis with runtime
re-verification, always-encrypted memory, and key rotation — but it is a
foundation for stacking "high enough cost", not a promise of absolute secrecy.
