// M83: protection profiles — named presets that expand to the obfuscation dials.
//
// The load-bearing guarantee is BYTE-IDENTITY: a build that names no profile, a
// build that names "balanced", and a build that passes the historical explicit
// dials must all emit the SAME module bytes, so adding profiles cannot change any
// existing output. The rest pins the size ordering (none < light < balanced <
// max), that an explicit dial still wins over the profile, that the report echoes
// the resolved profile name, and the resolveProfile() contract directly.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compile, PROFILES, PROFILE_NAMES, DEFAULT_PROFILE, resolveProfile } from "../src/index.js";
import { DEFAULT_WEAVE_RATE, DEFAULT_SPLIT_DEPTH, DEFAULT_FUSE_RATE } from "../src/assembler.js";

// A program with several ops outside any loop, plus a branch, so the profiles
// visibly differ (flatten decoys, fused ops, split constants, woven snippets).
const SRC = `
  let hp: i32;
  let atk: i32;
  export function tick(): void {
    let x: i32 = hp + atk * 3 - 11;
    if (x > 1000) { hp = x & 255; } else { hp = x | 7; }
    atk = (hp ^ 42) + 1337;
  }
`;

// Fully pin every seed compile() would otherwise draw, so a module is a pure
// function of (source, profile, dials) and byte comparisons are meaningful.
const SEEDS = {
  seed: 0xabcddcba,
  layoutSeed: 0x12345678,
  flattenSeed: 0x0f0f0f0f,
  hashSeed: 0x55aa55aa,
};

test("M83: a build naming no profile == profile:balanced == the historical explicit dials (byte-identical)", () => {
  const implicit = compile(SRC, { ...SEEDS });
  const balanced = compile(SRC, { ...SEEDS, profile: "balanced" });
  // The exact dial set compile() used before profiles existed.
  const historical = compile(SRC, {
    ...SEEDS,
    flatten: true,
    weave: true,
    weaveRate: DEFAULT_WEAVE_RATE,
    fuse: true,
    fuseRate: DEFAULT_FUSE_RATE,
    splitDepth: DEFAULT_SPLIT_DEPTH,
  });

  assert.deepEqual(
    [...balanced.module],
    [...implicit.module],
    "balanced must equal the no-profile default",
  );
  assert.deepEqual(
    [...historical.module],
    [...implicit.module],
    "the historical explicit dials must equal the no-profile default",
  );
});

test("M83: profile strength orders module size none < light < balanced < max", () => {
  const sizes = Object.fromEntries(
    PROFILE_NAMES.map((p) => [p, compile(SRC, { ...SEEDS, profile: p }).module.length]),
  );
  assert.ok(sizes.none < sizes.light, `none (${sizes.none}) < light (${sizes.light})`);
  assert.ok(sizes.light < sizes.balanced, `light (${sizes.light}) < balanced (${sizes.balanced})`);
  assert.ok(sizes.balanced < sizes.max, `balanced (${sizes.balanced}) < max (${sizes.max})`);
});

test("M83: profile:none disables every obfuscation pass (encryption + opcode permutation only)", () => {
  const { report } = compile(SRC, { ...SEEDS, profile: "none" });
  assert.equal(report.profile, "none");
  assert.equal(report.flattenEnabled, false, "none: no flattening");
  assert.equal(report.fuseEnabled, false, "none: no fusion");
  assert.equal(report.weaveEnabled, false, "none: no weaving");
  assert.equal(report.splitDepth, 0, "none: no constant splitting");
  assert.equal(report.fuseEmitted, 0, "none: zero FUSE emitted");
  assert.equal(report.weaveSnippets, 0, "none: zero snippets woven");
  // The structural protections are not dials — they are always on.
  assert.ok(/split-key/i.test(report.encryption), "encryption is still applied");
  assert.equal(report.plaintextImmediates, 0, "immediates are still masked even with no splitting");
});

