// Assembler: turns an instruction list into the .b2v byte layout, resolves
// jump labels to absolute code offsets, interns constants, writes the v2 header
// (including the opcode layout_seed), and emits every opcode as its *physical*
// byte under the per-build layout. Produces the plaintext module; encryption is
// a later step.

import { OP, MAGIC, VERSION, deriveLayout, digest } from "./opcodes.js";
import { constMaskSeedFrom, maskConst } from "./crypto.js";
import { POOL as MBA_POOL } from "./mba.js";

// M44: how deep the substitution pass recurses. After a base op is replaced by a
// pool sequence, the ops in that sequence are themselves candidates for
// substitution, up to this depth. Depth 1 reproduces the old single-pass
// behavior; >1 nests rewrites so one simplification pass no longer peels them
// (docs/design/mba-hardening.md §4-2). Kept modest to bound size/speed; the
// per-op 50% gate means the effective expansion is far below the worst case.
const MBA_MAX_DEPTH = 3;

// Default probability of weaving a dummy snippet before an instruction boundary
// (M33). Low by default: enough to break the "every instruction is live"
// assumption across the whole module without multiplying hot-loop step cost.
// A snippet is ~4-6 ops, so at 1/16 a 20-op loop body gains ~1.25 snippets
// (~7 ops) per iteration — noticeable but not a doubling. Tunable per build via
// compile({ weaveRate }).
export const DEFAULT_WEAVE_RATE = 1 / 16;

// M38: code that runs more than once per tick pays for an added instruction every
// time. So the rates of weaving and fusion are divided by the number of runs, up to
// this divisor, which is what the body of a loop gets: its number of runs is unknown.
// The steps per tick that the two passes add outside loops thus depend on how much
// code there is, not on how often it is called. A loop's rate is not zero, because a
// loop free of filler would itself be a static tell.
//
// What counts is the loops of the SOURCE. The dispatcher of flattened code is a loop
// too, but an arm in it runs as often as its source statements do, so the code
// generators state the number of runs of every instruction (`runs`).
export const LOOP_WEAVE_DIVISOR = 8;

// M44-D (§4-4): how many times a split constant addend may itself be re-split.
// 0 reproduces M30's single-level split (one split, addends are leaves); the
// default recurses so a split constant becomes a small arithmetic tree whose
// leaves (the only pool entries) carry no obvious relation to the constant.
// Depth is bounded to keep code size and per-tick step cost in check, with a
// decaying 1/2 split probability per deeper node so most trees stay shallow.
export const DEFAULT_SPLIT_DEPTH = 2;

// M45-E: probability of fusing a poolable pure binary op into an opaque-keyed
// FUSE (handler semantic merging). Each FUSE adds an opaque-key run (~16 ops) in
// place of one op, so the cost is similar to weaving one snippet per fused op —
// measured at ~2x the per-tick steps when applied to EVERY op in a hot loop.
// Like weaveRate it holds for code that runs once per tick, and is divided by the
// number of runs, at most by FUSE_LOOP_DIVISOR (see LOOP_WEAVE_DIVISOR).
export const DEFAULT_FUSE_RATE = 1 / 2;
export const FUSE_LOOP_DIVISOR = 8;

/** The code region outgrew the u16 offsets jumps are encoded with. */
export class CodeTooLarge extends Error {
  constructor(bytes) {
    super(`code too large for u16 jump targets: ${bytes} bytes (at most ${MAX_CODE_BYTES})`);
    this.bytes = bytes;
  }
}

/** The largest code region a module can have. */
export const MAX_CODE_BYTES = 0xffff;

// Code size up to which weaving and fusion may use the rates above. At those rates
// straight-line code takes two to three times the bytes it takes at the loop rates, so
// a large table read or a long switch that fits easily would no longer fit. A module
// that would grow past this size gets lower rates outside loops, down to the loop
// rates, just enough to stay near it. Half the limit leaves the size of a program that is
// itself close to the limit exactly as it would be without the higher rates, and room
// for the spread between builds. No shipped program comes near it.
const DENSE_CODE_BYTES = MAX_CODE_BYTES >> 1;

/**
 * An instruction is one of:
 *   { op: "ADD" }                          — no operand
 *   { op: "PUSHI", i: 42 }                 — i32 immediate
 *   { op: "PUSHC", c: 1000 }               — constant value (interned)
 *   { op: "LOADG"|"STOREG", g: 0 }         — global index
 *   { op: "JMP"|"JZ"|"JNZ", label: "end" } — jump to a label
 *   { label: "end" }                       — label definition (no op)
 */

