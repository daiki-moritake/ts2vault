// Protection profiles (M83): named bundles of the obfuscation dials, so a caller
// can ask for "heavy protection on the sensitive core, light elsewhere" without
// knowing every individual knob. This is the honest reading of a "role-based VM":
// it is a protection-STRENGTH dial on the one decrypt-then-interpret VM, NOT a
// different VM or a different cryptographic primitive (see docs/security.md §10).
// Every profile runs the same VM and the same at-rest encryption; they differ
// only in how much structure-hiding/arithmetic-inflating obfuscation is woven in,
// which trades module size and per-tick step cost against analysis cost.
//
// The dials themselves live in assembler.js (weave/weaveRate, fuse/fuseRate,
// splitDepth) and index.js (flatten). A profile only chooses their values; the
// assembler still validates them (rates must be in (0,1), splitDepth an integer
// >= 0), so an impossible combination is caught there.

import { DEFAULT_WEAVE_RATE, DEFAULT_SPLIT_DEPTH, DEFAULT_FUSE_RATE } from "./assembler.js";

/**
 * The shape a profile expands to — the obfuscation dials compile() understands.
 * `weaveRate`/`fuseRate` are only consulted when the matching boolean is on, but
 * they are always kept in (0,1) because the assembler rejects 0/1 even for a
 * disabled pass.
 * @typedef {{ flatten: boolean, weave: boolean, weaveRate: number,
 *   fuse: boolean, fuseRate: number, splitDepth: number }} ProfileShape
 */

/**
 * The named profiles, from least to most protection. `balanced` is the default
 * and MUST reproduce compile()'s historical defaults exactly, so that a build
 * that does not name a profile is byte-identical to one from before profiles
 * existed. The byte-identity test in compiler.test.js pins this.
 *
 * - `none`     — encryption + per-build opcode permutation only; no flattening,
 *                no weaving, no fusion, no constant splitting. The smallest and
 *                fastest module, for debugging or a size-critical build. (The
 *                opcode layout and at-rest encryption are structural, not dials,
 *                so they are always on.) Note the rates are left at the defaults
 *                but ignored because weave/fuse are off.
 * - `light`    — flattening on, but weaving/fusion sparse and splitting shallow:
 *                most of the structure hiding, little arithmetic inflation. Good
 *                for hot code where per-tick step cost matters.
 * - `balanced` — the historical default (flatten on, fuseRate 1/2, weaveRate
 *                1/16, splitDepth 2). A sensible all-round choice.
 * - `max`      — heavy: flatten on, high fuse/weave rates and a deeper split, for
 *                a rarely-run sensitive core (a license gate, pricing math) where
 *                analysis cost matters more than size/speed.
 *
 * @type {Record<string, ProfileShape>}
 */
export const PROFILES = {
  none: {
    flatten: false,
    weave: false,
    weaveRate: DEFAULT_WEAVE_RATE,
    fuse: false,
    fuseRate: DEFAULT_FUSE_RATE,
    splitDepth: 0,
  },
  light: {
    flatten: true,
    weave: true,
    weaveRate: 1 / 32,
    fuse: true,
    fuseRate: 1 / 8,
    splitDepth: 1,
  },
  balanced: {
    flatten: true,
    weave: true,
    weaveRate: DEFAULT_WEAVE_RATE,
    fuse: true,
    fuseRate: DEFAULT_FUSE_RATE,
    splitDepth: DEFAULT_SPLIT_DEPTH,
  },
  max: {
    flatten: true,
    weave: true,
    weaveRate: 1 / 8,
    fuse: true,
    fuseRate: 0.9,
    splitDepth: 3,
  },
};

/** The default profile when none is named: the historical dial set. */
export const DEFAULT_PROFILE = "balanced";

/** Profile names, for error messages and option validation. */
export const PROFILE_NAMES = Object.keys(PROFILES);

/**
 * Resolve a profile name plus any explicit dial overrides into the concrete dial
 * shape compile() uses. The profile sets the baseline; any individual dial the
 * caller passes explicitly (weave, weaveRate, fuse, fuseRate, splitDepth,
 * flatten) WINS over the profile, so a caller can start from `max` and still
 * lower one rate. Only dials present in `overrides` override; `undefined` values
 * are ignored (so passing through an options object with absent keys is safe).
 *
 * @param {string|undefined} name  a PROFILES key, or undefined for the default
 * @param {Partial<ProfileShape>} [overrides]  explicit dials that win over the profile
 * @returns {ProfileShape}
 * @throws {Error} if `name` is given but is not a known profile
 */
export function resolveProfile(name, overrides = {}) {
  const key = name === undefined ? DEFAULT_PROFILE : name;
  const base = PROFILES[key];
  if (!base) {
    throw new Error(
      `unknown protection profile ${JSON.stringify(name)}; expected one of ${PROFILE_NAMES.join(", ")}`,
    );
  }
  const out = { ...base };
  for (const dial of ["flatten", "weave", "weaveRate", "fuse", "fuseRate", "splitDepth"]) {
    if (overrides[dial] !== undefined) out[dial] = overrides[dial];
  }
  // Only `false` turns it off, as for weave and fuse. A null or "" that got into a plain
  // JavaScript config must not weaken the protection without a word.
  out.flatten = out.flatten !== false;
  return out;
}
