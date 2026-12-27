// Shared test helper: decode a plaintext ts2vault module (header + masked const
// pool + code) back into logical ops and the unmasked constant pool, under a
// given layout seed. Several obfuscation tests (M29/M30/M32/M33/M34) assert on
// the physical byte stream; this consolidates the decode scaffold they used to
// copy-paste. Test-only — the shipped runtime never decodes like this.

import { OP, deriveLayout } from "../src/opcodes.js";
import { constMaskSeedFrom, constWord } from "../src/crypto.js";

const NAME_BY_SLOT = (() => {
  const names = Object.keys(OP);
  return (slot) => names.find((n) => OP[n] === slot);
})();

// Bytes of operand each opcode carries (0 for operand-less ops). Mirrors the
// assembler's instrSize minus the 1-byte opcode. PUSHI appears for completeness
// though the assembler interns every PUSHI into PUSHC (M27) before emission.
const OPERAND_BYTES = {
  PUSHI: 4,
  PUSHC: 2,
  LOADG: 2,
  STOREG: 2,
  LOADL: 2,
  STOREL: 2,
  JMP: 2,
  JZ: 2,
  JNZ: 2,
  CALL: 4,
  EMIT: 1,
};

/**
 * Decode a plaintext module into its op stream and unmasked constant pool.
 * @param {Uint8Array|number[]} plaintext  the assembled (pre-encryption) bytes
 * @param {number} layoutSeed  the build's layout seed (for the opcode layout +
 *   the M27 const-pool mask)
 * @returns {{ ops: string[], stream: Array<{name:string, operand:number|null}>,
 *            pool: number[] }}
 *   `ops` is the op-name sequence; `stream` pairs each op with its decoded
 *   operand (u16 or i32, else null); `pool` is the unmasked i32 constant pool.
 */
export function decodeModule(plaintext, layoutSeed) {
  const { phys } = deriveLayout(layoutSeed);
  const byteToSlot = new Map();
  for (let slot = 0; slot < phys.length; slot++) byteToSlot.set(phys[slot], slot);

  const numConsts = plaintext[8] | (plaintext[9] << 8);
  const maskSeed = constMaskSeedFrom(layoutSeed);
  const pool = [];
  for (let i = 0; i < numConsts; i++) {
    const off = 18 + i * 4;
    const stored =
      (plaintext[off] |
        (plaintext[off + 1] << 8) |
        (plaintext[off + 2] << 16) |
        (plaintext[off + 3] << 24)) >>>
      0;
    pool.push((stored ^ constWord(maskSeed, i)) | 0);
  }

  let pc = 18 + numConsts * 4;
  const stream = [];
  while (pc < plaintext.length) {
    const name = NAME_BY_SLOT(byteToSlot.get(plaintext[pc]));
    const sz = OPERAND_BYTES[name] || 0;
    let operand = null;
    if (sz === 2) operand = plaintext[pc + 1] | (plaintext[pc + 2] << 8);
    else if (sz === 4)
      operand =
        plaintext[pc + 1] |
        (plaintext[pc + 2] << 8) |
        (plaintext[pc + 3] << 16) |
        (plaintext[pc + 4] << 24) |
        0;
    stream.push({ name, operand });
    pc += 1 + sz;
  }
  return { ops: stream.map((s) => s.name), stream, pool };
}

/**
 * Evaluate a decoded `stream` on a tiny i32 stack, enough to reconstruct the
 * value a simple test program stores to g0. Covers every op the obfuscation
 * passes can emit (PUSHC/PUSHI/ADD/SUB/MUL/BXOR/BAND/BOR/SHL/SHR/USHR/NEG/DUP/
 * DROP/OVER/SWAP/FUSE), the built-ins' own ops, plus STOREG (returns the stored
 * value) and HALT.
 * i32-wrapping, MUL via imul, shifts mask the count to 5 bits (b & 31).
 * @returns the value stored by the first STOREG, else top-of-stack, else undefined.
 */
