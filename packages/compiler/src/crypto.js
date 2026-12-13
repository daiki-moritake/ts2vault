// Mirror of crates/ts2vault-vm/src/crypto.rs — MUST stay byte-identical so the
// VM can decrypt what the compiler encrypts. See that file for rationale.
//
// All arithmetic is forced through Uint32 (via >>> 0 and Math.imul-free shifts)
// to match Rust's wrapping u32 semantics exactly.

const MIX = 0x9e3779b9;

// Split-key secret default (M7-A). MUST equal DEFAULT_KEY_B in the VM's build.rs
// (crates/ts2vault-vm/build.rs). A release injects a per-release value via the
// TS2VAULT_KEY_B env var on both sides; this default keeps ordinary builds and
// tests reproducible.
export const DEFAULT_KEY_B = 0x9e3b7a15;

/**
 * Split-key schedule (M7-A): combine the JS-supplied `seedA` with the
 * wasm-embedded secret `seedB` into the effective keystream seed. MUST stay
 * byte-identical to `key_schedule` in the VM (crates/ts2vault-vm/src/crypto.rs).
 * Non-commutative so neither half alone derives the key.
 * @param {number} seedA  unsigned 32-bit (the seed that rides in the bundle)
 * @param {number} seedB  unsigned 32-bit (embedded in the wasm)
 * @returns {number} unsigned 32-bit effective keystream seed
 */
export function keySchedule(seedA, seedB) {
  const a = seedA >>> 0;
  const b = seedB >>> 0;
  const bRot = ((b << 16) | (b >>> 16)) >>> 0; // rotate_left(16)
  let x = (a ^ bRot) >>> 0;
  x = (x ^ (x << 13)) >>> 0;
  x = (x ^ (x >>> 17)) >>> 0;
  x = (x ^ (x << 5)) >>> 0;
  x = Math.imul(x, 0x9e3779b1) >>> 0;
  x = (x ^ b) >>> 0;
  return x >>> 0;
}

/**
 * Avalanche a 32-bit nonce, returning 0 for nonce 0 (so that a zero nonce is a
 * no-op and `keySchedule3(a, b, 0) === keySchedule(a, b)`). MUST stay
 * byte-identical to `mix_nonce` in the VM (crypto.rs).
 * @param {number} nonce unsigned 32-bit
 * @returns {number} unsigned 32-bit
 */
export function mixNonce(nonce) {
  let n = nonce >>> 0;
  if (n === 0) return 0;
  // xorshift-multiply avalanche
  n = (n ^ (n >>> 16)) >>> 0;
  n = Math.imul(n, 0x7feb352d) >>> 0;
  n = (n ^ (n >>> 15)) >>> 0;
  n = Math.imul(n, 0x846ca68b) >>> 0;
  n = (n ^ (n >>> 16)) >>> 0;
  return n >>> 0;
}

/**
 * Per-session three-part key schedule (M12): fold a runtime `nonce` into the
 * split-key schedule. With `nonce === 0` this is exactly `keySchedule(seedA,
 * seedB)`, so existing modules and the dev/default path are unchanged. A
 * nonzero nonce changes the effective key, so a module decrypted for one
 * session cannot be loaded by a VM given a different nonce (replay resistance,
 * when the host derives the nonce from a per-session server token). MUST stay
 * byte-identical to `key_schedule3` in the VM (crypto.rs).
 * @param {number} seedA  unsigned 32-bit
 * @param {number} seedB  unsigned 32-bit
 * @param {number} nonce  unsigned 32-bit (0 = no rotation)
 * @returns {number} unsigned 32-bit effective keystream seed
 */
export function keySchedule3(seedA, seedB, nonce) {
  return (keySchedule(seedA, seedB) ^ mixNonce(nonce)) >>> 0;
}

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
