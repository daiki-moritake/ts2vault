// Shareable-link encoding for the playground.
//
// A program is carried entirely in the URL *fragment* (after `#`): the fragment
// is never sent to a server, so a shared link needs no backend and leaks nothing
// to one. The source is gzip-compressed (`.ts2` is repetitive, so this shrinks a
// typical program several-fold) and base64url-encoded, with a one-char version
// prefix so the format can evolve:
//
//   "1" + base64url(gzip(utf8(source)))   — the normal, compressed form
//   "0" + base64url(utf8(source))          — fallback when gzip is unavailable
//
// decodeShare() is total: any malformed, truncated, or hand-edited fragment
// yields null (never throws, never leaves a dangling rejected promise), so a bad
// link just falls back to the default example.

const te = new TextEncoder();
const td = new TextDecoder();

const hasCompression =
  typeof CompressionStream === "function" && typeof DecompressionStream === "function";

// --- base64url (URL-safe, unpadded) ----------------------------------------
function bytesToB64url(bytes) {
  let bin = "";
  // Chunk to stay clear of call-stack limits on large String.fromCharCode spreads.
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64); // throws on invalid base64 — caught by decodeShare
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// --- gzip via Web Streams ----------------------------------------------------
// Pump bytes through a (de)compression stream, awaiting BOTH the write/close
// side and the read side. On bad input the writer side rejects independently of
// the reader; swallowing it here keeps a malformed fragment from surfacing as an
// unhandled promise rejection.
async function pump(stream, bytes) {
  const writer = stream.writable.getWriter();
  const readAll = new Response(stream.readable).arrayBuffer();
  const written = (async () => {
    await writer.write(bytes);
    await writer.close();
  })().catch(() => {});
  const [buf] = await Promise.all([readAll, written]);
  return new Uint8Array(buf);
}
const gzip = (bytes) => pump(new CompressionStream("gzip"), bytes);
const gunzip = (bytes) => pump(new DecompressionStream("gzip"), bytes);

// --- public API --------------------------------------------------------------

/** Encode `.ts2` source to a compact, URL-fragment-safe token. */
export async function encodeShare(source) {
  const bytes = te.encode(source);
  if (hasCompression) {
    try {
      return "1" + bytesToB64url(await gzip(bytes));
    } catch {
      // fall through to the uncompressed form
    }
  }
  return "0" + bytesToB64url(bytes);
}

/**
 * Decode a share token back to source. Returns null for anything that is not a
 * valid, non-empty program (missing, malformed, truncated, or empty), so the
 * caller can fall back to a default. Never throws.
 */
export async function decodeShare(token) {
  try {
    if (!token) return null;
    const ver = token[0];
    const body = token.slice(1);
    let src;
    if (ver === "1") src = td.decode(await gunzip(b64urlToBytes(body)));
    else if (ver === "0") src = td.decode(b64urlToBytes(body));
    else return null;
    return src.length > 0 ? src : null;
  } catch {
    return null;
  }
}

/** Build a full shareable URL (current location + the encoded source fragment). */
export async function shareUrl(source) {
  const token = await encodeShare(source);
  const base = location.origin + location.pathname + location.search;
  return base + "#" + token;
}

/** Read the share token from the current URL fragment, or "" if none. */
export function tokenFromLocation() {
  // location.hash includes the leading "#".
  return location.hash ? location.hash.slice(1) : "";
}