export function evalStream(stream, pool) {
  const st = [];
  for (const { name, operand } of stream) {
    switch (name) {
      case "PUSHC":
        st.push(pool[operand] | 0);
        break;
      case "PUSHI":
        st.push(operand | 0);
        break;
      case "ADD": {
        const b = st.pop(),
          a = st.pop();
        st.push((a + b) | 0);
        break;
      }
      case "SUB": {
        const b = st.pop(),
          a = st.pop();
        st.push((a - b) | 0);
        break;
      }
      case "MUL": {
        const b = st.pop(),
          a = st.pop();
        st.push(Math.imul(a, b));
        break;
      }
      case "BXOR": {
        const b = st.pop(),
          a = st.pop();
        st.push((a ^ b) | 0);
        break;
      }
      case "BAND": {
        const b = st.pop(),
          a = st.pop();
        st.push((a & b) | 0);
        break;
      }
      case "BOR": {
        const b = st.pop(),
          a = st.pop();
        st.push(a | b | 0);
        break;
      }
      case "SHL": {
        const b = st.pop(),
          a = st.pop();
        st.push((a << (b & 31)) | 0);
        break;
      }
      case "SHR": {
        const b = st.pop(),
          a = st.pop();
        st.push(a >> (b & 31)); // arithmetic / sign-preserving
        break;
      }
      case "USHR": {
        const b = st.pop(),
          a = st.pop();
        st.push((a >>> (b & 31)) | 0); // logical / zero-fill
        break;
      }
      case "NEG": {
        const a = st.pop();
        st.push(-a | 0);
        break;
      }
      case "DIV": {
        const b = st.pop(),
          a = st.pop();
        // Wrapping i32 division (vm.rs h_div): INT_MIN/-1 wraps to INT_MIN.
        st.push(a === -2147483648 && b === -1 ? -2147483648 : (a / b) | 0);
        break;
      }
      case "MOD": {
        const b = st.pop(),
          a = st.pop();
        st.push(a === -2147483648 && b === -1 ? 0 : a % b | 0);
        break;
      }
      case "DUP":
        st.push(st[st.length - 1] | 0);
        break;
      case "DROP":
        st.pop();
        break;
      case "OVER":
        st.push(st[st.length - 2] | 0);
        break;
      case "SWAP": {
        const n = st.length;
        const t = st[n - 1];
        st[n - 1] = st[n - 2];
        st[n - 2] = t;
        break;
      }
      case "FUSE": {
        // Handler semantic merging (M45-B/M45-C). Mirrors the VM's h_fuse
        // bit-for-bit: pop k, b, a; compute the whole 8-entry pure-arithmetic pool
        // (0=ADD 1=SUB 2=MUL 3=BAND 4=BOR 5=BXOR 6=SHL 7=SHR, fixed order); push
        // select(k) where idx = k & 7. The shifts mask the count to 5 bits like
        // SHL/SHR. Pure + total, so the unselected semantics change nothing.
        const k = st.pop() | 0;
        const bb = st.pop() | 0;
        const aa = st.pop() | 0;
        const sh = bb & 31;
        const pool = [
          (aa + bb) | 0,
          (aa - bb) | 0,
          Math.imul(aa, bb),
          (aa & bb) | 0,
          aa | bb | 0,
          (aa ^ bb) | 0,
          (aa << sh) | 0,
          aa >> sh,
        ];
        st.push(pool[k & 7]);
        break;
      }
      case "ISQRT": {
        // Integer square root (M47). Mirrors the VM's h_isqrt bit-for-bit:
        // floor(sqrt(x)) on the u32 magnitude (0 when x < 0, via a sign mask),
        // branch-free restoring method over 16 rounds. Total, never traps.
        const x = st.pop() | 0;
        const mask = (x >> 31) >>> 0; // all-ones if negative, else 0
        let n = ((x >>> 0) & ~mask) >>> 0; // 0 when x < 0
        let res = 0 >>> 0;
        let rem = n >>> 0;
        let bit = (1 << 30) >>> 0;
        while (bit !== 0) {
          const t = (res + bit) >>> 0;
          const negGe = rem >= t ? 0xffffffff : 0; // ge.wrapping_neg()
          rem = (rem - ((t & negGe) >>> 0)) >>> 0;
          res = ((res >>> 1) + ((bit & negGe) >>> 0)) >>> 0;
          bit = bit >>> 2;
        }
        st.push(res | 0);
        break;
      }
      case "MULDIV": {
        // round_m(a * b / d) with an exact product (M84, vm.rs h_muldiv), written as one
        // floor division for every mode. A zero divisor traps, which this cannot show.
        const m = st.pop() & 3;
        let d = BigInt(st.pop());
        let p = BigInt(st.pop()) * BigInt(st.pop());
        if (d < 0n) [p, d] = [-p, -d];
        const floor = (n, q) => (n - (((n % q) + q) % q)) / q;
        const q = [p < 0n ? -floor(-p, d) : floor(p, d), floor(p, d), -floor(-p, d)][m];
        st.push(Number(BigInt.asIntN(32, q ?? floor(2n * p + d, 2n * d))));
        break;
      }
      case "STOREG":
        return st.pop() | 0;
      case "HALT":
        break;
      default:
        break;
    }
  }
  return st.length ? st[st.length - 1] | 0 : undefined;
}

/**
 * True if `want` (a sequence of op names) appears as a contiguous window in `ops`.
 */
export function hasWindow(ops, want) {
  for (let k = 0; k + want.length <= ops.length; k++) {
    if (want.every((w, j) => ops[k + j] === w)) return true;
  }
  return false;
}
