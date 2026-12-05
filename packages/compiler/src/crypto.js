// Mirror of crates/ts2vault-vm/src/crypto.rs — MUST stay byte-identical so the
// VM can decrypt what the compiler encrypts. See that file for rationale.
//
// All arithmetic is forced through Uint32 (via >>> 0 and Math.imul-free shifts)
// to match Rust's wrapping u32 semantics exactly.

const MIX = 0x9e3779b9;

/**
 * XOR `buf` (Uint8Array) in place with the keystream derived from `seed`.
 * Symmetric: same call encrypts and decrypts.
 * @param {number} seed  unsigned 32-bit
 * @param {Uint8Array} buf
 */
export function xorInPlace(seed, buf) {
  let state = (seed ^ MIX) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    // xorshift32, matching Rust exactly with >>> 0 after each step
    state = (state ^ (state << 13)) >>> 0;
    state = (state ^ (state >>> 17)) >>> 0;
    state = (state ^ (state << 5)) >>> 0;
    // rotate_left(11) then take high byte (>> 24)
    const rot = (((state << 11) | (state >>> 21)) >>> 0);
    const kb = (rot >>> 24) & 0xff;
    buf[i] = (buf[i] ^ kb) & 0xff;
  }
}