export class Assembler {
  /**
   * @param {number} numGlobals
   * @param {number} layoutSeed  per-build opcode permutation seed (u32)
   * @param {{ weave?: boolean, weaveRate?: number, splitDepth?: number,
   *   fuse?: boolean, fuseRate?: number }} [opts]
   *   `weave` (default true): enable M33 dummy-op weaving. Disable it to
   *   assemble a stream containing only its own instructions — used by unit
   *   tests that assert on exact op windows or pool contents and so need each
   *   obfuscation layer isolated. `weaveRate` (default DEFAULT_WEAVE_RATE) is the
   *   probability of weaving a snippet before any one instruction boundary, in
   *   (0, 1); a higher rate obfuscates more but costs more steps per tick,
   *   multiplied inside hot loops.
   */
  constructor(
    numGlobals,
    layoutSeed,
    {
      weave = true,
      weaveRate = DEFAULT_WEAVE_RATE,
      splitDepth = DEFAULT_SPLIT_DEPTH,
      fuse = true,
      fuseRate = DEFAULT_FUSE_RATE,
    } = {},
  ) {
    this.numGlobals = numGlobals >>> 0;
    this.layoutSeed = layoutSeed >>> 0;
    this.layout = deriveLayout(this.layoutSeed);
    this.consts = []; // interned i32 values
    this.weaveEnabled = weave !== false;
    // M45-E: handler-merging emit pass (Loki core 2) is ON by default now that it
    // is SMT-proven (M45-D) and loop-rate-limited (below). When on, #fusePass
    // rewrites poolable pure binary ops (ADD/SUB/MUL/BAND/BOR/BXOR/SHL/SHR) into an
    // opaque-keyed FUSE so a static 1:1 opcode→semantics read no longer holds
    // (docs/design/handler-semantic-merging.md). `fuse: false` opts out (used by
    // byte-identical and layer-isolation tests). See #fusePass for the rate model.
    this.fuseEnabled = fuse !== false;
    if (!(fuseRate > 0 && fuseRate < 1)) {
      throw new Error(`fuseRate must be in (0, 1), got ${fuseRate}`);
    }
    this.fuseRate = fuseRate;
    if (!(weaveRate > 0 && weaveRate < 1)) {
      throw new Error(`weaveRate must be in (0, 1), got ${weaveRate}`);
    }
    this.weaveRate = weaveRate;
    // M44-D: how many times a split addend may itself be re-split (§4-4). 0 = the
    // M30 single-layer behavior (one split, addends are leaves); k > 0 lets the
    // split recurse to a tree of depth <= k+1 so the pool holds only leaf values
    // with no obvious relation to the original constant.
    if (!Number.isInteger(splitDepth) || splitDepth < 0) {
      throw new Error(`splitDepth must be a non-negative integer, got ${splitDepth}`);
    }
    this.splitDepth = splitDepth;
  }

  /** Physical byte for a logical op name ("ADD", "PUSHI", ...). */
  physByte(opName) {
    const slot = OP[opName];
    if (slot === undefined) throw new Error(`unknown op: ${opName}`);
    return this.layout.phys[slot];
  }

  internConst(value) {
    const v = value | 0;
    const idx = this.consts.indexOf(v);
    if (idx !== -1) return idx;
    if (this.consts.length >= 0xffff) {
      // PUSHC's operand is a u16 index; a program with >65535 distinct
      // constants can't be addressed. (Astronomically unlikely for game logic.)
      throw new Error("constant pool overflow: more than 65535 distinct constants");
    }
    this.consts.push(v);
    return this.consts.length - 1;
  }