test("M83: an explicit dial still wins over the profile (max + fuse:false)", () => {
  const { report } = compile(SRC, { ...SEEDS, profile: "max", fuse: false });
  assert.equal(report.profile, "max", "the report echoes the named profile");
  assert.equal(report.fuseEnabled, false, "explicit fuse:false overrides max's fuse:true");
  assert.equal(report.fuseEmitted, 0, "no FUSE emitted when fusion is overridden off");
  // max's other dials are untouched by the single override.
  assert.equal(report.flattenEnabled, true, "max still flattens");
  assert.equal(report.weaveEnabled, true, "max still weaves");
});

test("M83: the report echoes the resolved profile name (default -> balanced)", () => {
  assert.equal(
    compile(SRC, { ...SEEDS }).report.profile,
    "balanced",
    "default resolves to balanced",
  );
  for (const p of PROFILE_NAMES) {
    assert.equal(compile(SRC, { ...SEEDS, profile: p }).report.profile, p);
  }
});

test("M83: an unknown profile is a build error (not silently ignored)", () => {
  assert.throws(
    () => compile(SRC, { ...SEEDS, profile: "ultra" }),
    /unknown protection profile/i,
    "an unknown profile name must throw",
  );
});

test("M83: resolveProfile — baseline, overrides win, undefined -> default, unknown throws", () => {
  // undefined name resolves to the default profile's shape.
  assert.deepEqual(resolveProfile(undefined), PROFILES[DEFAULT_PROFILE]);
  // a named baseline is returned verbatim (a fresh object, not the shared one).
  const max = resolveProfile("max");
  assert.deepEqual(max, PROFILES.max);
  assert.notEqual(max, PROFILES.max, "must return a copy, not the shared PROFILES entry");

  // an explicit dial overrides the baseline; others are untouched.
  const tweaked = resolveProfile("max", { fuse: false, fuseRate: 0.25 });
  assert.equal(tweaked.fuse, false);
  assert.equal(tweaked.fuseRate, 0.25);
  assert.equal(tweaked.flatten, PROFILES.max.flatten, "untouched dials keep the profile value");
  assert.equal(tweaked.weaveRate, PROFILES.max.weaveRate);

  // undefined override values are ignored (passing a sparse options object is safe).
  const noop = resolveProfile("light", { fuse: undefined, splitDepth: undefined });
  assert.deepEqual(noop, PROFILES.light, "undefined overrides must not change the baseline");

  // Only `false` turns flattening off, as in 0.1.0: not a null or "" from a JavaScript config.
  for (const flatten of [null, "", 0, true])
    assert.deepEqual(resolveProfile("balanced", { flatten }), PROFILES.balanced);
  assert.equal(resolveProfile("balanced", { flatten: false }).flatten, false);
  assert.equal(resolveProfile("none").flatten, false);

  // an unknown name throws and names the valid set.
  assert.throws(
    () => resolveProfile("bogus"),
    /unknown protection profile.*none.*light.*balanced.*max/is,
  );
});

test("M83: PROFILE_NAMES and PROFILES agree, and balanced is the default", () => {
  assert.deepEqual(PROFILE_NAMES, Object.keys(PROFILES));
  assert.deepEqual([...PROFILE_NAMES].sort(), ["balanced", "light", "max", "none"]);
  assert.equal(DEFAULT_PROFILE, "balanced");
  // Every profile is a complete, valid shape (rates in (0,1), splitDepth an int >= 0).
  for (const [name, s] of Object.entries(PROFILES)) {
    assert.ok(s.weaveRate > 0 && s.weaveRate < 1, `${name}: weaveRate in (0,1)`);
    assert.ok(s.fuseRate > 0 && s.fuseRate < 1, `${name}: fuseRate in (0,1)`);
    assert.ok(Number.isInteger(s.splitDepth) && s.splitDepth >= 0, `${name}: splitDepth int >= 0`);
    assert.equal(typeof s.flatten, "boolean");
    assert.equal(typeof s.weave, "boolean");
    assert.equal(typeof s.fuse, "boolean");
  }
});
