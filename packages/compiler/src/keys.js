// Parsing of the key inputs (keyB, nonce), shared by the CLI and the Vite plugin
// so that both read a value the same way as the VM's build script does. A value
// that is almost a number must never be turned into some other number: the
// module would be encrypted with a key nobody chose, and the VM could not open
// it (or, worse, the build would quietly be weaker than intended).

export { DEFAULT_KEY_B } from "./crypto.js";

const MAX_U32 = 0xffff_ffff;

/**
 * Parse an unsigned 32-bit value given as a number or as decimal / 0x-hex text
 * (what crates/ts2vault-vm/build.rs accepts for TS2VAULT_KEY_B).
 *
 * The error says what is wrong but never repeats the value, because it may be a
 * secret and build logs are not.
 * @param {unknown} value
 * @param {string} name  how the user knows this input, for the error message
 * @returns {number | undefined}  undefined if unset or blank
 */
export function parseU32(value, name) {
  if (value === undefined || value === null) return undefined;
  let n = value;
  let why = "";
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "") return undefined;
    n = /^(0[xX][0-9a-fA-F]+|[0-9]+)$/.test(text) ? Number(text) : NaN;
    if (Number.isNaN(n) && /^[0-9a-fA-F]+$/.test(text)) why = " It looks like hex without the 0x.";
  }
  if (typeof n === "number" && Number.isInteger(n) && n >= 0) {
    if (n <= MAX_U32) return n;
    why = " It does not fit in 32 bits.";
  }
  throw new Error(
    `${name} is not a valid unsigned 32-bit value: expected a whole number from 0 to ${MAX_U32}, ` +
      `written in decimal or as 0x followed by up to 8 hex digits.${why}`,
  );
}