  // Obfuscate at the full rates, or at the highest ones that keep the module near
  // DENSE_CODE_BYTES. What a pass adds is proportional to its rate, so the sizes at
  // both ends give the rate in between; the estimate needs no constants that would go
  // stale when a pass or a rate option changes.
  #obfuscateToSize(instrs) {
    const dense = this.#obfuscate(instrs, 1);
    const most = codeSize(dense);
    if (most <= DENSE_CODE_BYTES) return dense;
    const sparse = this.#obfuscate(instrs, 0);
    const least = codeSize(sparse);
    if (least >= DENSE_CODE_BYTES) return sparse;
    return this.#obfuscate(instrs, (DENSE_CODE_BYTES - least) / (most - least));
  }

  // Run the obfuscation passes. `density` in [0, 1] places the weave and fuse rates of
  // code outside loops between the loop rates (0) and their own (1).
  #obfuscate(instrs, density) {
    // Obfuscation passes run in a fixed order; each is value-/stack-preserving
    // and threads the instruction list. Their full rationale lives on the method
    // definitions below.
    //   Pass -4  handler-merging FUSE emit (M45-C)      — #fusePass (opt-in)
    //   Pass -3  dummy-op weaving (M33)                 — #weavePass
    //   Pass -2  constant arithmetic-splitting (M30)    — #splitConstPass
    //   Pass -1  instruction substitution / MBA         — #substPass
    //            (M28 add/sub, M29 xor, M32 mul, M34 div/mod)
    // Order matters: FUSE emission runs FIRST so the opaque-key arithmetic it
    // injects (PUSHI/DUP/MUL/BAND/SWAP/ADD) then flows through weaving, splitting
    // and substitution like real code — the key computation is itself split and
    // MBA-rewritten, so it does not read as a fixed "key = quadratic-residue"
    // template. The FUSE op and the key instructions it emits are marked
    // noSubst (substitution has no FUSE/key-specific rewrite and must not fold the
    // stack shape the opaque key depends on), but they are NOT noSplit/noWeave, so
    // the earlier-numbered passes still obfuscate their constants and surroundings.
    // Then: weaving so its filler flows through split/subst like real code;
    // splitting before substitution so the combining op it emits is itself
    // substituted. Interning (Pass 0) then rewrites every surviving PUSHI into a
    // masked PUSHC.
    // M54: obfuscation statistics ("protection report"). Each pass increments
    // these as it decides per-instruction; they are a side channel used only by
    // the build tooling and NEVER enter the module bytes (like srcMap below), so
    // the emitted module stays byte-identical whether or not a caller reads them.
    this.report = {
      realOps: this.#countRealOps(instrs), // ops the compiler produced, pre-obfuscation
      fuseEmitted: 0, // pure binary ops rewritten into an opaque-keyed FUSE
      mbaRewrites: 0, // instruction-substitution / MBA expansions applied
      constsSplit: 0, // PUSHI immediates rewritten into a runtime arithmetic tree
      splitLeaves: 0, // leaf addends those splits produced (pool entries, not `k`)
      weaveSnippets: 0, // inert net-zero dummy snippets inserted
      poolSize: 0, // distinct constants interned into the masked pool (filled below)
      plaintextImmediates: 0, // PUSHI surviving to emission — MUST be 0 (asserted)
      flattenEnabled: null, // set by compile() (flattening is decided there)
      fuseEnabled: this.fuseEnabled,
      weaveEnabled: this.weaveEnabled,
      splitDepth: this.splitDepth,
      layoutSeed: this.layoutSeed,
      codeBytes: 0, // filled after byte emission
    };

    if (this.fuseEnabled) instrs = this.#fusePass(instrs, density);
    if (this.weaveEnabled) instrs = this.#weavePass(instrs, density);
    instrs = this.#splitConstPass(instrs);
    instrs = this.#substPass(instrs);

    // --- Pass 0: intern immediates into the (masked) constant pool (M27) ---
    // Every PUSHI immediate is a plaintext i32 sitting in the code region, so
    // even after the at-rest layer is peeled the decrypted module reveals every
    // magic number, threshold, color and offset. Rewrite each PUSHI into a
    // PUSHC that references the constant pool, whose entries are stored masked
    // (see the body emission below) and unmasked by the VM only transiently as
    // PUSHC runs. Done here, AFTER peephole/flatten, so M22 constant folding
    // (which pattern-matches PUSHI) is unaffected — by now a surviving PUSHI is
    // a real value, not a foldable pair. Jump/CALL targets, global/local
    // indices and EMIT counts are NOT immediates and are untouched.
    return instrs.map((ins) =>
      ins.op === "PUSHI" ? { op: "PUSHC", c: ins.i | 0, src: ins.src } : ins,
    );
  }

  /** Assemble instructions into a plaintext Uint8Array module. */
  assemble(instrs) {
    instrs = this.#obfuscateToSize(instrs);

    // --- Pass 1: compute code-relative offset of every label ---
    const labelOffset = new Map();
    let pc = 0;
    for (const ins of instrs) {
      if (ins.label !== undefined && ins.op === undefined) {
        if (labelOffset.has(ins.label)) {
          throw new Error(`duplicate label: ${ins.label}`);
        }
        labelOffset.set(ins.label, pc);
        continue;
      }
      pc += instrSize(ins.op);
    }
    const codeLen = pc;
    if (codeLen > MAX_CODE_BYTES) throw new CodeTooLarge(codeLen);

    // --- Pass 2: emit bytes (opcodes as physical bytes) ---
    // M36: as each real op is emitted, record a pc->source entry from its `.src`
    // (set by the compiler for instructions lowered from `.ts2` nodes). Consecutive
    // ops sharing a source position collapse to one entry (keyed by the first pc);
    // the runtime upper-bound-searches pc against this table. Instructions injected
    // by the obfuscation passes carry no `.src`, so they add no entries and simply
    // inherit the preceding span — fine, since those bytes are net-zero/trap-free.
    // The table is returned alongside the module and NEVER written into it.
    const srcMap = [];
    const code = [];
    for (const ins of instrs) {
      if (ins.label !== undefined && ins.op === undefined) continue;
      if (ins.src !== undefined) {
        const last = srcMap[srcMap.length - 1];
        if (!last || last.line !== ins.src.line || last.col !== ins.src.col) {
          srcMap.push({ pc: code.length, line: ins.src.line, col: ins.src.col });
        }
      }
      code.push(this.physByte(ins.op));

      switch (ins.op) {
        case "PUSHI": {
          // Unreachable: Pass 0 rewrites every PUSHI into a PUSHC (interned into
          // the masked constant pool) with no opt-out, so no PUSHI survives to
          // emission. Assert rather than silently emit a plaintext immediate —
          // a PUSHI here would mean a new pass started emitting immediates after
          // Pass 0 and bypassed the data-obfuscation layer (M27).
          throw new Error(
            "assembler invariant violated: a PUSHI reached byte emission; Pass 0 must intern every immediate into the constant pool",
          );
        }
        case "PUSHC": {
          const idx = this.internConst(ins.c);
          pushU16(code, idx);
          break;
        }
        case "LOADG":
        case "STOREG": {
          if (ins.g < 0 || ins.g >= this.numGlobals) {
            throw new Error(`global index out of range: ${ins.g}`);
          }
          pushU16(code, ins.g);
          break;
        }
        case "LOADL":
        case "STOREL": {
          if (ins.l < 0 || ins.l > 0xffff) {
            throw new Error(`local index out of range: ${ins.l}`);
          }
          pushU16(code, ins.l);
          break;
        }
        case "JMP":
        case "JZ":
        case "JNZ": {
          const target = labelOffset.get(ins.label);
          if (target === undefined) {
            throw new Error(`undefined jump label: ${ins.label}`);
          }
          pushU16(code, target);
          break;
        }
        case "CALL": {
          const target = labelOffset.get(ins.label);
          if (target === undefined) {
            throw new Error(`undefined call target: ${ins.label}`);
          }
          if (ins.nargs < 0 || ins.nargs > 255) {
            throw new Error(`CALL nargs out of range: ${ins.nargs}`);
          }
          if (ins.nlocals < 0 || ins.nlocals > 255) {
            throw new Error(`CALL nlocals out of range: ${ins.nlocals}`);
          }
          pushU16(code, target);
          code.push(ins.nargs & 0xff);
          code.push(ins.nlocals & 0xff);
          break;
        }
        case "EMIT": {
          if (ins.n < 0 || ins.n > 255) {
            throw new Error(`EMIT count out of range: ${ins.n}`);
          }
          code.push(ins.n & 0xff);
          break;
        }
        default:
          // operand-less op
          break;
      }
    }

    // --- Body (consts + code) ---
    // Constant-pool obfuscation (M27): each constant is stored XOR-masked with a
    // per-index keystream keyed by the module's layout_seed, so the decrypted
    // module's constant pool no longer reads as plaintext i32s (magic numbers,
    // thresholds, colors). The VM unmasks a constant only transiently as it runs
    // PUSHC, so the plaintext never sits in a resident array. The masked bytes
    // feed the digest exactly as plaintext bytes used to, so tamper-detection is
    // unchanged. Keyed by layout_seed (already in the header + digested), so no
    // new header field and the on-wire layout / VERSION are unchanged.
    const body = [];
    const constMaskSeed = constMaskSeedFrom(this.layoutSeed);
    for (let i = 0; i < this.consts.length; i++) {
      pushI32(body, maskConst(this.consts[i], constMaskSeed, i));
    }
    for (const b of code) body.push(b);

    // --- Integrity-relevant header fields (num_globals, num_consts,
    //     layout_seed), matching Rust's digest input: buf[6..14] then body. ---
    const meta = [];
    pushU16(meta, this.numGlobals);
    pushU16(meta, this.consts.length);
    pushU32(meta, this.layoutSeed);
    const integrity = meta.concat(body);
    const d = digest(this.layoutSeed, integrity);

    // --- Header (v3, 18 bytes): magic ver nglob nconst layout_seed digest ---
    const out = [];
    out.push(...MAGIC);
    pushU16(out, VERSION);
    out.push(...meta); // num_globals, num_consts, layout_seed (8 bytes)
    pushU32(out, d); // tamper-detection digest
    out.push(...body);

    // M36: expose the pc->source table to the caller (index.js) without putting
    // it into the module bytes. Stays JS-side; the plugin ships it beside the
    // encrypted module. assemble() still returns ONLY the module bytes so every
    // existing caller/test is unaffected.
    this.srcMap = srcMap;

    // M54: finalize the protection report with the facts known only after
    // interning + emission. poolSize is the distinct masked-pool entries;
    // codeBytes is the emitted code region (excludes the 18-byte header and the
    // const pool). plaintextImmediates stays 0 — Pass 0 interns every immediate
    // and Pass 2 asserts none survives — so recording it documents that invariant.
    this.report.poolSize = this.consts.length;
    this.report.codeBytes = codeLen;
    this.report.plaintextImmediates = 0;
    return new Uint8Array(out);
  }

  // --- Pass -3: dummy-op weaving (M33) ---
  // Insert, at a seed-chosen subset of instruction boundaries, a short sequence
  // of real opcodes that computes nothing the program uses: it pushes its own
  // operands, mangles them, and DROPs the result, leaving the operand stack
  // EXACTLY as it found it (net zero). Because the snippet touches only values
  // it pushed itself — never anything already on the stack — it is safe at every
  // boundary regardless of surrounding stack depth, including right after a
  // label (a jump landing there runs the harmless snippet, then the real
  // instruction). It uses no DIV/MOD (so it can never trap) and grows the stack
  // only transiently by a few slots, well clear of STACK_CAP.
  //
  // Runs FIRST, before the data/op-substitution passes, so the dummy operands
  // get interned+masked (M27) and split (M30), and the dummy arithmetic itself
  // gets MBA-substituted (M28/M29/M32) — the filler is therefore obfuscated like
  // real code and does not stand out as a fixed template. Seeded by layout_seed
  // (distinct avalanche via weaveRng) so it varies per build and stays
  // reproducible. Each snippet is a self-contained net-zero sequence (verified
  // exact and trap-free over i32 edge inputs); it never spans a label, so label
  // offsets stay well-defined.
  //
  // We deliberately do NOT entangle the existing top-of-stack value (an
  // "x -> x+k-k" identity would be harder to prove dead) because the assembler
  // does not model stack depth, so an identity-on-top could underflow at a
  // boundary where the stack is empty. Net-zero snippets carry no such
  // precondition. (Top-value entanglement is a future candidate, gated on a
  // stack-depth model.)
  //
  // M44-F enriched the snippet pool (6 -> NUM_DUMMY_SNIPPETS) with deeper,
  // more NON-LINEAR net-zero fillers (a^3, a*a-a, a mixed OVER/MUL/BXOR term).
  // They stay within the same invariant — self-contained, net-zero, trap-free,
  // never reading below what they push — so the safety argument above is
  // unchanged; they only widen the filler's fingerprint so a disassembly reads
  // even less as uniformly live arithmetic.
  // M54: count the real opcodes the compiler produced, BEFORE any obfuscation
  // pass runs — the denominator for the protection report ("N real ops
  // protected"). Labels are not ops; everything with an `op` is.
  #countRealOps(instrs) {
    let n = 0;
    for (const ins of instrs) if (ins.op !== undefined) n += 1;
    return n;
  }

  // For each instruction, the factor its weave or fuse rate is multiplied by: 1 for
  // code that runs once per tick, 1/2 for a function called from two places, down to
  // 1/`divisor` in a loop. `density` moves the ones above that towards it.
  // compile() passes streams that state their runs. In one that does not, the loops
  // are found by their backward jumps, and everything else counts as run once.
  #rateFactors(instrs, divisor, density) {
    const inLoop = loopBodyMask(instrs);
    const least = 1 / divisor;
    return instrs.map((ins, i) => {
      const runs = ins.runs ?? (inLoop[i] ? Infinity : 1);
      const own = 1 / Math.min(Math.max(runs, 1), divisor);
      return least + density * (own - least);
    });
  }

  #weavePass(instrs, density) {
    const r = weaveRng(this.layoutSeed);
    // Uniform in [0, 1) from the 32-bit PRNG.
    const uniform = () => (r() >>> 0) / 0x100000000;
    const factor = this.#rateFactors(instrs, LOOP_WEAVE_DIVISOR, density);
    const out = [];
    for (let i = 0; i < instrs.length; i++) {
      const ins = instrs[i];
      // Weave before a real instruction (never between a label and nothing;
      // a `{label}`-only entry just passes through and we may weave before it
      // too — the snippet then precedes the label's target instruction, which
      // is still correct since it is stack-neutral and the label resolves to
      // the snippet's first byte, i.e. the jump runs the inert snippet first).
      if (!ins.noWeave && uniform() < this.weaveRate * factor[i]) {
        for (const d of dummySnippet(r)) out.push(d);
        if (this.report) this.report.weaveSnippets += 1;
      }
      out.push(ins);
    }
    return out;
  }

  // --- Pass -2: constant arithmetic-splitting (M30, multi-level M44-D) ---
  // Even after M27 interns every immediate into the masked constant pool, a
  // value that survives to the pool is still ONE recoverable i32 once the
  // at-rest + pool masks are peeled. This pass makes a seed-chosen subset of
  // immediates computed at runtime instead of stored: rewrite `PUSHI k` into two
  // addends plus a combining op, so neither the code nor the pool holds `k`
  // verbatim — only leaf addends, which carry no obvious meaning.
  //     k == k1 ^ k2   ->  PUSHI k1 ; PUSHI k2 ; BXOR
  //     k == k1 + k2   ->  PUSHI k1 ; PUSHI k2 ; ADD    (wrapping)
  //     k == k1 - k2   ->  PUSHI k1 ; PUSHI k2 ; SUB    (wrapping)
  // Each is i32-exact and stack-neutral (two pushes consumed by one binary op,
  // leaving one value), so it composes with flattening/decoys. It runs BEFORE
  // the M28/M29 op-substitution pass, so the combining op it emits (and the
  // split addends) then flow through that pass too (a split ADD may become
  // NEG;SUB, etc.) for extra layering — all still value-preserving.
  //
  // §4-4 (M44-D) MULTI-LEVEL: each addend may ITSELF be re-split, up to
  // `splitDepth` levels, so `k = (k1 op k2)`, `k1 = (k11 op k12)`, ... — a tree
  // whose LEAVES are the only values interned into the pool (Pass 0). The deeper
  // the tree, the less a constant-propagation pass can fold it back without
  // reconstructing the whole arithmetic. Leak safety is generalized from M30's
  // single level: at every node we reject any addend that equals ANY ANCESTOR
  // value on the path to the root (the original `k` and every intermediate), so
  // no meaningful value ever appears verbatim as a leaf. `noSplit` opts an
  // instruction out; the emitted leaves/combiners are themselves marked noSplit
  // (the recursion already decided their shape) but still flow through Pass -1.
  #splitConstPass(instrs) {
    const r = splitRng(this.layoutSeed);
    const out = [];
    for (const ins of instrs) {
      if (ins.op === "PUSHI" && !ins.noSplit && (r() & 1) === 0) {
        // `ancestors` is the set of values forbidden as a leaf on this path; it
        // starts empty and grows with each node value as we descend.
        const tree = this.#splitValue(ins.i | 0, r, 0, new Set());
        // A genuine split emits >1 instruction (addends + combiner); a value that
        // couldn't be split cleanly comes back as the lone leaf — don't count it.
        if (this.report && tree.length > 1) {
          this.report.constsSplit += 1;
          this.report.splitLeaves += tree.filter((t) => t.op === "PUSHI").length;
        }
        out.push(...tree);
      } else {
        out.push(ins);
      }
    }
    return out;
  }

  // Recursively split one i32 value into an op stream that reconstructs it at
  // runtime. `depth` counts re-splits so far; recursion stops at `splitDepth`.
  // `ancestors` holds every value on the path to the root so a draw can never
  // expose a meaningful ancestor verbatim. Returns a flat {op,...}[] whose net
  // stack effect is +1 (leaves exactly `k` on top). All instructions are marked
  // `noSplit:true` since the tree shape is already decided here.
  #splitValue(k, r, depth, ancestors) {
    k = k | 0;
    const leaf = () => [{ op: "PUSHI", i: k, noSplit: true }];
    if (depth >= this.splitDepth && depth > 0) return leaf(); // depth cap (post first split)
    // At depth 0 we always try to split (the caller already rolled the 1/2 gate);
    // deeper nodes split with probability 1/2 so trees vary in shape.
    if (depth > 0 && (r() & 1) !== 0) return leaf();
    const variant = r() % 3;
    const anc = new Set(ancestors);
    anc.add(k);
    let k1 = 0;
    let k2 = 0;
    let ok = false;
    for (let tries = 0; tries < 6 && !ok; tries++) {
      k1 = r() | 0;
      if (variant === 0)
        k2 = (k ^ k1) | 0; // k = k1 ^ k2
      else if (variant === 1)
        k2 = (k - k1) | 0; // k = k1 + k2
      else k2 = (k1 - k) | 0; // k = k1 - k2
      // reject if either addend equals any ancestor value (would expose it) or
      // the two addends coincide (a degenerate, trivially-foldable split).
      ok = !anc.has(k1) && !anc.has(k2) && k1 !== k2;
    }
    if (!ok) return leaf(); // couldn't find a clean split; keep the literal
    const combiner = variant === 0 ? "BXOR" : variant === 1 ? "ADD" : "SUB";
    return [
      ...this.#splitValue(k1, r, depth + 1, anc),
      ...this.#splitValue(k2, r, depth + 1, anc),
      { op: combiner, noSplit: true },
    ];
  }

  // --- Pass -1: instruction substitution / MBA (M28, M29, M32, M34) ---
  // Obscure WHICH operation runs. Each rewrite is value-identical for every i32
  // under the VM's wrapping arithmetic, stack-neutral (consumes exactly the op's
  // operands, leaves exactly its one result), and purely POSITIONAL (the
  // operands are already on the stack where codegen left them), so it composes
  // with flattening/decoys and the PUSHI->PUSHC interning below, and stays
  // value-preserving even on dispatcher/decoy arithmetic. Seeded by layout_seed
  // so it varies per build and stays reproducible. A `noSubst` marker opts an
  // instruction out.
  //
  // M28 — add/subtract via operand negation: a+b == a-(-b) (NEG;SUB),
  //   a-b == a+(-b) (NEG;ADD). M29 — xor via (a+b)-2*(a&b) using OVER/SWAP.
  //   M32 — multiply via sign cancellation (one MUL kept). M34 — divide/modulo
  //   via sign manipulation / the division definition, preserving the b==0 trap
  //   at the same point (one MOD variant removes the MOD opcode entirely). Every
  //   rewrite is verified exact + trap-preserving over a dense i32 grid incl.
  //   the INT_MIN/-1 edge; see the ROADMAP (M28/M29/M32/M34) for the identities.
  #substPass(instrs) {
    const r = substRng(this.layoutSeed);
    const out = [];
    for (const ins of instrs) out.push(...this.#substOne(ins, r, MBA_MAX_DEPTH));
    return out;
  }

  // M44: expand one instruction via the verified MBA pool (docs/design/
  // mba-hardening.md). With probability 1/2 (per op, as before) and while depth
  // remains, replace a substitutable op with a seed-chosen NON-identity pool
  // rewrite, then recurse into the rewrite's ops so nested rewrites appear
  // (defeating a single simplification pass). Every pool entry is value- and
  // trap-equivalent to the base op over the i32 sample (mba.js verifyPool, the
  // M44 test), so this stays exact and trap-preserving for all i32. Ops with no
  // pool entry, `noSubst`-marked ops, or when the coin/depth says no, pass
  // through unchanged.
  #substOne(ins, r, depth) {
    const variants = MBA_POOL[ins.op];
    // variants[0] is always the identity [op]; a real rewrite needs ≥2 entries.
    if (!variants || variants.length < 2 || ins.noSubst || depth <= 0 || (r() & 1) !== 0) {
      return [ins];
    }
    // Pick a non-identity rewrite (index 1..len-1) by the seeded RNG.
    const choice = 1 + (r() % (variants.length - 1));
    const seq = variants[choice];
    if (this.report) this.report.mbaRewrites += 1;
    const expanded = [];
    for (const op of seq) expanded.push(...this.#substOne({ op }, r, depth - 1));
    return expanded;
  }

  // M45-C: handler-merging emit pass (Loki core 2 — docs/design/
  // handler-semantic-merging.md). Rewrite each PURE-arithmetic binary op into an
  // opaque-keyed FUSE superoperator. Where `op` is one of ADD/SUB/MUL/BAND/BOR/
  // BXOR/SHL/SHR, with a probability that depends on how often it runs, emit
  //   [ opaque-key(idx) ... , FUSE ]
  // which leaves the op's two operands on the stack, pushes a key k with
  // k & 7 == idx, and lets the VM's h_fuse compute the whole 8-entry pool and
  // select pool[idx] == the original op's result. The point is that a static
  // read no longer sees "this instruction is an ADD": every FUSE is the same
  // opcode and the selector is an arithmetic value, not a tag. The VM computes
  // ALL eight semantics (Loki raising semantic depth against program synthesis).
  //
  // Only POOL-equivalent pure ops qualify. DIV/MOD/MULFP/DIVFP are NOT in the
  // FUSE pool (they trap or are composite) and never fold here, matching the §3
  // NO-GO: trapping/side-effecting ops stay their own opcodes.
  //
  // Rate model (M45-E): `fuseRate` for an op that runs once per tick, less for one
  // that runs more often, `fuseRate / FUSE_LOOP_DIVISOR` in a loop (#rateFactors):
  // each FUSE adds ~16 key ops, and in a loop they run on every pass.
  #fusePass(instrs, density) {
    const r = fuseRng(this.layoutSeed);
    const uniform = () => (r() >>> 0) / 0x100000000;
    const factor = this.#rateFactors(instrs, FUSE_LOOP_DIVISOR, density);
    return instrs.flatMap((ins, i) => this.#fuseOne(ins, r, uniform, this.fuseRate * factor[i]));
  }

  // Pool index of an op within h_fuse's fixed order, or undefined if the op is
  // not a FUSE-poolable pure binary op. MUST match the Rust h_fuse / decode.js
  // evalStream / mba.js evalOps pool order exactly.
  static #FUSE_IDX = {
    ADD: 0,
    SUB: 1,
    MUL: 2,
    BAND: 3,
    BOR: 4,
    BXOR: 5,
    SHL: 6,
    SHR: 7,
  };

  // Expand one instruction. A poolable pure binary op becomes an opaque-keyed
  // FUSE with probability `rate`; everything else (and `noFuse`-marked ops) passes
  // through unchanged. The emitted FUSE and key ops are marked `noSubst` so
  // #substPass neither rewrites FUSE (it has no pool entry anyway) nor reshapes
  // the key arithmetic the selector depends on; they are left open to
  // #splitConstPass and #weavePass. `uniform()` draws from the same fuse stream as
  // the key seeds, so the decision stays deterministic per build.
  #fuseOne(ins, r, uniform, rate) {
    const idx = Assembler.#FUSE_IDX[ins.op];
    // Only a bare pure binary op qualifies: poolable, not opted out, coin says yes.
    if (idx === undefined || ins.noFuse || uniform() >= rate) return [ins];
    if (this.report) this.report.fuseEmitted += 1;
    const key = this.#opaqueKeyInstrs(idx, r);
    // Keep what is known about the op being replaced: its source position, so the M36
    // source map still attributes these bytes to the original statement, and how often
    // it runs, which #weavePass needs next.
    const { src, runs } = ins;
    return [...key, { op: "FUSE", noSubst: true }].map((k) => ({ ...k, src, runs }));
  }

  // Build the opaque key: a run of instructions that, given the operand stack
  // [.. a b], pushes exactly one value k with (k & 7) === idx, leaving a and b
  // untouched. The key uses a quadratic-residue identity, not a constant: with a
  // build-time seed s, let r = (s*s) & 7. The only squares mod 8 are {0,1,4}, and
  // for each of those 2*r*r + 6*r ≡ 0 (mod 8), so k = 2*r*r + 6*r + idx always
  // has k & 7 == idx — yet the low three bits depend on s through a genuine
  // squares-mod-8 computation, not a term that is self-evidently a multiple of 8.
  // (A mod-6 attempt only yields 6*s*s + idx, whose idx is exposed because 6*s*s
  // is trivially 0 mod 6; mod 8 = 2^3 is what makes the residue load-bearing.)
  // Emitted as PUSHI immediates so #splitConstPass/#substPass obfuscate them like
  // real constants; each is noSubst (see #fuseOne) but still split/woven.
  #opaqueKeyInstrs(idx, r) {
    // A fresh per-call odd seed from the fuse stream. Value is irrelevant to the
    // result (any s gives k & 7 == idx); varying it per site keeps the key bytes
    // from being identical across FUSE sites in the same module.
    const s = r() | 1 | 0;
    const P = (i) => ({ op: "PUSHI", i: i | 0, noSubst: true });
    const O = (op) => ({ op, noSubst: true });
    // [.. a b] -> compute r=(s*s)&7, then 2*r*r + 6*r + idx; net push of ONE value.
    return [
      P(s), // [a b s]
      O("DUP"), // [a b s s]
      O("MUL"), // [a b s*s]
      P(7), // [a b s*s 7]
      O("BAND"), // [a b r]          r=(s*s)&7
      O("DUP"), // [a b r r]
      O("DUP"), // [a b r r r]
      O("MUL"), // [a b r r*r]
      P(2), // [a b r r*r 2]
      O("MUL"), // [a b r 2*r*r]
      O("SWAP"), // [a b 2*r*r r]
      P(6), // [a b 2*r*r r 6]
      O("MUL"), // [a b 2*r*r 6*r]
      O("ADD"), // [a b 2*r*r+6*r]
      P(idx), // [a b 2*r*r+6*r idx]
      O("ADD"), // [a b k]          k=2*r*r+6*r+idx, k&7==idx
    ];
  }
}

