//! Bytecode-at-rest obfuscation.
//!
//! v0 uses a rolling-XOR keystream seeded from a per-module seed. This is
//! deliberately *not* strong cryptography: its job is to ensure the raw `.b2v`
//! bytes are not readable as opcodes without first reconstructing the keystream
//! derivation — which lives only inside the (wasm-compiled, and later
//! OLLVM-obfuscated) VM. The real protection is the custom VM + instruction set;
//! this layer removes the "just read the bytes" shortcut.
//!
//! The same derivation must be mirrored by the compiler when it *encrypts* a
//! module. Keep `derive_keystream` byte-identical on both sides.

/// Mix constant for the rolling key (splitmix-style step).
const MIX: u32 = 0x9E37_79B9;

/// Split-key schedule (M7-A). Combine the JS-supplied `seed_a` with the
/// wasm-embedded secret `seed_b` into the effective keystream seed. Non-trivial
/// and non-commutative so that neither half alone (in particular the `seed_a`
/// that rides in the JS bundle) is sufficient to derive the key; an attacker
/// must also recover `seed_b` from the (obfuscated) wasm and this schedule.
///
/// MUST stay byte-identical to `keySchedule` in the JS compiler
/// (packages/compiler/src/crypto.js).
#[inline]
pub fn key_schedule(seed_a: u32, seed_b: u32) -> u32 {
    let mut x = seed_a ^ seed_b.rotate_left(16);
    // xorshift32
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    x = x.wrapping_mul(0x9E37_79B1);
    x ^= seed_b;
    x
}

/// Avalanche a 32-bit nonce; returns 0 for nonce 0 so a zero nonce is a no-op
/// (`key_schedule3(a, b, 0) == key_schedule(a, b)`). MUST stay byte-identical
/// to `mixNonce` in the JS compiler (crypto.js).
#[inline]
pub fn mix_nonce(nonce: u32) -> u32 {
    if nonce == 0 {
        return 0;
    }
    let mut n = nonce;
    n ^= n >> 16;
    n = n.wrapping_mul(0x7feb_352d);
    n ^= n >> 15;
    n = n.wrapping_mul(0x846c_a68b);
    n ^= n >> 16;
    n
}

/// Per-session three-part key schedule (M12): fold a runtime `nonce` into the
/// split-key schedule. With `nonce == 0` this equals `key_schedule(seed_a,
/// seed_b)` exactly, keeping existing modules and the default path unchanged.
/// A nonzero nonce changes the effective key, so a module intended for one
/// session's nonce fails to decrypt (and then fails the digest) under another.
/// MUST stay byte-identical to `keySchedule3` in the JS compiler (crypto.js).
#[inline]
pub fn key_schedule3(seed_a: u32, seed_b: u32, nonce: u32) -> u32 {
    key_schedule(seed_a, seed_b) ^ mix_nonce(nonce)
}

/// Produce `len` keystream bytes from a 32-bit seed.
///
/// The stream is a cheap PRNG (xorshift + rotate) rather than a repeating key,
/// so there is no fixed-length period to spot in the ciphertext. Exposed for
/// tooling/tests that need the raw stream; the VM itself uses `xor_in_place`.
#[allow(dead_code)]
pub fn keystream(seed: u32, len: usize, out: &mut [u8]) {
    debug_assert!(out.len() >= len);
    let mut state = seed ^ MIX;
    for b in out.iter_mut().take(len) {
        // xorshift32
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        // fold to a byte from the high bits (avoids weak low-bit structure)
        *b = (state.rotate_left(11) >> 24) as u8;
    }
}

/// Decrypt `buf` in place using the keystream derived from `seed`.
/// XOR is symmetric, so the compiler uses the same call to encrypt.
pub fn xor_in_place(seed: u32, buf: &mut [u8]) {
    let mut state = seed ^ MIX;
    for b in buf.iter_mut() {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        *b ^= (state.rotate_left(11) >> 24) as u8;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let seed = 0xDEAD_BEEF;
        let original: Vec<u8> = (0..137).map(|i| (i * 7 + 3) as u8).collect();
        let mut buf = original.clone();
        xor_in_place(seed, &mut buf);
        assert_ne!(buf, original, "ciphertext must differ from plaintext");
        xor_in_place(seed, &mut buf);
        assert_eq!(buf, original, "xor must be its own inverse");
    }

    #[test]
    fn key_schedule_is_deterministic_and_mixes_both_halves() {
        // Deterministic.
        assert_eq!(key_schedule(1, 2), key_schedule(1, 2));
        // seed_b actually participates: changing it changes the key.
        assert_ne!(key_schedule(1, 2), key_schedule(1, 3));
        // seed_a actually participates.
        assert_ne!(key_schedule(1, 2), key_schedule(4, 2));
        // Non-commutative (order of the halves matters).
        assert_ne!(key_schedule(1, 2), key_schedule(2, 1));
    }

    #[test]
    fn nonce_zero_is_identity_and_nonzero_rotates() {
        // nonce 0 == plain split-key schedule (backward compatible).
        assert_eq!(key_schedule3(0x1234, 0x5678, 0), key_schedule(0x1234, 0x5678));
        assert_eq!(mix_nonce(0), 0);
        // A nonzero nonce changes the effective key.
        assert_ne!(key_schedule3(0x1234, 0x5678, 1), key_schedule(0x1234, 0x5678));
        // Different nonces give different keys (so a session can't replay).
        assert_ne!(key_schedule3(0x1234, 0x5678, 1), key_schedule3(0x1234, 0x5678, 2));
        // Deterministic.
        assert_eq!(key_schedule3(1, 2, 3), key_schedule3(1, 2, 3));
    }

    #[test]
    fn mix_nonce_known_vector_mirrors_js() {
        // Asserted on the JS side too; proves mix_nonce is byte-identical.
        assert_eq!(mix_nonce(0x0000_0001), 0x6889_90C0);
    }

    #[test]
    fn key_schedule_known_vector_mirrors_js() {
        // This exact value is asserted on the JS side too (crypto.js test), so
        // the two key schedules are proven byte-identical. If you change the
        // schedule, update both.
        assert_eq!(key_schedule(0x1234_5678, 0x9E3B_7A15), 0xED53_E512);
    }

    #[test]
    fn keystream_matches_xor() {
        let seed = 12345;
        let mut ks = vec![0u8; 64];
        keystream(seed, 64, &mut ks);
        let mut data = vec![0u8; 64];
        xor_in_place(seed, &mut data); // xor against zeros == keystream
        assert_eq!(ks, data);
    }
}
