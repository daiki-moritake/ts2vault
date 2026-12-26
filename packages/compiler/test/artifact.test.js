// The portable-artifact helpers: serialize(compile result) -> JSON-safe object,
// deserialize -> runtime logic object. The module bytes must round-trip
// bit-for-bit through base64, and the Map<->entries conversion must be exact.
// These are pure data helpers — no wasm needed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compile, serializeArtifact, deserializeArtifact, ARTIFACT_FORMAT } from "../src/index.js";

const SRC = `let a: i32;
let b: i32;
let out: i32;
export function tick(): void { out = a * b; }
`;

test("serialize -> JSON -> deserialize restores module bytes bit-for-bit", () => {
  const r = compile(SRC, { seed: 0x2024, srcMap: true });
  const art = serializeArtifact(r, { wasmPath: "vm.wasm" });

  // JSON-safe: survives a full stringify/parse cycle (the real on-disk path).
  const round = deserializeArtifact(JSON.parse(JSON.stringify(art)));

  assert.ok(round.module instanceof Uint8Array);
  assert.equal(round.module.length, r.module.length);
  for (let i = 0; i < r.module.length; i++) {
    assert.equal(round.module[i], r.module[i], `byte ${i} differs`);
  }
  assert.equal(round.seed, r.seed >>> 0);
  assert.equal(round.nonce, (r.nonce || 0) >>> 0);
  assert.deepEqual(round.globals, r.globals);
});

test("globalIndex round-trips Map -> entries -> Map exactly", () => {
  const r = compile(SRC, { seed: 1 });
  const art = serializeArtifact(r);
  assert.ok(Array.isArray(art.globalIndex), "serialized globalIndex must be an entries array");
  const round = deserializeArtifact(art);
  assert.ok(round.globalIndex instanceof Map);
  assert.equal(round.globalIndex.size, r.globalIndex.size);
  for (const [k, v] of r.globalIndex) assert.equal(round.globalIndex.get(k), v);
});

test("the secret keyB is never serialized", () => {
  const r = compile(SRC, { seed: 1, keyB: 0xdeadbeef });
  const art = serializeArtifact(r);
  assert.equal(art.keyB, undefined);
  assert.equal(JSON.stringify(art).includes("deadbeef"), false);
  assert.equal(JSON.stringify(art).includes(String(0xdeadbeef)), false);
});

test("what only helps to take the module apart is left out unless asked for", () => {
  const r = compile(SRC, { seed: 1, layoutSeed: 0x5a5a1111, flattenSeed: 0x5a5a2222 });
  assert.ok(r.srcMap.length > 0, "compile() itself returns the table");

  const art = serializeArtifact(r);
  assert.deepEqual(art.srcMap, []);
  assert.equal(art.build, undefined);
  assert.equal(art.report, undefined);
  const json = JSON.stringify(art);
  for (const seed of [r.layoutSeed, r.flattenSeed, r.hashSeed]) {
    assert.ok(!json.includes(String(seed)), `a build seed (${seed}) is in the artifact`);
  }

  assert.deepEqual(serializeArtifact(r, { srcMap: true }).srcMap, r.srcMap);
  const { build, report } = serializeArtifact(r, { diagnostics: true });
  const { layoutSeed, flattenSeed, hashSeed } = r;
  assert.deepEqual(build, { layoutSeed, flattenSeed, hashSeed });
  assert.equal(report, r.report);
});

test("deserialize rejects an unknown artifact format", () => {
  const r = compile(SRC, { seed: 1 });
  const art = serializeArtifact(r);
  art.format = ARTIFACT_FORMAT + 99;
  assert.throws(() => deserializeArtifact(art), /unsupported artifact format/);
});

test("deserialize rejects a non-object", () => {
  assert.throws(() => deserializeArtifact(null), /not a valid artifact/);
  assert.throws(() => deserializeArtifact(42), /not a valid artifact/);
});

test("the wasm pointer defaults sensibly and is overridable", () => {
  const r = compile(SRC, { seed: 1 });
  assert.equal(serializeArtifact(r).wasm, "ts2vault_vm.wasm");
  assert.equal(serializeArtifact(r, { wasmPath: "assets/vm.wasm" }).wasm, "assets/vm.wasm");
});
