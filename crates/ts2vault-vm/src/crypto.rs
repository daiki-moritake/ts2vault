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
    fn keystream_matches_xor() {
        let seed = 12345;
        let mut ks = vec![0u8; 64];
        keystream(seed, 64, &mut ks);
        let mut data = vec![0u8; 64];
        xor_in_place(seed, &mut data); // xor against zeros == keystream
        assert_eq!(ks, data);
    }
}