/** Byte size of an instruction including its operand. */
export function instrSize(op) {
  switch (op) {
    case "PUSHI":
      return 1 + 4;
    case "PUSHC":
    case "LOADG":
    case "STOREG":
    case "LOADL":
    case "STOREL":
    case "JMP":
    case "JZ":
    case "JNZ":
      return 1 + 2;
    case "CALL":
      return 1 + 2 + 1 + 1; // addr(u16) + nargs(u8) + nlocals(u8)
    case "EMIT":
      return 1 + 1;
    default:
      return 1;
  }
}

// Bytes of a stream's code region. Labels take none.
function codeSize(instrs) {
  return instrs.reduce((sum, { op }) => (op === undefined ? sum : sum + instrSize(op)), 0);
}

function pushU16(arr, v) {
  // Masking instead would build a module that loads and then reads or writes
  // the wrong slot. The frontend reports every way source can get here.
  if (!Number.isInteger(v) || v < 0 || v > 0xffff) {
    throw new Error(`assembler: ${v} does not fit a u16 field`);
  }
  arr.push(v & 0xff, (v >>> 8) & 0xff);
}

function pushU32(arr, v) {
  arr.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

function pushI32(arr, v) {
  arr.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

// The obfuscation passes each need their own seeded PRNG stream, derived from
// the layout seed but INDEPENDENT of one another and of the VM crypto stream, so
// one pass's decisions don't correlate with another's (or with the opcode
// permutation). They are all the same xorshift32 generator; they differ only in
// how the layout seed is avalanched into the initial state — a distinct XOR
// constant, right-shift amount, and odd multiplier per stream. That per-stream
// avalanche is load-bearing: the constants must stay distinct for the streams to
// stay independent, so this factory takes them as parameters rather than sharing
// one stream. Changing a constant changes that stream's output (and thus the
// build), so they are pinned here.
function makeRng(layoutSeed, xorConst, shift, mulConst) {
  let s = ((layoutSeed >>> 0) ^ xorConst) >>> 0;
  s = (s ^ (s >>> shift)) >>> 0;
  s = Math.imul(s, mulConst) >>> 0;
  s = (s | 1) >>> 0; // never 0 (xorshift fixed point)
  return () => {
    s = (s ^ (s << 13)) >>> 0;
    s = (s ^ (s >>> 17)) >>> 0;
    s = (s ^ (s << 5)) >>> 0;
    return s >>> 0;
  };
}

// Instruction substitution (M28/M29/M32/M34).
const substRng = (layoutSeed) => makeRng(layoutSeed, 0x1b873593, 15, 0x2c1b3c6d);
// Constant arithmetic-splitting (M30).
const splitRng = (layoutSeed) => makeRng(layoutSeed, 0x6b43a9b5, 13, 0x85ebca6b);
// Dummy-op weaving (M33).
const weaveRng = (layoutSeed) => makeRng(layoutSeed, 0x27d4eb2f, 16, 0xc2b2ae35);
// M45-C: the FUSE emit pass's own stream (distinct avalanche constants).
const fuseRng = (layoutSeed) => makeRng(layoutSeed, 0x9e3779b1, 14, 0x7feb352d);

// M38: a boolean mask over `instrs` — true where the instruction is inside a
// loop body. A loop body is the range a BACKWARD jump encloses: a jump
// (JMP/JZ/JNZ) whose target label is defined at an EARLIER index closes a loop
// running from that label's index through the jump's index. Ranges may nest or
// overlap (nested loops, multiple back-edges); the union is marked. Operates on
// the pre-assembly instruction stream (labels still symbolic). It says nothing
// useful about flattened code, where every arm jumps back to the dispatcher: there
// the flattener states how often an instruction runs. Exported for the straight-line
// generator, and for direct testing.
export function loopBodyMask(instrs) {
  // Index at which each label is DEFINED.
  const labelIndex = new Map();
  for (let i = 0; i < instrs.length; i++) {
    const ins = instrs[i];
    if (ins.label !== undefined && ins.op === undefined) labelIndex.set(ins.label, i);
  }
  const mask = new Array(instrs.length).fill(false);
  for (let i = 0; i < instrs.length; i++) {
    const ins = instrs[i];
    if (ins.op === "JMP" || ins.op === "JZ" || ins.op === "JNZ") {
      const t = labelIndex.get(ins.label);
      // A backward (or self) target => this jump closes a loop body [t, i].
      if (t !== undefined && t <= i) {
        for (let j = t; j <= i; j++) mask[j] = true;
      }
    }
  }
  return mask;
}

// One self-contained, net-zero, trap-free dummy snippet (M33). Each pushes only
// values it creates, mangles them with non-trapping ops, and DROPs the result,
// so the operand stack is left EXACTLY as found and nothing below is touched.
// No DIV/MOD (never traps); transient depth grows by at most ~3 slots. Verified
// exact and stack-neutral over i32 edge inputs for arbitrary below-stack
// contents. The ops/operands here are plain instructions, so the later passes
// (M30 split, M28/M29/M32 substitution, M27 interning/masking) obfuscate them
// like real code — the filler does not read as a fixed template.
//
// Every operand is tagged so the weave snippet is self-descriptive to a reader,
// but NOT noWeave/noSplit/noSubst: we WANT the later passes to transform these.
// Exported for direct unit testing (like loopBodyMask): the test asserts every
// variant is net-zero and trap-free for any below-stack contents.
export const NUM_DUMMY_SNIPPETS = 10;
export function dummySnippet(r) {
  const i32 = () => r() | 0;
  switch (r() % NUM_DUMMY_SNIPPETS) {
    case 0: // a ; b ; ADD ; DROP
      return [{ op: "PUSHI", i: i32() }, { op: "PUSHI", i: i32() }, { op: "ADD" }, { op: "DROP" }];
    case 1: // a ; DUP ; MUL ; DROP   (a*a)
      return [{ op: "PUSHI", i: r() % 4096 | 0 }, { op: "DUP" }, { op: "MUL" }, { op: "DROP" }];
    case 2: // a ; b ; BXOR ; c ; BOR ; DROP
      return [
        { op: "PUSHI", i: i32() },
        { op: "PUSHI", i: i32() },
        { op: "BXOR" },
        { op: "PUSHI", i: i32() },
        { op: "BOR" },
        { op: "DROP" },
      ];
    case 3: // a ; NEG ; NEG ; DROP
      return [{ op: "PUSHI", i: i32() }, { op: "NEG" }, { op: "NEG" }, { op: "DROP" }];
    case 4: // a ; b ; SWAP ; SUB ; DROP
      return [
        { op: "PUSHI", i: i32() },
        { op: "PUSHI", i: i32() },
        { op: "SWAP" },
        { op: "SUB" },
        { op: "DROP" },
      ];
    case 5: // a ; b ; OVER ; BAND ; DROP ; DROP   (OVER then drain both extras)
      return [
        { op: "PUSHI", i: i32() },
        { op: "PUSHI", i: i32() },
        { op: "OVER" },
        { op: "BAND" },
        { op: "DROP" },
        { op: "DROP" },
      ];
    // M44-F: deeper / more non-linear net-zero fillers. Each still pushes ONLY
    // its own values and drains them all, so it is net-zero for any below-stack
    // contents and touches nothing already on the stack (the M33 invariant). No
    // DIV/MOD, so trap-free; transient depth stays within a few slots. Verified
    // exact + stack-neutral in the compiler test. A nonlinear filler (a*a*a,
    // a*a-a, a mixed OVER/MUL/BXOR term) is harder to tell from live arithmetic
    // than a lone add/xor, so disassembly reads even less as all-live code.
    case 6: // a ; a ; a ; MUL ; MUL ; DROP   (a^3)
      return [
        { op: "PUSHI", i: r() % 4096 | 0 },
        { op: "PUSHI", i: r() % 4096 | 0 },
        { op: "PUSHI", i: r() % 4096 | 0 },
        { op: "MUL" },
        { op: "MUL" },
        { op: "DROP" },
      ];
    case 7: // a ; DUP ; DUP ; MUL ; SWAP ; SUB ; DROP   (a*a - a)
      return [
        { op: "PUSHI", i: i32() },
        { op: "DUP" },
        { op: "DUP" },
        { op: "MUL" },
        { op: "SWAP" },
        { op: "SUB" },
        { op: "DROP" },
      ];
    case 8: // a ; b ; c ; OVER ; MUL ; BXOR ; SWAP ; DROP ; DROP   (mixed, drain all)
      return [
        { op: "PUSHI", i: i32() },
        { op: "PUSHI", i: i32() },
        { op: "PUSHI", i: i32() },
        { op: "OVER" },
        { op: "MUL" },
        { op: "BXOR" },
        { op: "SWAP" },
        { op: "DROP" },
        { op: "DROP" },
      ];
    default: // a ; NEG ; b ; ADD ; DROP   (two independent literals; net-zero regardless)
      return [
        { op: "PUSHI", i: i32() },
        { op: "NEG" },
        { op: "PUSHI", i: i32() },
        { op: "ADD" },
        { op: "DROP" },
      ];
  }
}
