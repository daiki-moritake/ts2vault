// Shared i32 string/byte hash (FNV-1a + triple32 finalizer).
//
// Purpose (design: docs/design/hash-reduction.md): reduce a secret string to a
// single i32 so an equality test `hash(input) === constant` keeps no plaintext
// string in the bundle or in VM memory. The compiler folds a literal's hash at
// build time (only the i32 constant reaches the bytecode); a runtime input is
// hashed by the same function lowered to the VM's existing MUL/XOR/SHR ops.
//
// Like i32.js, this module owns ONLY the arithmetic and MUST match the VM's
// exact i32 semantics bit-for-bit, because the same hash runs in two places that
// have to agree: this JS (compile-time folding + the reference interpreter) and
// the VM (the lowered instruction sequence). The three rules that guarantee
// agreement (docs/design/hash-reduction.md §3):
//
//   1. Every multiply is Math.imul — the VM's MUL is wrapping_mul (vm.rs) and
//      i32.js folds MUL with Math.imul, so a plain `*` (53-bit float precision)
//      would diverge from both. Math.imul is the low-32-bit signed product.
//   2. Every right shift feeding an XOR is logical `>>>` (zero-fill). Arithmetic
//      `>>` fills the sign on negatives and breaks the mixer's constant design.
//   3. Constants are the same bit pattern including the sign bit (0xed5ad4bb is
//      negative as i32); never `>>> 0` into a positive decimal mid-stream.
//
// The body is FNV-1a/32 (the one natural structure that consumes a byte stream),
// and the MANDATORY finalizer is Hash Prospector's triple32 — FNV-1a alone has
// catastrophic low-bit avalanche (its lowest bit is just an XOR of input low
// bits), so a strong bit mixer must always follow. triple32 is multiply-3 +
// shift + XOR only, bias ~0.0209 (near the theoretical limit, better than
// MurmurHash3's finalizer).
//
// PER-BUILD KEYING (M43-B). The finalizer can be *keyed* by a per-build seed so
// that the SAME secret hashes to a DIFFERENT i32 in every build. This does NOT
// raise the attacker's per-guess brute-force unit cost (that is impossible on a
// client-only i32 VM — see docs/design/hash-reduction.md §6): an attacker who
// extracts one build's finalizer constants can still compute hash_k(guess)
// cheaply for THAT build. What it breaks is CROSS-BUILD analysis reuse — the
// well-known triple32 constants are no longer a fixed tell, and a value/table of
// hash→preimage learned from one bundle does not transfer to another. It is a
// diversity (identification-cost) measure, explicitly not a cryptographic one.
//
// The keyed finalizer WRAPS triple32 without touching its Hash-Prospector-tuned
// core, so avalanche quality is preserved (verified: per-bit bias stays on par
// with the unkeyed finalizer across keys):
//
//     keyed(x; K0, M, K1) = ( triple32(x ^ K0) * M ) ^ K1,   M forced ODD.
//
// Every step is a bijection over i32 (XOR by a constant, odd multiply mod 2^32,
// XOR by a constant), so the keyed finalizer stays collision-free exactly as the
// bare triple32 is — essential for a sound equality check. The identity key
// (seed === 0) is EXACTLY the original triple32 (M=1, K0=K1=0 short-circuit), so
// the default/dev path, the golden tests, and any build that passes no seed are
// bit-for-bit unchanged. This mirrors the crypto.js keySchedule3 nonce===0
// convention: keying is purely additive.
//
// Because the key is a build-time value, the compile-time fold (hashString) and
// the runtime unroll (frontend-ts.js hashCall, which lowers the keyed multiply
// constants to PUSHC+MUL) and the reference interpreter all read the SAME key
// for a build, so `hash(input) === hash("literal")` still matches within a build
// and only the per-build *constants* differ. No new opcode: the keyed shell is
// one extra XOR/MUL/XOR, all ops the VM already has.

// FNV-1a/32 parameters (RFC 9923).
const FNV_OFFSET_BASIS = 0x811c9dc5 | 0;
const FNV_PRIME = 0x01000193;

// Derive the three finalizer subkeys (K0, M, K1) from a 32-bit build seed.
// `M` is forced ODD so the multiply is invertible mod 2^32 (keeps the finalizer
// bijective). Uses a splitmix32-style expansion so the three subkeys are well
// separated from the seed and from each other. seed === 0 is the identity
// sentinel handled by the callers (never reaches here).
export function finalizerKey(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
    z = (z ^ (z >>> 15)) >>> 0;
    return z;
  };
  const K0 = next() | 0;
  const M = next() | 1 | 0; // force odd => invertible multiply
  const K1 = next() | 0;
  return { K0, M, K1 };
}

// triple32 (Hash Prospector): the strong finalizer. Constants and shifts are
// fixed — do not "tidy" them; the avalanche quality depends on these exact values.
//
// `key` (optional) is a { K0, M, K1 } from finalizerKey(seed) that wraps the
// core without disturbing it (input/output whitening + an odd multiply). Omit it
// (or pass a key with seed 0, i.e. none) for the original, unkeyed finalizer.
export function triple32(x, key) {
  x |= 0;
  if (key) x = (x ^ key.K0) | 0; // keyed input whitening (bijective)
  x = (x ^ (x >>> 17)) | 0;
  x = Math.imul(x, 0xed5ad4bb);
  x = (x ^ (x >>> 11)) | 0;
  x = Math.imul(x, 0xac4c1b51);
  x = (x ^ (x >>> 15)) | 0;
  x = Math.imul(x, 0x31848bab);
  x = (x ^ (x >>> 14)) | 0;
  if (key) {
    x = Math.imul(x, key.M); // odd multiply (bijective diffusion)
    x = (x ^ key.K1) | 0; // keyed output whitening (bijective)
  }
  return x;
}

// Hash a byte sequence (each element is coerced to 0..255) to an i32.
// Returns a SIGNED i32 (the VM's native representation), so an equality compare
// against a folded constant uses the VM's signed EQ directly. Callers that want
// the unsigned form for display use `>>> 0`.
//
// `key` (optional) keys the finalizer per build (see finalizerKey/triple32);
// omit it for the unkeyed hash (identical to every prior build).
export function hashBytes(bytes, key) {
  let h = FNV_OFFSET_BASIS;
  for (let i = 0; i < bytes.length; i++) {
    h = (h ^ (bytes[i] & 0xff)) | 0;
    h = Math.imul(h, FNV_PRIME);
  }
  return triple32(h, key);
}

// Encode a JS string to the byte sequence the hash consumes. The encoding is
// part of the contract: the compiler, the reference interpreter, and the lowered
// VM sequence must all use THIS encoding or their hashes diverge.
//
// UTF-8 is the canonical encoding. For the common case (ASCII identifiers and
// answer keys) it coincides with "one byte per char = code & 0xff", but it is
// defined for the whole BMP + surrogate pairs so a non-ASCII secret still hashes
// consistently. `.ts2` char codes come from JS `charCodeAt` (UTF-16 code units),
// so we decode surrogate pairs here to encode the astral code point as 4 bytes,
// matching how a runtime input of the same code units would be encoded.
export function utf8Bytes(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    // Combine a high+low surrogate pair into a single code point.
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (c < 0x80) {
      out.push(c);
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c < 0x10000) {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    } else {
      out.push(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 0x3f),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f),
      );
    }
  }
  return out;
}

// Convenience: hash a JS string literal (compile-time folding path).
// `key` (optional) keys the finalizer per build (see finalizerKey).
export function hashString(str, key) {
  return hashBytes(utf8Bytes(str), key);
}
