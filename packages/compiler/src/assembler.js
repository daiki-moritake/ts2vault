// Assembler: turns an instruction list into the .b2v byte layout, resolves
// jump labels to absolute code offsets, interns constants, writes the v2 header
// (including the opcode layout_seed), and emits every opcode as its *physical*
// byte under the per-build layout. Produces the plaintext module; encryption is
// a later step.

import { OP, MAGIC, VERSION, deriveLayout, digest } from "./opcodes.js";
import { constMaskSeedFrom, maskConst } from "./crypto.js";

// Default probability of weaving a dummy snippet before an instruction boundary
// (M33). Low by default: enough to break the "every instruction is live"
// assumption across the whole module without multiplying hot-loop step cost.
// A snippet is ~4-6 ops, so at 1/16 a 20-op loop body gains ~1.25 snippets
// (~7 ops) per iteration — noticeable but not a doubling. Tunable per build via
// compile({ weaveRate }).
export const DEFAULT_WEAVE_RATE = 1 / 16;

// M38: inside a LOOP BODY a woven snippet runs once PER ITERATION, so the same
// rate that is cheap module-wide multiplies hot-loop step cost (measured: weave
// adds ~2400-2800 steps/tick to tight loops). We detect loop bodies (the span a
// backward jump closes) in #weavePass and weave there at a divided rate, so the
// "every instruction is live" assumption still holds everywhere — loop bodies
// included — while the per-iteration tax drops ~8x. A loop body is NOT weave-
// free (that would itself be a static tell); it is woven, just sparsely.
export const LOOP_WEAVE_DIVISOR = 8;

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
   * @param {{ weave?: boolean, weaveRate?: number }} [opts]
   *   `weave` (default true): enable M33 dummy-op weaving. Disable it to
   *   assemble a stream containing only its own instructions — used by unit
   *   tests that assert on exact op windows or pool contents and so need each
   *   obfuscation layer isolated. `weaveRate` (default DEFAULT_WEAVE_RATE) is the
   *   probability of weaving a snippet before any one instruction boundary, in
   *   (0, 1); a higher rate obfuscates more but costs more steps per tick,
   *   multiplied inside hot loops.
   */
  constructor(numGlobals, layoutSeed, { weave = true, weaveRate = DEFAULT_WEAVE_RATE } = {}) {
    this.numGlobals = numGlobals >>> 0;
    this.layoutSeed = layoutSeed >>> 0;
    this.layout = deriveLayout(this.layoutSeed);
    this.consts = []; // interned i32 values
    this.weaveEnabled = weave !== false;
    if (!(weaveRate > 0 && weaveRate < 1)) {
      throw new Error(`weaveRate must be in (0, 1), got ${weaveRate}`);
    }
    this.weaveRate = weaveRate;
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

  /** Assemble instructions into a plaintext Uint8Array module. */
  assemble(instrs) {
    // Obfuscation passes run in a fixed order; each is value-/stack-preserving
    // and threads the instruction list. Their full rationale lives on the method
    // definitions below.
    //   Pass -3  dummy-op weaving (M33)                 — #weavePass
    //   Pass -2  constant arithmetic-splitting (M30)    — #splitConstPass
    //   Pass -1  instruction substitution / MBA         — #substPass
    //            (M28 add/sub, M29 xor, M32 mul, M34 div/mod)
    // Order matters: weaving runs first so its filler flows through the split
    // and substitution passes like real code; splitting runs before substitution
    // so the combining op it emits is itself substituted. Interning (Pass 0)
    // then rewrites every surviving PUSHI into a masked PUSHC.
    if (this.weaveEnabled) instrs = this.#weavePass(instrs);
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
    instrs = instrs.map((ins) =>
      ins.op === "PUSHI" ? { op: "PUSHC", c: ins.i | 0, src: ins.src } : ins,
    );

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
    if (codeLen > 0xffff) {
      throw new Error(`code too large for u16 jump targets: ${codeLen} bytes`);
    }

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
  #weavePass(instrs) {
    const r = weaveRng(this.layoutSeed);
    // Uniform in [0, 1) from the 32-bit PRNG.
    const uniform = () => (r() >>> 0) / 0x100000000;
    // M38: mark which instruction indices sit inside a loop body, so we can
    // weave there more sparsely. A loop body is the span a BACKWARD jump closes:
    // from the index of the label it targets, up to (and including) the jump.
    const loopBody = loopBodyMask(instrs);
    const out = [];
    for (let i = 0; i < instrs.length; i++) {
      const ins = instrs[i];
      // Weave before a real instruction (never between a label and nothing;
      // a `{label}`-only entry just passes through and we may weave before it
      // too — the snippet then precedes the label's target instruction, which
      // is still correct since it is stack-neutral and the label resolves to
      // the snippet's first byte, i.e. the jump runs the inert snippet first).
      // M38: inside a loop body the effective rate is divided (still > 0, so a
      // loop body is woven — just sparsely — and carries no "no filler here"
      // tell), because a snippet there costs once per iteration.
      const rate = loopBody[i] ? this.weaveRate / LOOP_WEAVE_DIVISOR : this.weaveRate;
      if (!ins.noWeave && uniform() < rate) {
        for (const d of dummySnippet(r)) out.push(d);
      }
      out.push(ins);
    }
    return out;
  }

  // --- Pass -2: constant arithmetic-splitting (M30) ---
  // Even after M27 interns every immediate into the masked constant pool, a
  // value that survives to the pool is still ONE recoverable i32 once the
  // at-rest + pool masks are peeled. This pass makes a seed-chosen subset of
  // immediates computed at runtime instead of stored: rewrite `PUSHI k` into two
  // addends plus a combining op, so neither the code nor the pool holds `k`
  // verbatim — only `k1` and `k2`, which carry no obvious meaning.
  //     k == k1 ^ k2   ->  PUSHI k1 ; PUSHI k2 ; BXOR
  //     k == k1 + k2   ->  PUSHI k1 ; PUSHI k2 ; ADD    (wrapping)
  //     k == k1 - k2   ->  PUSHI k1 ; PUSHI k2 ; SUB    (wrapping)
  // Each is i32-exact and stack-neutral (two pushes consumed by one binary op,
  // leaving one value), so it composes with flattening/decoys. It runs BEFORE
  // the M28/M29 op-substitution pass, so the combining op it emits (and the
  // split addends) then flow through that pass too (a split ADD may become
  // NEG;SUB, etc.) for extra layering — all still value-preserving. The two
  // `PUSHI k1`/`PUSHI k2` are interned by Pass 0 like any other immediate, so
  // the pool holds k1,k2 rather than k. k1 is drawn from splitRng; we reject
  // degenerate draws that would leave k itself exposed (k2==k or an addend==k).
  // `noSplit` opts an instruction out (e.g. if a later pass needs the literal).
  #splitConstPass(instrs) {
    const r = splitRng(this.layoutSeed);
    const out = [];
    for (const ins of instrs) {
      if (ins.op === "PUSHI" && !ins.noSplit && (r() & 1) === 0) {
        const k = ins.i | 0;
        const variant = r() % 3;
        // pick k1 avoiding a draw that leaves k plainly visible
        let k1 = 0;
        let k2 = 0;
        let ok = false;
        for (let tries = 0; tries < 4 && !ok; tries++) {
          k1 = r() | 0;
          if (variant === 0)
            k2 = (k ^ k1) | 0; // k = k1 ^ k2
          else if (variant === 1)
            k2 = (k - k1) | 0; // k = k1 + k2
          else k2 = (k1 - k) | 0; // k = k1 - k2
          // reject if either addend, or the derived one, equals k verbatim
          ok = k1 !== k && k2 !== k;
        }
        if (!ok) {
          out.push(ins); // couldn't find a clean split; leave it
          continue;
        }
        out.push({ op: "PUSHI", i: k1, noSplit: true });
        out.push({ op: "PUSHI", i: k2, noSplit: true });
        out.push({ op: variant === 0 ? "BXOR" : variant === 1 ? "ADD" : "SUB" });
      } else {
        out.push(ins);
      }
    }
    return out;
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
    for (const ins of instrs) {
      if ((ins.op === "ADD" || ins.op === "SUB") && !ins.noSubst && (r() & 1) === 0) {
        out.push({ op: "NEG" });
        out.push({ op: ins.op === "ADD" ? "SUB" : "ADD" });
      } else if (ins.op === "BXOR" && !ins.noSubst && (r() & 1) === 0) {
        out.push({ op: "OVER" });
        out.push({ op: "OVER" });
        out.push({ op: "SWAP" });
        out.push({ op: "BAND" });
        out.push({ op: "DUP" });
        out.push({ op: "ADD" });
        out.push({ op: "SUB" });
        out.push({ op: "ADD" });
      } else if (ins.op === "MUL" && !ins.noSubst && (r() & 1) === 0) {
        if ((r() & 1) === 0) {
          // v0: (-a)*(-b)
          out.push({ op: "NEG" });
          out.push({ op: "SWAP" });
          out.push({ op: "NEG" });
          out.push({ op: "MUL" });
        } else {
          // v1: -(a*(-b))
          out.push({ op: "NEG" });
          out.push({ op: "MUL" });
          out.push({ op: "NEG" });
        }
      } else if (ins.op === "DIV" && !ins.noSubst && (r() & 1) === 0) {
        if ((r() & 1) === 0) {
          // v0: a/b == a / (-(-b))  -> NEG NEG DIV. Negating the divisor twice
          // is the i32 identity (-(-b)==b, wrapping consistently even at
          // INT_MIN), so the result and the b==0 trap are preserved exactly;
          // an analyst must prove the two NEGs cancel.
          out.push({ op: "NEG" });
          out.push({ op: "NEG" });
          out.push({ op: "DIV" });
        } else {
          // v1: wrap the division so a bare DIV no longer appears, and force
          // the b==0 trap through a MOD first (same trap, same point):
          //   DUP DUP DUP SWAP MOD MUL SUB DIV
          //   [a b] -> ... -> computes b%b(=0)*b(=0), a-0=a, then a/b, so the
          //   value is exactly a/b and the MOD traps iff b==0 before the DIV.
          //   The MOD/MUL/SUB read as a remainder recombination around the DIV.
          out.push({ op: "DUP" });
          out.push({ op: "DUP" });
          out.push({ op: "DUP" });
          out.push({ op: "SWAP" });
          out.push({ op: "MOD" });
          out.push({ op: "MUL" });
          out.push({ op: "SUB" });
          out.push({ op: "DIV" });
        }
      } else if (ins.op === "MOD" && !ins.noSubst && (r() & 1) === 0) {
        if ((r() & 1) === 0) {
          // v0: a%b == a%(-b) -> NEG MOD. The truncated remainder's value is
          // independent of the divisor's sign, and -b is zero iff b is, so the
          // result and the b==0 trap are preserved exactly.
          out.push({ op: "NEG" });
          out.push({ op: "MOD" });
        } else {
          // v1: a%b == a - (a/b)*b -> OVER OVER DIV MUL SUB. This ELIMINATES the
          // MOD opcode (the division definition for truncated division), so the
          // stream reads as DIV;MUL;SUB with no remainder op at all. The inner
          // DIV traps iff b==0, exactly as the original MOD would. Exact for
          // every i32 incl INT_MIN/-1 (DIV/MUL/SUB all wrap like the VM).
          //   [a b] -> OVER OVER [a b a b] -> DIV [a b (a/b)] -> MUL [a (a/b)*b]
          //         -> SUB [a - (a/b)*b] == a % b
          out.push({ op: "OVER" });
          out.push({ op: "OVER" });
          out.push({ op: "DIV" });
          out.push({ op: "MUL" });
          out.push({ op: "SUB" });
        }
      } else {
        out.push(ins);
      }
    }
    return out;
  }
}

/** Byte size of an instruction including its operand. */
function instrSize(op) {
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

function pushU16(arr, v) {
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

// M38: a boolean mask over `instrs` — true where the instruction is inside a
// loop body. A loop body is the range a BACKWARD jump encloses: a jump
// (JMP/JZ/JNZ) whose target label is defined at an EARLIER index closes a loop
// running from that label's index through the jump's index. Ranges may nest or
// overlap (nested loops, multiple back-edges); the union is marked. Operates on
// the pre-assembly instruction stream (labels still symbolic), so it is the same
// for straight-line and flattened code — a flattened dispatcher's loop is still
// a backward goto to an earlier arm. Exported for direct testing; #weavePass
// uses it to weave loop bodies more sparsely.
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
function dummySnippet(r) {
  const i32 = () => r() | 0;
  switch (r() % 6) {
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
    default: // a ; b ; OVER ; BAND ; DROP ; DROP   (OVER then drain both extras)
      return [
        { op: "PUSHI", i: i32() },
        { op: "PUSHI", i: i32() },
        { op: "OVER" },
        { op: "BAND" },
        { op: "DROP" },
        { op: "DROP" },
      ];
  }
}
