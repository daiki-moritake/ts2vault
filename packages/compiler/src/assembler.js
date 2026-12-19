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
    // --- Pass -3: dummy-op weaving (M33) ---
    // Insert, at a seed-chosen subset of instruction boundaries, a short
    // sequence of real opcodes that computes nothing the program uses: it
    // pushes its own operands, mangles them, and DROPs the result, leaving the
    // operand stack EXACTLY as it found it (net zero). Because the snippet
    // touches only values it pushed itself — never anything already on the
    // stack — it is safe at every boundary regardless of the surrounding stack
    // depth or contents, including right after a label (a jump landing there
    // runs the harmless snippet, then the real instruction). It uses no
    // DIV/MOD (so it can never trap) and grows the stack only transiently by a
    // few slots, well clear of STACK_CAP.
    //
    // Purpose: thicken the instruction stream with plausible-looking but inert
    // computation so a disassembly no longer reads as tight, all-live code —
    // an analyst must prove each woven run dead (its result is DROPped and
    // feeds nothing) rather than trust that every instruction matters. This
    // runs FIRST, before the data/op-substitution passes below, so the dummy
    // operands get interned+masked (M27) and split (M30), and the dummy
    // arithmetic itself gets MBA-substituted (M28/M29/M32) — the filler is
    // therefore obfuscated like real code and does not stand out as a fixed
    // template. Seeded by layout_seed (distinct avalanche via weaveRng) so it
    // varies per build and stays reproducible. Each snippet is a self-contained
    // net-zero sequence (verified exact and trap-free over i32 edge inputs); it
    // never spans a label, so label offsets stay well-defined.
    //
    // We deliberately do NOT entangle the existing top-of-stack value (an
    // "x -> x+k-k" identity would be harder to prove dead) because the
    // assembler does not model stack depth, so an identity-on-top could
    // underflow at a boundary where the stack is empty. Net-zero snippets carry
    // no such precondition. (Top-value entanglement is a future candidate,
    // gated on a stack-depth model.)
    if (this.weaveEnabled) {
      const r = weaveRng(this.layoutSeed);
      // Uniform in [0, 1) from the 32-bit PRNG, compared against weaveRate.
      const chance = () => (r() >>> 0) / 0x100000000 < this.weaveRate;
      const out = [];
      for (const ins of instrs) {
        // Weave before a real instruction (never between a label and nothing;
        // a `{label}`-only entry just passes through and we may weave before it
        // too — the snippet then precedes the label's target instruction, which
        // is still correct since it is stack-neutral and the label resolves to
        // the snippet's first byte, i.e. the jump runs the inert snippet first).
        if (!ins.noWeave && chance()) {
          for (const d of dummySnippet(r)) out.push(d);
        }
        out.push(ins);
      }
      instrs = out;
    }

    // --- Pass -2: constant arithmetic-splitting (M30) ---
    // Even after M27 interns every immediate into the masked constant pool, a
    // value that survives to the pool is still ONE recoverable i32 once the
    // at-rest + pool masks are peeled. This pass makes a seed-chosen subset of
    // immediates computed at runtime instead of stored: rewrite `PUSHI k` into
    // two addends plus a combining op, so neither the code nor the pool holds
    // `k` verbatim — only `k1` and `k2`, which carry no obvious meaning.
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
    {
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
            if (variant === 0) k2 = (k ^ k1) | 0; // k = k1 ^ k2
            else if (variant === 1) k2 = (k - k1) | 0; // k = k1 + k2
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
      instrs = out;
    }

    // --- Pass -1: instruction substitution / MBA (M28, M29) ---
    // Obscure WHICH operation runs. Each rewrite is value-identical for every
    // i32 under the VM's wrapping arithmetic, stack-neutral (consumes exactly the
    // op's operands, leaves exactly its one result), and purely POSITIONAL (the
    // operands are already on the stack where codegen left them), so it composes
    // with flattening/decoys and the PUSHI->PUSHC interning below, and stays
    // value-preserving even on dispatcher/decoy arithmetic. Seeded by layout_seed
    // so it varies per build and stays reproducible. A `noSubst` marker opts an
    // instruction out.
    //
    // M28 — add/subtract via operand negation (the opcode no longer reveals
    // add-vs-subtract):
    //     a + b  ==  a - (-b)   ->  NEG ; SUB
    //     a - b  ==  a + (-b)   ->  NEG ; ADD
    //   (NEG negates the top operand `b` in place.)
    //
    // M29 — xor via a mixed boolean-arithmetic identity, using the new OVER/SWAP
    // stack shuffles so each operand is referenced more than once with no temp
    // slot (the reason v6 added OVER/SWAP):
    //     a ^ b  ==  (a + b) - 2*(a & b)
    //   emitted, with `a b` on the stack, as:
    //     OVER OVER  -> a b a b
    //     SWAP       -> a b b a
    //     BAND       -> a b (a&b)
    //     DUP        -> a b (a&b) (a&b)
    //     ADD        -> a b 2*(a&b)
    //     SUB        -> a (b - 2*(a&b))
    //     ADD        -> (a + b - 2*(a&b))  == a ^ b
    //   Exact for every i32 (BAND is bitwise; the adds/subs wrap like the VM).
    //
    // M32 — multiply via sign cancellation. A general `a*b` has no cheap
    // MUL-free MBA (a mul-free exact rewrite needs bit-level decomposition — a
    // bounded DFS over {ADD,SUB,NEG,BAND,BOR,BXOR,DUP,OVER,SWAP} finds none at
    // reasonable depth), so instead we keep one MUL but negate operands so the
    // opcode and its surroundings no longer read as a plain multiply; an analyst
    // must prove the signs cancel. Both forms exact for every i32 (imul wraps,
    // and -INT_MIN == INT_MIN wraps consistently, so (-a)*(-b) == a*b even
    // there). Variant picked per occurrence from the same seed stream:
    //     v0  a*b == (-a) * (-b)   ->  NEG SWAP NEG MUL
    //       a b -> NEG a (-b) -> SWAP (-b) a -> NEG (-b) (-a) -> MUL (-a)*(-b)
    //     v1  a*b == -( a * (-b) ) ->  NEG MUL NEG
    //       a b -> NEG a (-b) -> MUL a*(-b) -> NEG -(a*(-b))
    //
    // M34 — divide/modulo via sign manipulation and the division definition.
    // Like multiply, division has no cheap DIV-free MBA, and every rewrite must
    // preserve BOTH the exact truncated-division result (incl. the INT_MIN/-1
    // wrapping edge) AND the b==0 trap (DivByZero) at the same point. The VM's
    // DIV is truncating (toward zero) and MOD's remainder takes the dividend's
    // sign; both trap when the divisor is 0. The rewrites keep one DIV/MOD and
    // hide its form — each verified exact + trap-preserving over a dense i32 grid:
    //     DIV v0  a/b == a / (-(-b))   ->  NEG NEG DIV   (divisor double-negate)
    //     DIV v1  a/b wrapped behind a trap-faithful MOD recombination:
    //             DUP DUP DUP SWAP MOD MUL SUB DIV  (no bare DIV appears; MOD
    //             forces the same b==0 trap before the DIV, and its result is
    //             arithmetically absorbed so the value stays a/b)
    //     MOD v0  a%b == a % (-b)      ->  NEG MOD   (remainder is divisor-sign
    //             independent under truncated division)
    //     MOD v1  a%b == a - (a/b)*b   ->  OVER OVER DIV MUL SUB   (the division
    //             definition — ELIMINATES the MOD opcode; stream reads DIV;MUL;SUB;
    //             the inner DIV traps iff b==0 exactly as the MOD would)
    {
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
      instrs = out;
    }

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
      ins.op === "PUSHI" ? { op: "PUSHC", c: ins.i | 0 } : ins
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
    const code = [];
    for (const ins of instrs) {
      if (ins.label !== undefined && ins.op === undefined) continue;
      code.push(this.physByte(ins.op));

      switch (ins.op) {
        case "PUSHI": {
          // Unreachable: Pass 0 rewrites every PUSHI into a PUSHC (interned into
          // the masked constant pool) with no opt-out, so no PUSHI survives to
          // emission. Assert rather than silently emit a plaintext immediate —
          // a PUSHI here would mean a new pass started emitting immediates after
          // Pass 0 and bypassed the data-obfuscation layer (M27).
          throw new Error(
            "assembler invariant violated: a PUSHI reached byte emission; Pass 0 must intern every immediate into the constant pool"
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

    return new Uint8Array(out);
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
      return [
        { op: "PUSHI", i: i32() },
        { op: "PUSHI", i: i32() },
        { op: "ADD" },
        { op: "DROP" },
      ];
    case 1: // a ; DUP ; MUL ; DROP   (a*a)
      return [
        { op: "PUSHI", i: (r() % 4096) | 0 },
        { op: "DUP" },
        { op: "MUL" },
        { op: "DROP" },
      ];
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
      return [
        { op: "PUSHI", i: i32() },
        { op: "NEG" },
        { op: "NEG" },
        { op: "DROP" },
      ];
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
