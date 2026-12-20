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

// FNV-1a/32 parameters (RFC 9923).
const FNV_OFFSET_BASIS = 0x811c9dc5 | 0;
const FNV_PRIME = 0x01000193;

// triple32 (Hash Prospector): the strong finalizer. Constants and shifts are
// fixed — do not "tidy" them; the avalanche quality depends on these exact values.
export function triple32(x) {
  x |= 0;
  x = (x ^ (x >>> 17)) | 0;
  x = Math.imul(x, 0xed5ad4bb);
  x = (x ^ (x >>> 11)) | 0;
  x = Math.imul(x, 0xac4c1b51);
  x = (x ^ (x >>> 15)) | 0;
  x = Math.imul(x, 0x31848bab);
  x = (x ^ (x >>> 14)) | 0;
  return x;
}

// Hash a byte sequence (each element is coerced to 0..255) to an i32.
// Returns a SIGNED i32 (the VM's native representation), so an equality compare
// against a folded constant uses the VM's signed EQ directly. Callers that want
// the unsigned form for display use `>>> 0`.
export function hashBytes(bytes) {
  let h = FNV_OFFSET_BASIS;
  for (let i = 0; i < bytes.length; i++) {
    h = (h ^ (bytes[i] & 0xff)) | 0;
    h = Math.imul(h, FNV_PRIME);
  }
  return triple32(h);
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
export function hashString(str) {
  return hashBytes(utf8Bytes(str));
}
