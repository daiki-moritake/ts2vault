// Type declarations for @ts2vault/compiler/keys. Keep in sync with src/keys.js.

/**
 * The built-in split-key value. It is PUBLIC (it is in the source tree), so a
 * build that uses it has no split-key secret.
 */
export const DEFAULT_KEY_B: number;

/**
 * Parse an unsigned 32-bit value given as a number or as decimal / 0x-hex text.
 * Returns `undefined` if unset or blank.
 * @param name how the user knows this input, for the error message
 * @throws if the value is anything else. The message never contains the value.
 */
export function parseU32(value: unknown, name: string): number | undefined;
