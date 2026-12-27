// Resolve the ts2vault compiler. When this package is published and installed,
// "@ts2vault/compiler" resolves via node_modules (it is a declared dependency).
// Used straight from a checkout without `npm install`, there is no workspace
// link, so we fall back to the sibling package's source on disk. Both imports
// come from the same place, so that the two never mix versions.

async function load() {
  try {
    return await Promise.all([import("@ts2vault/compiler"), import("@ts2vault/compiler/keys")]);
  } catch (installed) {
    try {
      return await Promise.all([
        import("../../compiler/src/index.js"),
        import("../../compiler/src/keys.js"),
      ]);
    } catch {
      throw installed; // not a checkout: the first failure is the real one
    }
  }
}

const [{ compile, resolveProfile, PROFILE_NAMES }, { parseU32, DEFAULT_KEY_B }] = await load();

export { compile, resolveProfile, PROFILE_NAMES, parseU32, DEFAULT_KEY_B };
