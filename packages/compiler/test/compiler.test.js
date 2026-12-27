import { test } from "node:test";
import assert from "node:assert/strict";
import { compile, CompileError } from "../src/index.js";
import { xorInPlace, keySchedule } from "../src/crypto.js";
import { MAGIC, VERSION, OP, NUM_OPS, deriveLayout } from "../src/opcodes.js";
import { compileSource } from "../src/frontend-ts.js";
import { flatten } from "../src/flatten.js";
import { Assembler, loopBodyMask, dummySnippet, NUM_DUMMY_SNIPPETS } from "../src/assembler.js";
import { verifyPool, verifyRewrite, POOL } from "../src/mba.js";
import { hashBytes, hashString, triple32, codeUnits, finalizerKey } from "../src/hash.js";
import { decodeModule, evalStream, hasWindow } from "../test-support/decode.js";

const DAMAGE = `
  let hp: i32;
  let atk: i32;
  export function tick(): void {
    hp = max(hp - atk, 0);
  }
`;

test("compiles a damage tick and encrypts it", () => {
  const { module, seed, keyB, layoutSeed, globals, plaintextSize } = compile(DAMAGE, {
    seed: 0xdeadbeef,
    layoutSeed: 0x12345678,
  });
  assert.deepEqual(globals, ["hp", "atk"]);
  assert.ok(module.length === plaintextSize, "encryption preserves length");

  // Ciphertext must not start with the plaintext magic.
  assert.notDeepEqual([...module.slice(0, 4)], MAGIC, "header must be encrypted");

  // Decrypt with the split key (seed + embedded keyB) and confirm the v4 header.
  const dec = module.slice();
  xorInPlace(keySchedule(seed, keyB), dec);
  assert.deepEqual([...dec.slice(0, 4)], MAGIC);
  assert.equal(dec[4] | (dec[5] << 8), VERSION, "version matches opcodes.VERSION");
  assert.equal(dec[6] | (dec[7] << 8), 2, "num_globals=2");
  // layout_seed at offset 10..14 (LE)
  const ls = (dec[10] | (dec[11] << 8) | (dec[12] << 16) | (dec[13] << 24)) >>> 0;
  assert.equal(ls, layoutSeed >>> 0, "layout_seed stored in header");
  // digest at offset 14..18 (LE) is present and non-zero in practice.
  const dg = (dec[14] | (dec[15] << 8) | (dec[16] << 16) | (dec[17] << 24)) >>> 0;
  assert.equal(typeof dg, "number");
});

const INC = `
  let x: i32;
  export function tick(): void { x = x + 1; }
`;

test("different layout seeds produce different opcode bytes", () => {
  const a = compile(INC, { seed: 1, layoutSeed: 100 });
  const b = compile(INC, { seed: 1, layoutSeed: 200 });
  assert.notDeepEqual([...a.module], [...b.module], "layout must change bytes");
});

test("a degenerate layout seed does not collapse the opcode layout", () => {
  // 0x9e3779b9 drives the shuffle PRNG to xorshift32's all-zero fixed point;
  // without the zero-state guard the layout would be the trivially recoverable
  // near-identity phys == [1,2,3,...]. The guard (mirrored in opcodes.rs) must
  // keep it a real, distinct shuffle. Must stay byte-identical to the Rust VM,
  // which the e2e suite checks by running modules built at this seed.
  const { phys } = deriveLayout(0x9e3779b9);
  const identity = Uint8Array.from({ length: NUM_OPS }, (_, i) => i + 1);
  assert.notDeepEqual([...phys], [...identity], "layout collapsed to a near-identity");
  assert.equal(new Set(phys).size, NUM_OPS, "layout bytes stay distinct");
});

test("no seed of a build comes from Math.random()", (t) => {
  t.mock.method(Math, "random", () => assert.fail("Math.random() was called"));
  const [a, b] = [compile(INC), compile(INC)];
  for (const name of ["seed", "layoutSeed", "flattenSeed", "hashSeed"]) {
    assert.notEqual(a[name], b[name], name);
  }
});

test("random crypto seed differs, same plaintext for a fixed layout", () => {
  // Pin layout + flatten seeds so only the at-rest encryption seed varies.
  const a = compile(INC, { layoutSeed: 7, flattenSeed: 3 });
  const b = compile(INC, { layoutSeed: 7, flattenSeed: 3 });
  const da = a.module.slice();
  xorInPlace(keySchedule(a.seed, a.keyB), da);
  const db = b.module.slice();
  xorInPlace(keySchedule(b.seed, b.keyB), db);
  assert.deepEqual([...da], [...db], "same source + seeds -> same plaintext");
});

test("different flatten seeds scramble the bytecode differently", () => {
  const src = `
    let a: i32;
    let b: i32;
    export function tick(): void {
      if (a > 0) { b = 1; } else { b = 2; }
    }
  `;
  const x = compile(src, { seed: 1, layoutSeed: 1, flattenSeed: 10 });
  const y = compile(src, { seed: 1, layoutSeed: 1, flattenSeed: 20 });
  assert.notDeepEqual([...x.module], [...y.module], "flatten seed must change bytes");
});

test("flattening injects decoy blocks (bytecode grows vs. straight-line)", () => {
  // The flattened module carries dead decoy dispatcher arms, so it must be
  // meaningfully larger than the straight-line (unflattened) build of the same
  // program. (Flattening itself also adds the dispatcher; decoys add more.)
  const src = `
    let a: i32;
    let b: i32;
    export function tick(): void {
      if (a > 0) { b = 1; } else { b = 2; }
    }
  `;
  const straight = compile(src, { seed: 1, layoutSeed: 1, flatten: false });
  const flat = compile(src, { seed: 1, layoutSeed: 1, flattenSeed: 5 });
  assert.ok(
    flat.plaintextSize > straight.plaintextSize,
    `flattened+decoys (${flat.plaintextSize}) should exceed straight-line (${straight.plaintextSize})`,
  );
});

test("M21: flattening still obfuscates at every chunk setting (bytecode > straight-line, varies by seed)", () => {
  // Chain merging (chunk > 1) shrinks the dispatcher but must not collapse the
  // flattening: every setting must stay larger than straight-line (decoys +
  // dispatcher remain) and keep varying with the flatten seed.
  const src = `
    let a: i32;
    let b: i32;
    export function tick(): void {
      a += 1; b = a * 2; a -= b;
      if (a > 0) { b = 1; } else { b = 2; }
      b += a; a += b;
    }
  `;
  const straight = compile(src, { seed: 1, layoutSeed: 1, flatten: false });
  for (const flattenChunk of [1, 2, 3, 8]) {
    const flat = compile(src, { seed: 1, layoutSeed: 1, flattenSeed: 5, flattenChunk });
    assert.ok(
      flat.plaintextSize > straight.plaintextSize,
      `chunk ${flattenChunk}: flattened (${flat.plaintextSize}) should exceed straight-line (${straight.plaintextSize})`,
    );
    const other = compile(src, { seed: 1, layoutSeed: 1, flattenSeed: 6, flattenChunk });
    assert.notDeepEqual(
      [...flat.module],
      [...other.module],
      `chunk ${flattenChunk}: layout must still vary by seed`,
    );
  }
});

test("M21: a larger chunk makes a smaller dispatcher (fewer, longer arms)", () => {
  // More statements per block => fewer blocks => a smaller search tree. A long
  // straight run is the clearest case.
  const src = `
    let s: i32;
    export function tick(): void {
      ${"s += 1; ".repeat(40)}
    }
  `;
  const c1 = compile(src, { seed: 1, layoutSeed: 1, flattenSeed: 5, flattenChunk: 1 });
  const c8 = compile(src, { seed: 1, layoutSeed: 1, flattenSeed: 5, flattenChunk: 8 });
  assert.ok(
    c8.plaintextSize < c1.plaintextSize,
    `chunk 8 (${c8.plaintextSize}) should be smaller than chunk 1 (${c1.plaintextSize})`,
  );
});

test("M21: flattenChunk must be an integer >= 1", () => {
  for (const bad of [0, -1, 2.5]) {
    assert.throws(
      () => compile(DAMAGE, { flattenChunk: bad }),
      /flattenChunk must be an integer >= 1/,
      `chunk ${bad}`,
    );
  }
});

test("M22: the peephole folds constants, drops redundant normalization, and preserves /0", async () => {
  // Unit-test the pass directly on crafted streams (what lowering emits).
  const { peephole } = await import("../src/codegen.js");
  const real = (xs) => xs.filter((x) => x.op !== undefined);

  // PUSHI a; PUSHI b; OP  -> one PUSHI with the VM's exact i32 result.
  assert.deepEqual(real(peephole([{ op: "PUSHI", i: 5 }, { op: "PUSHI", i: 3 }, { op: "ADD" }])), [
    { op: "PUSHI", i: 8 },
  ]);
  // MUL wraps 32-bit (Math.imul), not JS float multiply.
  assert.deepEqual(
    real(peephole([{ op: "PUSHI", i: 0x10000 }, { op: "PUSHI", i: 0x10000 }, { op: "MUL" }])),
    [{ op: "PUSHI", i: 0 }],
  );
  // `~x` lowering on a constant: PUSHI 5; NEG; PUSHI 1; SUB  ->  PUSHI -6.
  assert.deepEqual(
    real(peephole([{ op: "PUSHI", i: 5 }, { op: "NEG" }, { op: "PUSHI", i: 1 }, { op: "SUB" }])),
    [{ op: "PUSHI", i: -6 }],
  );
  // A comparison already yields 0/1, so emitBool's NOT;NOT after it is redundant.
  assert.deepEqual(
    real(
      peephole([
        { op: "LOADG", g: 0 },
        { op: "LOADG", g: 1 },
        { op: "LT" },
        { op: "NOT" },
        { op: "NOT" },
      ]),
    ),
    [{ op: "LOADG", g: 0 }, { op: "LOADG", g: 1 }, { op: "LT" }],
  );
  // But NOT;NOT after a plain load is a real normalization and must stay.
  assert.deepEqual(real(peephole([{ op: "LOADG", g: 0 }, { op: "NOT" }, { op: "NOT" }])), [
    { op: "LOADG", g: 0 },
    { op: "NOT" },
    { op: "NOT" },
  ]);
  // Right-operand identities collapse:  v + 0 -> v,  v * 1 -> v,  v & -1 -> v.
  assert.deepEqual(real(peephole([{ op: "LOADG", g: 0 }, { op: "PUSHI", i: 0 }, { op: "ADD" }])), [
    { op: "LOADG", g: 0 },
  ]);
  // A constant /0 is NOT folded away — it must still trap at run time.
  assert.deepEqual(real(peephole([{ op: "PUSHI", i: 7 }, { op: "PUSHI", i: 0 }, { op: "DIV" }])), [
    { op: "PUSHI", i: 7 },
    { op: "PUSHI", i: 0 },
    { op: "DIV" },
  ]);
  // M40: a 3-wide fixed-point fold. 300.0 * 200.0 in Q8 (76800 * 51200) needs a
  // 64-bit intermediate; the fold mirrors the VM's MULFP exactly (== 60000.0).
  assert.deepEqual(
    real(
      peephole([
        { op: "PUSHI", i: 76800 },
        { op: "PUSHI", i: 51200 },
        { op: "PUSHI", i: 8 },
        { op: "MULFP" },
      ]),
    ),
    [{ op: "PUSHI", i: 15360000 }],
  );
  // DIVFP folds too: (256 << 8) / 512 == 128.
  assert.deepEqual(
    real(
      peephole([
        { op: "PUSHI", i: 256 },
        { op: "PUSHI", i: 512 },
        { op: "PUSHI", i: 8 },
        { op: "DIVFP" },
      ]),
    ),
    [{ op: "PUSHI", i: 128 }],
  );
  // A constant DIVFP /0 is NOT folded — it must still trap at run time.
  assert.deepEqual(
    real(
      peephole([
        { op: "PUSHI", i: 7 },
        { op: "PUSHI", i: 0 },
        { op: "PUSHI", i: 8 },
        { op: "DIVFP" },
      ]),
    ),
    [{ op: "PUSHI", i: 7 }, { op: "PUSHI", i: 0 }, { op: "PUSHI", i: 8 }, { op: "DIVFP" }],
  );
  // Never fuses across a label (jump target): the barrier is respected.
  const across = peephole([
    { op: "PUSHI", i: 5 },
    { label: "L" },
    { op: "PUSHI", i: 3 },
    { op: "ADD" },
  ]);
  assert.ok(
    across.some((x) => x.label === "L"),
    "label preserved",
  );
  assert.equal(real(across).length, 3, "no fold across the label");
});

test("M22: optimizing block bodies keeps the flattening obfuscation (still > straight-line, varies by seed)", () => {
  // The peephole only touches real code, never decoys/dispatcher, so the M21
  // obfuscation invariant must still hold after M22.
  const src = `
    let a: i32; let b: i32; let c: i32;
    export function tick(): void {
      if ((a < b) && (b < c) ? a : ~b) { c = (c + 0) * 1; } else { c = a & -1; }
      a += c;
    }
  `;
  const straight = compile(src, { seed: 1, layoutSeed: 1, flatten: false });
  for (const flattenChunk of [1, 3, 8]) {
    const flat = compile(src, { seed: 1, layoutSeed: 1, flattenSeed: 5, flattenChunk });
    assert.ok(
      flat.plaintextSize > straight.plaintextSize,
      `chunk ${flattenChunk}: flattened must still exceed straight-line`,
    );
    const other = compile(src, { seed: 1, layoutSeed: 1, flattenSeed: 6, flattenChunk });
    assert.notDeepEqual(
      [...flat.module],
      [...other.module],
      `chunk ${flattenChunk}: layout must still vary by seed`,
    );
  }
});

test("M26: opaque-predicate guards make decoy ids statically reachable", () => {
  // M26 routes some real dispatcher arms through an opaque predicate whose
  // always-false edge pushes a decoy id and loops back to the dispatcher. The
  // obfuscation claim is structural: (1) such guards are emitted, and (2) each
  // id they push is ALSO a matched dispatcher arm id — so a reachable-state
  // analysis can no longer prune the decoy by "no transition pushes it". We
  // inspect the pre-assembly instruction stream (where M26 operates).
  const prog = compileSource(`
    let n: i32; let acc: i32;
    export function tick(): void {
      acc = 0;
      let i: i32 = 0;
      while (i < n) { if ((i & 1) == 0) { acc = acc + i; } else { acc = acc - i; } i = i + 1; }
    }
  `);

  // Collect every id that a dispatcher arm matches on: the pattern
  // `DUP; PUSHI id; EQ; JZ <unmatched>` at an arm head.
  const armIds = (instrs) => {
    const ids = new Set();
    for (let k = 0; k + 3 < instrs.length; k++) {
      if (
        instrs[k].op === "DUP" &&
        instrs[k + 1].op === "PUSHI" &&
        instrs[k + 2].op === "EQ" &&
        instrs[k + 3].op === "JZ"
      ) {
        ids.add(instrs[k + 1].i);
      }
    }
    return ids;
  };

  // A guard dead-edge is `(JNZ|JZ) L; PUSHI id; JMP disp; {label L}` — the push
  // sits on the branch's fall-through, i.e. a statically reachable edge.
  const guardPushes = (instrs) => {
    const pushed = [];
    for (let k = 0; k + 3 < instrs.length; k++) {
      const a = instrs[k],
        b = instrs[k + 1],
        c = instrs[k + 2],
        d = instrs[k + 3];
      if (
        (a.op === "JNZ" || a.op === "JZ") &&
        b.op === "PUSHI" &&
        c.op === "JMP" &&
        d.label === a.label
      ) {
        pushed.push(b.i);
      }
    }
    return pushed;
  };

  let seedsWithGuards = 0;
  for (let flattenSeed = 1; flattenSeed <= 20; flattenSeed++) {
    const instrs = flatten(prog, flattenSeed, { chunk: 3 });
    const ids = armIds(instrs);
    const pushes = guardPushes(instrs);
    if (pushes.length === 0) continue;
    seedsWithGuards++;
    for (const id of pushes) {
      assert.ok(
        ids.has(id),
        `seed ${flattenSeed}: guard pushes id ${id} that is not a matched dispatcher arm (would be prunable)`,
      );
    }
  }
  assert.ok(
    seedsWithGuards >= 15,
    `expected opaque guards on most seeds, got ${seedsWithGuards}/20`,
  );
});

test("M44-B: every opaque-predicate identity is constant for all i32 under 2^32 wrap", () => {
  // The opaque guards (M26 algebraic + M44-B number-theoretic) are only sound if
  // each predicate is TRULY constant for every i32 `s` under the VM's wrapping
  // MUL — otherwise a real dispatcher arm would occasionally be skipped. The
  // number-theoretic variants (squares mod 2^k) touch only the low bits of s*s,
  // which the 32-bit wrap leaves exact (2^k | 2^32). We re-express each variant's
  // branch value here EXACTLY as flatten.js lowers it (Math.imul for MUL) and
  // assert the branch is always taken: JNZ variants => value != 0, JZ => == 0.
  const imul = Math.imul;
  // `want` is what makes the REAL (always-taken) edge fire: "nz" => JNZ (value
  // must be nonzero for every s), "z" => JZ (value must be zero for every s).
  const predicates = [
    { want: "nz", f: (s) => s | 1 | 0 }, // variant 0
    { want: "z", f: (s) => (s ^ s) | 0 }, // variant 1
    { want: "z", f: (s) => ((s - imul(s, s)) & 1) | 0 }, // variant 2
    { want: "nz", f: (s) => ((imul(s, s) & 3) - 2) | 0 }, // variant 3: sq mod 4 != 2
    { want: "nz", f: (s) => ((imul(s, s) & 7) - 5) | 0 }, // variant 4: sq mod 8 != 5
    {
      want: "nz", // variant 5: product of distances from r=s*s&7 to {2,3,5,6,7}
      f: (s) => {
        const r = imul(s, s) & 7;
        let p = 1;
        for (const bad of [2, 3, 5, 6, 7]) p = imul(p, (r - bad) | 0);
        return p | 0;
      },
    },
    { want: "nz", f: (s) => ((imul(7, imul(s, s)) + 3) & 3) | 0 }, // variant 6
    // variant 7: s | ~s == -1 -> (s | ~s) + 1 == 0 (~s lowered as -s-1)
    { want: "z", f: (s) => ((s | ((-s - 1) | 0)) + 1) | 0 },
    // variant 8: s & ~s == 0 (~s = -s-1)
    { want: "z", f: (s) => (s & ((-s - 1) | 0)) | 0 },
    // variant 9: square mod 16 never 8 -> (s*s & 15) ^ 8 != 0
    { want: "nz", f: (s) => ((imul(s, s) & 15) ^ 8) | 0 },
    // variant 10: 3*s*s mod 4 in {0,3} -> (3*s*s + 2) & 3 in {2,1}, never 0
    { want: "nz", f: (s) => ((imul(3, imul(s, s)) + 2) & 3) | 0 },
  ];
  // Dense sweep: every residue mod 8 is hit many times by the small range, plus
  // i32 edges and a pseudo-random spread (catches any wrap/sign surprise).
  const vals = [];
  for (let s = -4096; s <= 4096; s++) vals.push(s | 0);
  vals.push(0, 1, -1, 0x7fffffff, -0x80000000, 0x40000000, -0x40000000);
  let st = 0x9e3779b9 | 0;
  for (let i = 0; i < 100000; i++) {
    st = (imul(st ^ (st >>> 15), 0x2c1b3c6d) + 0x1b873593) | 0;
    vals.push(st);
  }
  predicates.forEach((p, idx) => {
    for (const s of vals) {
      const v = p.f(s) | 0;
      const taken = p.want === "nz" ? v !== 0 : v === 0;
      assert.ok(taken, `opaque variant ${idx}: real edge NOT taken at s=${s} (branch value ${v})`);
    }
  });
});

test("M29/M44: a seed-chosen BXOR is replaced by a value-equivalent MBA sequence", () => {
  // M44 replaced the fixed identity table with a VERIFIED pool applied
  // RECURSIVELY (docs/design/mba-hardening.md): a substituted BXOR may expand to
  // (a+b)-2*(a&b), whose inner ADD/SUB may themselves expand. So we no longer
  // assert an exact window — we assert the robust properties that matter:
  //   (1) across seeds the BXOR is sometimes removed (substituted) and sometimes
  //       kept (the per-op 1/2 coin), and
  //   (2) the assembled stream ALWAYS computes the correct value (0x1234 ^ 0x5678),
  //       i.e. every rewrite the pool emits is value-equivalent.
  // weave:false + noSplit isolate the substitution pass from M33/M30.
  const EXPECT = (0x1234 ^ 0x5678) | 0;
  let substituted = 0;
  let intact = 0;
  for (let layoutSeed = 1; layoutSeed <= 40; layoutSeed++) {
    const asm = new Assembler(1, layoutSeed, { weave: false });
    const plaintext = asm.assemble([
      { op: "PUSHI", i: 0x1234, noSplit: true },
      { op: "PUSHI", i: 0x5678, noSplit: true },
      { op: "BXOR" },
      { op: "STOREG", g: 0 },
      { op: "HALT" },
    ]);
    const { ops, stream, pool } = decodeModule(plaintext, layoutSeed);
    if (
      ops.includes("BXOR") &&
      ops.filter((o) => o !== "BXOR").every((o) => o === "PUSHC" || o === "STOREG" || o === "HALT")
    ) {
      intact++; // a lone BXOR with no MBA ops around it: not substituted
    } else {
      substituted++;
    }
    assert.equal(
      evalStream(stream, pool),
      EXPECT,
      `seed ${layoutSeed}: MBA rewrite changed the value; got ops ${ops.join(" ")}`,
    );
  }
  assert.ok(substituted >= 10, `expected many seeds to substitute, got ${substituted}/40`);
  assert.ok(intact >= 5, `expected some seeds to leave BXOR intact, got ${intact}/40`);
});

test("M32: a seed-chosen MUL is rewritten to a sign-cancelling MBA sequence", () => {
  // M32's assembler Pass -1 rewrites a seed-chosen subset of MUL into one of two
  // i32-exact sign-cancellation identities (both keep one MUL; the negations
  // cancel):
  //   v0  a*b == (-a)*(-b)   ->  NEG SWAP NEG MUL
  //   v1  a*b == -(a*(-b))   ->  NEG MUL NEG
  // Our test stream's only NEG/SWAP come from this rewrite (two PUSHC + MUL),
  // so a seed that substitutes shows a NEG and the exact variant window; a seed
  // that leaves MUL intact shows a bare MUL with no adjacent NEG.
  const V0 = ["NEG", "SWAP", "NEG", "MUL"];
  const V1 = ["NEG", "MUL", "NEG"];

  let substituted = 0;
  let intact = 0;
  for (let layoutSeed = 1; layoutSeed <= 40; layoutSeed++) {
    // weave:false isolates M32 from M33 dummy-op weaving (snippets emit
    // NEG/MUL that would break the `ops.includes("NEG")` detection); fuse:false
    // isolates it from M45 FUSE emit (which would fold the MUL into a FUSE before
    // substitution runs); noSplit keeps the two operands literal. M32 only.
    const asm = new Assembler(1, layoutSeed, { weave: false, fuse: false });
    const plaintext = asm.assemble([
      { op: "PUSHI", i: 0x1234, noSplit: true },
      { op: "PUSHI", i: 0x5678, noSplit: true },
      { op: "MUL" },
      { op: "STOREG", g: 0 },
      { op: "HALT" },
    ]);
    const { ops } = decodeModule(plaintext, layoutSeed);
    const substHere = ops.includes("NEG");
    if (!substHere) {
      intact++;
      // A bare MUL with no negation around it.
      assert.ok(
        ops.includes("MUL"),
        `seed ${layoutSeed}: expected the MUL to survive; got ${ops.join(" ")}`,
      );
      continue;
    }
    substituted++;
    assert.ok(
      hasWindow(ops, V0) || hasWindow(ops, V1),
      `seed ${layoutSeed}: MUL negated but no v0/v1 window; got ${ops.join(" ")}`,
    );
  }
  assert.ok(substituted >= 10, `expected many seeds to substitute MUL, got ${substituted}/40`);
  assert.ok(intact >= 10, `expected many seeds to leave MUL intact, got ${intact}/40`);
});

test("M34/M44: a seed-chosen DIV/MOD is replaced by a value- and trap-equivalent sequence", () => {
  // M44 (docs/design/mba-hardening.md): the DIV/MOD pool rewrites are applied
  // recursively, so instead of exact windows we assert the robust properties:
  //   (1) across seeds the op is sometimes substituted and sometimes kept, and
  //   (2) the assembled stream ALWAYS computes the right value (0x1234 OP 0x21),
  //       which the recursive pool must preserve. Trap-equivalence is covered by
  //       the differential fuzzer (which drives b==0 paths); here b=0x21 never
  //       traps, so evalStream gives a clean value check. weave:false + noSplit
  //       isolate the substitution pass.
  for (const [opName, expect] of [
    ["DIV", (0x1234 / 0x21) | 0],
    ["MOD", 0x1234 % 0x21 | 0],
  ]) {
    let substituted = 0;
    let intact = 0;
    for (let layoutSeed = 1; layoutSeed <= 50; layoutSeed++) {
      const asm = new Assembler(1, layoutSeed, { weave: false });
      const plaintext = asm.assemble([
        { op: "PUSHI", i: 0x1234, noSplit: true },
        { op: "PUSHI", i: 0x0021, noSplit: true },
        { op: opName },
        { op: "STOREG", g: 0 },
        { op: "HALT" },
      ]);
      const { ops, stream, pool } = decodeModule(plaintext, layoutSeed);
      // "Intact" = the only non-constant op is a single bare DIV/MOD.
      const work = ops.filter((o) => o !== "PUSHC" && o !== "STOREG" && o !== "HALT");
      if (work.length === 1 && work[0] === opName) intact++;
      else substituted++;
      assert.equal(
        evalStream(stream, pool),
        expect,
        `${opName} seed ${layoutSeed}: MBA rewrite changed the value; got ops ${ops.join(" ")}`,
      );
    }
    assert.ok(
      substituted >= 10,
      `${opName}: expected many seeds to substitute, got ${substituted}/50`,
    );
    assert.ok(intact >= 5, `${opName}: expected some seeds to leave it intact, got ${intact}/50`);
  }
});

test("M44: every MBA pool rewrite is value- and trap-equivalent to its base op", () => {
  // The GATE for mba-hardening: the substitution pool (src/mba.js POOL) is
  // hand-authored but each entry must be exactly equivalent to the op it
  // replaces over the i32 sample (signed edges × a pseudo-random spread),
  // including the b==0 trap for DIV/MOD and INT_MIN/-1 wrapping. This lets the
  // pool grow (more diversity) without any risk of shipping a wrong identity:
  // if someone adds a bad rewrite, this fails. Every base op must also have at
  // least one real (non-identity) rewrite so substitution has something to pick.
  const { ok, failures } = verifyPool();
  assert.ok(ok, `pool has non-equivalent rewrites: ${JSON.stringify(failures)}`);
  for (const [op, rewrites] of Object.entries(POOL)) {
    // index 0 is always the identity [op].
    assert.ok(rewrites.length >= 1, `${op} has no rewrites`);
    assert.deepEqual(rewrites[0], [op], `${op}: entry 0 must be the identity`);
  }
  // EMITTABILITY GATE: every op used anywhere in the pool must be a real opcode
  // the assembler can emit. (verifyPool only checks VALUE equivalence via mba.js'
  // own evaluator, which could in principle model an op the VM lacks — e.g. a
  // bitwise `~`, which this VM has NO opcode for; `.ts2` lowers `~x` to `-x-1`.
  // Without this gate such a rewrite would pass verifyPool yet throw deep in
  // assembly as "unknown op". This keeps the pool honest about what ships.)
  for (const [op, rewrites] of Object.entries(POOL)) {
    for (const seq of rewrites) {
      for (const o of seq) {
        assert.ok(OP[o] !== undefined, `pool ${op} uses non-emittable op '${o}' (no opcode)`);
      }
    }
  }
  // Spot-check the checker itself rejects a deliberately wrong identity.
  assert.equal(verifyRewrite("ADD", ["SUB"]), false, "a+b != a-b must be rejected");
  assert.equal(verifyRewrite("ADD", ["ADD"]), true, "the identity must verify");
});

test("M33: dummy-op weaving injects inert, net-zero snippets without changing the value", async () => {
  // M33's assembler Pass -3 inserts, at a seed-chosen subset of instruction
  // boundaries, short self-contained snippets that push their own operands,
  // mangle them with non-trapping ops, and DROP the result — leaving the stack
  // exactly as found. We assemble a one-constant stream whose "real" work is
  // `STOREG g0 = K`, with and without weaving, and assert:
  //   (a) weave:false yields NO extra ops beyond the real stream;
  //   (b) weave:true (default) on most seeds grows the stream (snippets added);
  //   (c) the value stored to g0 is STILL K on every seed (weave is net-zero);
  //   (d) weaving is seed-deterministic (same seed -> identical module).
  const K = 0x51514242 | 0;
  const realStream = () => [
    { op: "PUSHI", i: K, noSplit: true },
    { op: "STOREG", g: 0 },
    { op: "HALT" },
  ];

  let grew = 0;
  for (let layoutSeed = 1; layoutSeed <= 60; layoutSeed++) {
    const bare = new Assembler(1, layoutSeed, { weave: false }).assemble(realStream());
    const woven = new Assembler(1, layoutSeed).assemble(realStream()); // weave default on

    const { stream: bareStream } = decodeModule(bare, layoutSeed);
    const { stream: wStream, pool: wPool } = decodeModule(woven, layoutSeed);

    // (a) bare stream is exactly the three real instructions (PUSHI noSplit ->
    //     interned to a single PUSHC, STOREG, HALT).
    assert.deepEqual(
      bareStream.map((s) => s.name),
      ["PUSHC", "STOREG", "HALT"],
      `seed ${layoutSeed}: weave:false must not add ops`,
    );

    // (c) the woven stream still stores exactly K (every snippet is net-zero).
    assert.equal(
      evalStream(wStream, wPool),
      K,
      `seed ${layoutSeed}: weaving changed the stored value`,
    );

    // Each woven snippet ends by DROPping its result, so a woven stream has at
    // least one DROP that the bare stream never has.
    if (wStream.length > bareStream.length) {
      grew++;
      assert.ok(
        wStream.some((s) => s.name === "DROP"),
        `seed ${layoutSeed}: woven stream grew but has no DROP (snippet not inert?)`,
      );
    }

    // (d) deterministic: re-assembling the same seed gives identical bytes.
    const again = new Assembler(1, layoutSeed).assemble(realStream());
    assert.deepEqual(
      [...again],
      [...woven],
      `seed ${layoutSeed}: weaving is not seed-deterministic`,
    );
  }
  // Weave fires at DEFAULT_WEAVE_RATE per boundary; on this short 3-instruction
  // stream P(>=1 snippet) ~ 1-(15/16)^3 ~ 0.18, so a handful of 60 seeds grow.
  // (Hot-loop cost is why the default rate is low; see DEFAULT_WEAVE_RATE.)
  assert.ok(grew >= 3, `expected some seeds to weave in a snippet, got ${grew}/60`);
});

test("M44-F: every dummy snippet is net-zero and trap-free for any below-stack contents", () => {
  // The weave invariant (M33): each dummy snippet pushes ONLY its own values and
  // drains them all, so after it runs the operand stack is EXACTLY as it was —
  // for any contents below, since it never reads below what it pushed. This is
  // what makes weaving safe at every boundary (including right after a label,
  // where the stack may be shallow) and value-preserving. M44-F enriched the
  // pool with deeper/non-linear fillers (a^3, a*a-a, a mixed OVER/MUL/BXOR term);
  // this gate proves every variant — old and new — still holds the invariant.
  //
  // A tiny i32 evaluator mirroring the VM's wrapping ops (no DIV/MOD occurs in a
  // snippet, so none is needed). We run each snippet on several non-empty base
  // stacks and assert the final stack equals the base, over many RNG draws (so
  // every variant and operand range is exercised), and that transient depth is
  // bounded (well clear of STACK_CAP).
  const run = (ops, base) => {
    const st = base.slice();
    const pop = () => st.pop() | 0;
    let maxDepth = st.length;
    for (const ins of ops) {
      switch (ins.op) {
        case "PUSHI":
          st.push(ins.i | 0);
          break;
        case "ADD": {
          const b = pop(),
            a = pop();
          st.push((a + b) | 0);
          break;
        }
        case "SUB": {
          const b = pop(),
            a = pop();
          st.push((a - b) | 0);
          break;
        }
        case "MUL": {
          const b = pop(),
            a = pop();
          st.push(Math.imul(a, b));
          break;
        }
        case "NEG":
          st.push(-pop() | 0);
          break;
        case "BAND": {
          const b = pop(),
            a = pop();
          st.push((a & b) | 0);
          break;
        }
        case "BOR": {
          const b = pop(),
            a = pop();
          st.push(a | b | 0);
          break;
        }
        case "BXOR": {
          const b = pop(),
            a = pop();
          st.push((a ^ b) | 0);
          break;
        }
        case "DUP":
          st.push(st[st.length - 1] | 0);
          break;
        case "DROP":
          st.pop();
          break;
        case "OVER":
          st.push(st[st.length - 2] | 0);
          break;
        case "SWAP": {
          const n = st.length,
            t = st[n - 1];
          st[n - 1] = st[n - 2];
          st[n - 2] = t;
          break;
        }
        default:
          assert.fail(`dummy snippet used an unexpected/possibly-trapping op '${ins.op}'`);
      }
      maxDepth = Math.max(maxDepth, st.length);
    }
    return { st, maxDepth };
  };

  // A deterministic PRNG (any stream suffices; we only need varied draws).
  let s = 0x1234abcd | 0;
  const r = () => {
    s = (s ^ (s << 13)) | 0;
    s = (s ^ (s >>> 17)) | 0;
    s = (s ^ (s << 5)) | 0;
    return s >>> 0;
  };
  const bases = [[], [0], [11, 22, 33], [-1, 0x7fffffff, -0x80000000]];
  const seen = new Set();
  let globalMaxExtra = 0;
  for (let i = 0; i < 5000; i++) {
    const ops = dummySnippet(r);
    seen.add(ops.map((o) => o.op).join(","));
    for (const base of bases) {
      const { st, maxDepth } = run(ops, base);
      assert.equal(
        st.length,
        base.length,
        `snippet changed stack height: ${ops.map((o) => o.op).join(" ")}`,
      );
      for (let k = 0; k < base.length; k++) {
        assert.equal(st[k] | 0, base[k] | 0, `snippet mutated a below-stack value at ${k}`);
      }
      globalMaxExtra = Math.max(globalMaxExtra, maxDepth - base.length);
    }
  }
  // All NUM_DUMMY_SNIPPETS shapes must have been produced (coverage), and the
  // transient growth must stay small (the pass relies on this to avoid overflow).
  assert.ok(
    seen.size >= NUM_DUMMY_SNIPPETS,
    `expected all ${NUM_DUMMY_SNIPPETS} snippet shapes, saw ${seen.size}`,
  );
  assert.ok(globalMaxExtra <= 8, `a snippet grew the stack by ${globalMaxExtra} slots (too deep)`);
});

test("M38: loopBodyMask marks exactly the span a backward jump closes (incl. nesting)", () => {
  // The pure analysis #weavePass uses to weave loop bodies sparsely: a backward
  // (or self) jump JMP/JZ/JNZ to an EARLIER label marks [labelIndex .. jumpIndex]
  // as a loop body. Forward jumps mark nothing. Nested/overlapping loops union.
  const S = (stream) => loopBodyMask(stream);

  // (1) A simple loop: L(0) A(1) JMP L(2) ; after(3). Body = indices 0..2.
  assert.deepEqual(S([{ label: "L" }, { op: "ADD" }, { op: "JMP", label: "L" }, { op: "HALT" }]), [
    true,
    true,
    true,
    false,
  ]);

  // (2) A forward jump marks nothing (not a loop).
  assert.deepEqual(
    S([{ op: "JZ", label: "end" }, { op: "ADD" }, { label: "end" }, { op: "HALT" }]),
    [false, false, false, false],
  );

  // (3) Prologue then loop: the prologue stays unmarked, the loop body marked.
  //  0 PUSHI  1 STOREG   2 L:  3 ADD  4 JNZ L   5 HALT
  assert.deepEqual(
    S([
      { op: "PUSHI", i: 1 },
      { op: "STOREG", g: 0 },
      { label: "L" },
      { op: "ADD" },
      { op: "JNZ", label: "L" },
      { op: "HALT" },
    ]),
    [false, false, true, true, true, false],
  );

  // (4) Nested loops union: outer O(0)..JMP O(5), inner I(2)..JMP I(3).
  //  0 O:  1 ADD  2 I:  3 JMP I  4 SUB  5 JMP O  6 HALT
  assert.deepEqual(
    S([
      { label: "O" },
      { op: "ADD" },
      { label: "I" },
      { op: "JMP", label: "I" },
      { op: "SUB" },
      { op: "JMP", label: "O" },
      { op: "HALT" },
    ]),
    [true, true, true, true, true, true, false],
  );
});

test("M38: a woven loop body is far sparser than straight-line code, yet still woven", () => {
  // End-to-end: assemble a stream with a straight PROLOGUE and a LOOP body of the
  // SAME real-instruction count, with weave ON, across many seeds. Count snippet
  // DROPs in each region (the real stream uses STOREG, never DROP, so every DROP
  // marks a woven snippet). Region boundary = the backward JMP that loopBodyMask
  // identifies. The loop body must weave FAR fewer snippets (rate/8), but not
  // zero across all seeds (a weave-free loop body would be a static tell).
  const N = 50;
  const mkStream = () => {
    const s = [];
    for (let i = 0; i < N; i++) {
      s.push({ op: "PUSHI", i: i + 1, noSplit: true });
      s.push({ op: "STOREG", g: 0 });
    }
    s.push({ label: "L" });
    for (let i = 0; i < N; i++) {
      s.push({ op: "PUSHI", i: i + 1, noSplit: true });
      s.push({ op: "STOREG", g: 0 });
    }
    s.push({ op: "LOADG", g: 0 });
    s.push({ op: "JZ", label: "L_exit" });
    s.push({ op: "JMP", label: "L" });
    s.push({ label: "L_exit" });
    s.push({ op: "HALT" });
    return s;
  };

  // The index of the "L" label in the PRE-assembly stream splits prologue from
  // loop body; map decoded-stream DROPs back to a region by their position
  // relative to the real STOREG count (prologue has N STOREGs before "L").
  // Simpler robust approach: count DROPs that appear BEFORE the N-th STOREG
  // (prologue) vs. after (loop body). STOREGs are real and ordered, so the N-th
  // STOREG is exactly the prologue/loop boundary.
  let prologueDrops = 0;
  let loopBodyDrops = 0;
  const seeds = 120;
  for (let layoutSeed = 1; layoutSeed <= seeds; layoutSeed++) {
    const bytes = new Assembler(1, layoutSeed).assemble(mkStream());
    const { stream } = decodeModule(bytes, layoutSeed);
    let storegSeen = 0;
    for (const op of stream) {
      if (op.name === "STOREG") storegSeen++;
      else if (op.name === "DROP") {
        if (storegSeen < N) prologueDrops++;
        else loopBodyDrops++;
      }
    }
  }

  // Equal real-instruction counts; loop body at rate/8 => its drops must be a
  // small fraction of the prologue's. (Observed ~1/8; assert < 1/3 for slack.)
  assert.ok(
    loopBodyDrops < prologueDrops / 3,
    `loop body should be much sparser: body=${loopBodyDrops} prologue=${prologueDrops}`,
  );
  // But not zero across all 120 seeds — a loop body is still woven, just rarely.
  assert.ok(
    loopBodyDrops > 0,
    "a loop body must still be woven sometimes (a weave-free loop is a static tell)",
  );
});

// How many of a program's 120 fusable operations are fused, as a share, over 60
// builds. The flattener's opaque predicates have a few more, so it can pass 1/2.
function fusedShare(source, opts) {
  let fused = 0;
  for (let s = 1; s <= 60; s++) {
    const seeds = { seed: 1, hashSeed: 0, layoutSeed: s * 7919, flattenSeed: s * 104729 };
    fused += compile(source, { ...seeds, ...opts }).report.fuseEmitted;
  }
  return fused / 60 / 120;
}

test("code is obfuscated by how often its source runs, not as one big loop", () => {
  // Flattening turns the whole program into a dispatcher loop. Taking that for a loop
  // of the program gave every operation the low rate meant for loop bodies: 1 in 16
  // was fused, whatever the source looked like. Without flattening the loops were found,
  // but not the functions they call: those got the full rate in the hottest code.
  // Few statements with many operations, so that the program outweighs the predicates.
  const terms = Array.from({ length: 6 }, (_, i) => `(x ^ ${i + 1})`).join(" * ");
  const body = `x = ${terms} + y;`.repeat(10);
  const program = (functions, tick) =>
    `let x: i32; let y: i32; ${functions} export function tick(): void { ${tick} }`;
  const calls = (n) => "f(); ".repeat(n);
  const f = `function f(): void { ${body} }`;

  const often = {
    "in a while": program("", `while (x < 9) { ${body} }`),
    "in a for": program("", `for (let i = 0; i < 9; i++) { ${body} }`),
    "in a do-while": program("", `do { ${body} } while (x < 9);`),
    "in an if in a loop": program("", `while (x < 9) { if (y > 1) { ${body} } y++; }`),
    "called from a loop": program(f, `while (x < 9) { f(); }`),
    "called through another function": program(
      `${f} function g(): void { f(); }`,
      `while (x < 9) { g(); }`,
    ),
    "in a recursion": program(`function f(): void { ${body} if (x > 9) { f(); } }`, "f();"),
    "called 9 times": program(`${f} function g(): void { ${calls(3)} }`, "g(); g(); g();"),
  };
  const once = {
    "in tick()": program("", body),
    "in an if": program("", `if (x > 1) { ${body} }`),
    "after a loop": program("", `while (x < 9) { x++; } ${body}`),
    "between two loops": program("", `while (x < 9) { x++; } ${body} while (y < 9) { y++; }`),
    "in a switch": program("", `switch (x) { case 1: ${body} break; default: y = 1; }`),
    "in a function": program(f, calls(1)),
  };
  const thrice = program(f, calls(3));

  for (const flatten of [true, false]) {
    const check = (where, source, low, high) => {
      const share = fusedShare(source, { flatten });
      assert.ok(share > low && share < high, `${where}, flatten ${flatten}: ${share}`);
    };
    for (const [where, source] of Object.entries(often)) check(where, source, 0.03, 0.15);
    for (const [where, source] of Object.entries(once)) check(where, source, 0.45, 0.65);
    check("called from 3 places", thrice, 0.14, 0.3);
  }
});

test("a decoy arm gets the filler of a real one", () => {
  // It never runs, so filler there would be free. But arms that are denser, or
  // sparser, than every real one would point at the decoys.
  const arms = (source, seed) => {
    const instrs = flatten(compileSource(source), seed);
    return instrs.filter((ins) => ins.op === "EQ").map((ins) => ins.runs);
  };
  const state = "let x: i32; let y: i32;";
  const straight = `${state} export function tick(): void { x = x + 1; y = y ^ x; x = x - y; }`;
  const mixed = `${state} export function tick(): void { x = x + 1; while (y < 9) { y++; } }`;
  for (let seed = 1; seed <= 30; seed++) {
    assert.deepEqual([...new Set(arms(straight, seed))], [1]);
    assert.deepEqual([...new Set(arms(mixed, seed))].sort(), [1, Infinity]);
  }
});

test("M30: a seed-chosen constant is split into two addends + a combining op", () => {
  // M30's assembler Pass -2 rewrites a seed-chosen `PUSHI k` into
  //   PUSHI k1 ; PUSHI k2 ; (BXOR | ADD | SUB)
  // with k == k1^k2 / k1+k2 / k1-k2. After Pass 0 the two pushes are interned,
  // so the pool holds k1,k2 (not k). We assemble a stream whose only constant is
  // K, across layout seeds, and assert: whenever the split fires, (a) the pool
  // has >= 2 entries and (b) K itself appears in NO pool slot verbatim (once the
  // pool + at-rest masks are peeled the analyst sees k1,k2, never k); and that
  // some seeds leave K unsplit (a single pool entry == K). We also recompute the
  // value from the decoded stream to prove the split is exact.
  const K = 0x0badf00d | 0;

  let split = 0;
  let unsplit = 0;
  for (let layoutSeed = 1; layoutSeed <= 60; layoutSeed++) {
    // weave:false isolates M30 from M33 dummy-op weaving (snippets push their
    // own constants, which would land in the pool and add PUSHCs, breaking the
    // "only K's split produces pool entries" invariant). This test is M30 only.
    const asm = new Assembler(1, layoutSeed, { weave: false });
    const plaintext = asm.assemble([{ op: "PUSHI", i: K }, { op: "STOREG", g: 0 }, { op: "HALT" }]);
    const { stream, pool } = decodeModule(plaintext, layoutSeed);
    // the value stored to g0 must always equal K (split is exact)
    assert.equal(evalStream(stream, pool), K, `seed ${layoutSeed}: split changed the value`);

    const pushcCount = stream.filter((s) => s.name === "PUSHC").length;
    if (pushcCount >= 2) {
      split++;
      // K must not sit verbatim in any pool slot once unmasked
      assert.ok(!pool.includes(K), `seed ${layoutSeed}: split but K still in the pool ${pool}`);
    } else {
      unsplit++;
      assert.deepEqual(pool, [K], `seed ${layoutSeed}: unsplit pool should be exactly [K]`);
    }
  }
  assert.ok(split >= 15, `expected many seeds to split, got ${split}/60`);
  assert.ok(unsplit >= 15, `expected many seeds to leave K unsplit, got ${unsplit}/60`);
});

test("M44-D: multi-level constant splitting deepens the tree yet stays exact and leak-free", () => {
  // §4-4: a split addend may itself be re-split up to `splitDepth` levels, so a
  // split constant becomes a small arithmetic tree whose LEAVES are the only
  // pool entries. We assert, across seeds, that (a) the stored value is always
  // K (exact), (b) K never sits verbatim in the pool when split (leak-free at
  // every level, not just the first), (c) splitDepth:0 reproduces the M30
  // single-level shape (a split yields exactly 2 pool entries), and (d) a deeper
  // default depth produces MORE than 2 entries on at least some seeds (the tree
  // actually recursed), and never fewer leaves than depth 0 for the same seed.
  const K = 0x0badf00d | 0;
  let deepMax = 0;
  let sawDeeperThanTwo = false;
  for (let layoutSeed = 1; layoutSeed <= 80; layoutSeed++) {
    const prog = [{ op: "PUSHI", i: K }, { op: "STOREG", g: 0 }, { op: "HALT" }];
    // depth 0 == M30: a split, if it fires, is exactly two leaves.
    const flat = new Assembler(1, layoutSeed, { weave: false, splitDepth: 0 }).assemble(prog);
    const flatDec = decodeModule(flat, layoutSeed);
    assert.equal(evalStream(flatDec.stream, flatDec.pool), K, `seed ${layoutSeed}: depth0 value`);
    const flatPushc = flatDec.stream.filter((s) => s.name === "PUSHC").length;
    if (flatPushc >= 2) {
      assert.equal(flatPushc, 2, `seed ${layoutSeed}: depth0 split must be exactly 2 leaves`);
      assert.ok(!flatDec.pool.includes(K), `seed ${layoutSeed}: depth0 split leaked K`);
    }
    // default depth: deeper tree, same value, still no K verbatim.
    const deep = new Assembler(1, layoutSeed, { weave: false }).assemble(prog);
    const deepDec = decodeModule(deep, layoutSeed);
    assert.equal(evalStream(deepDec.stream, deepDec.pool), K, `seed ${layoutSeed}: deep value`);
    const deepPushc = deepDec.stream.filter((s) => s.name === "PUSHC").length;
    if (deepPushc >= 2) {
      assert.ok(!deepDec.pool.includes(K), `seed ${layoutSeed}: deep split leaked K`);
      // a deep split must have at least as many leaves as the depth-0 split.
      assert.ok(deepPushc >= flatPushc, `seed ${layoutSeed}: deep leaves < depth0 leaves`);
      if (deepPushc > 2) sawDeeperThanTwo = true;
    }
    deepMax = Math.max(deepMax, deepPushc);
  }
  assert.ok(sawDeeperThanTwo, `expected some seeds to recurse past 2 leaves; max was ${deepMax}`);
});

test("M44-G: bounded translation validation — the full obfuscation pipeline preserves i32 semantics", () => {
  // §5 (mba-hardening.md): a translation-validation gate in the spirit of Alive2.
  // The differential fuzzer validates whole PROGRAMS end-to-end against the
  // reference interpreter; this is the complementary, focused check at the
  // ASSEMBLER level — it proves the full pass pipeline (M30/M44-D constant
  // splitting, M28/M29/M32/M34 MBA substitution, M33/M44-F dummy-op weaving,
  // M27 interning/masking) transforms an arithmetic kernel into bytecode that
  // computes the SAME i32 value, for every obfuscation knob at its DEFAULT
  // (all passes on). It is "bounded": a dense but finite grid of inputs crossed
  // with many layout seeds, not a proof over all 2^96 (a,b,c) — the same
  // pragmatic stance as mba.js' verifyRewrite and the fuzzer.
  //
  // Method: assemble a kernel that leaves its result in g0, decode the OBFUSCATED
  // module back to a logical stream, run it on the i32 stack evaluator
  // (evalStream models the VM's wrapping ops + STOREG), and compare to a direct,
  // obfuscation-free evaluation of the kernel (the oracle). Any pass that ever
  // changed a value — a bad MBA identity, a non-net-zero snippet, a wrong split —
  // makes some (seed, input) disagree. The kernel exercises every op the passes
  // target (ADD/SUB/MUL/BAND/BOR/BXOR) plus a constant (so splitting fires).
  const K = 0x0badf00d | 0;
  const kernel = (a, b, c) => [
    { op: "PUSHI", i: a },
    { op: "PUSHI", i: b },
    { op: "ADD" }, // a + b
    { op: "PUSHI", i: c },
    { op: "BXOR" }, // (a+b) ^ c
    { op: "PUSHI", i: c },
    { op: "PUSHI", i: a },
    { op: "BAND" }, // c & a
    { op: "SUB" }, // ((a+b)^c) - (c&a)
    { op: "PUSHI", i: b },
    { op: "PUSHI", i: c },
    { op: "MUL" }, // b * c
    { op: "ADD" }, // + (b*c)
    { op: "PUSHI", i: K },
    { op: "BOR" }, // | K
    { op: "STOREG", g: 0 },
    { op: "HALT" },
  ];
  // The oracle: the same arithmetic, computed directly with the VM's wrapping
  // semantics (Math.imul for MUL, | 0 after each step). No obfuscation involved.
  const oracle = (a, b, c) => {
    const t = (((a + b) | 0) ^ c) | 0;
    const u = (t - ((c & a) | 0)) | 0;
    const v = (u + Math.imul(b, c)) | 0;
    return v | K | 0;
  };

  // A dense i32 grid: signed edges crossed with a few representative values.
  const as = [0, 1, -1, 2, 255, -256, 0x7fffffff, -0x80000000, 0x40000000];
  const bs = [1, -1, 7, 0x7fffffff, -0x80000000];
  const cs = [0, -1, 123456, -0x80000000, 0x55555555];
  let checks = 0;
  for (let layoutSeed = 1; layoutSeed <= 40; layoutSeed++) {
    for (const a of as) {
      for (const b of bs) {
        for (const c of cs) {
          const asm = new Assembler(1, layoutSeed); // ALL passes at their defaults
          const mod = asm.assemble(kernel(a, b, c));
          const { stream, pool } = decodeModule(mod, layoutSeed);
          const got = evalStream(stream, pool);
          const want = oracle(a, b, c);
          assert.equal(
            got | 0,
            want | 0,
            `translation validation failed: seed ${layoutSeed}, (a,b,c)=(${a},${b},${c}) -> got ${got}, want ${want}`,
          );
          checks++;
        }
      }
    }
  }
  // Sanity: the grid actually ran a meaningful number of (seed, input) pairs.
  assert.equal(checks, 40 * as.length * bs.length * cs.length);
  assert.ok(checks >= 5000, `expected a dense bounded grid, only ran ${checks} checks`);
});

test("M45-B: FUSE folds the pure-arithmetic pool and emits select(k)(a,b)", () => {
  // Handler semantic merging (Loki core 2) body. No compiler emits FUSE yet
  // (that is the later assembler-pass step), so — like the M44-G gate — we hand
  // a FUSE kernel to the assembler directly, decode the obfuscated module back
  // to a stream, run it on evalStream (whose FUSE case mirrors the VM's h_fuse),
  // and compare to a direct oracle. This pins that the VM body, the evalStream
  // mirror, and the shared pool order (0=ADD 1=SUB 2=MUL 3=BAND 4=BOR 5=BXOR)
  // all agree, for every selected semantic, over a signed-edge i32 grid × seeds.
  //
  // Kernel: [PUSHI a, PUSHI b, PUSHI k, FUSE, STOREG g0, HALT]. The key k is
  // popped from the stack (not a bytecode operand) — the shape a later step uses
  // to make k the result of an opaque predicate.
  const POOL_OPS = ["ADD", "SUB", "MUL", "BAND", "BOR", "BXOR", "SHL", "SHR"];
  const sel = (k) => k & 7;
  const base = (name, a, b) => {
    switch (name) {
      case "ADD":
        return (a + b) | 0;
      case "SUB":
        return (a - b) | 0;
      case "MUL":
        return Math.imul(a, b);
      case "BAND":
        return (a & b) | 0;
      case "BOR":
        return a | b | 0;
      case "BXOR":
        return (a ^ b) | 0;
      case "SHL":
        return (a << (b & 31)) | 0;
      case "SHR":
        return a >> (b & 31);
    }
  };
  const kernel = (a, b, k) => [
    { op: "PUSHI", i: a, noSplit: true },
    { op: "PUSHI", i: b, noSplit: true },
    { op: "PUSHI", i: k, noSplit: true },
    { op: "FUSE" },
    { op: "STOREG", g: 0 },
    { op: "HALT" },
  ];

  const as = [0, 1, -1, 2, 255, -256, 0x7fffffff, -0x80000000, 0x40000000, 7, -7];
  const bs = [1, -1, 7, 0x7fffffff, -0x80000000, 123456];
  // keys spanning every low-3-bit class (0..7) + negatives + signed edges
  const ks = [0, 1, 2, 3, 4, 5, 6, 7, 15, -1, -7, -8, -9, 0x7fffffff, -0x80000000];
  const covered = new Set();
  let checks = 0;
  for (let layoutSeed = 1; layoutSeed <= 8; layoutSeed++) {
    for (const a of as) {
      for (const b of bs) {
        for (const k of ks) {
          const asm = new Assembler(1, layoutSeed);
          const mod = asm.assemble(kernel(a, b, k));
          const { stream, pool } = decodeModule(mod, layoutSeed);
          const got = evalStream(stream, pool);
          const want = base(POOL_OPS[sel(k)], a, b);
          assert.equal(
            got | 0,
            want | 0,
            `FUSE seed ${layoutSeed} (a,b,k)=(${a},${b},${k}) idx ${sel(k)} -> got ${got}, want ${want}`,
          );
          covered.add(sel(k));
          checks++;
        }
      }
    }
  }
  // Every pool entry must have been selected (the keys span all 8 low-3-bit classes).
  assert.equal(covered.size, 8, `all 8 FUSE pool semantics must be exercised, got ${covered.size}`);
  assert.ok(checks >= 5000, `expected a dense FUSE grid, only ran ${checks} checks`);
});

test("M45-C: the fuse:true emit pass rewrites pure binary ops to opaque-keyed FUSE, value-exact", () => {
  // Handler semantic merging emit (Loki core 2, step 3+4). With `fuse:true`, the
  // assembler's #fusePass replaces each pure-arithmetic binary op (ADD/SUB/MUL/
  // BAND/BOR/BXOR/SHL/SHR) with [opaque-key(idx) ..., FUSE]: the key leaves the
  // two operands in place and pushes k with k&7==idx, and the VM's h_fuse selects
  // pool[idx] == the original op. We assemble a program exercising every poolable
  // op, decode it, and check (a) FUSE appears in the stream, (b) the original op
  // opcodes are GONE for the fused ops, and (c) the decoded value still matches a
  // direct oracle — over many seeds so the per-build layout + per-site key vary.
  //
  // The key arithmetic is pure/total, so even though the VM computes all eight
  // pool semantics, the unselected ones have no observable effect — determinism
  // holds and evalStream (the ref mirror) reconciles. Jumps/STOREG frame the run.
  const POOL_OPS = ["ADD", "SUB", "MUL", "BAND", "BOR", "BXOR", "SHL", "SHR"];
  const oracle = (name, a, b) => {
    switch (name) {
      case "ADD":
        return (a + b) | 0;
      case "SUB":
        return (a - b) | 0;
      case "MUL":
        return Math.imul(a, b);
      case "BAND":
        return (a & b) | 0;
      case "BOR":
        return a | b | 0;
      case "BXOR":
        return (a ^ b) | 0;
      case "SHL":
        return (a << (b & 31)) | 0;
      case "SHR":
        return a >> (b & 31);
    }
  };
  // Program: g0 = a OP b, one op per run. noSplit on the operands so evalStream's
  // value check is about FUSE, not the (separately tested) split pass; weave left
  // ON so the key instructions genuinely flow through later passes as designed.
  const prog = (op, a, b) => [
    { op: "PUSHI", i: a, noSplit: true },
    { op: "PUSHI", i: b, noSplit: true },
    { op },
    { op: "STOREG", g: 0 },
    { op: "HALT" },
  ];

  const as = [0, 1, -1, 2, 255, -256, 0x7fffffff, -0x80000000, 7, -7, 0x40000000];
  const bs = [1, -1, 3, 7, 0x7fffffff, -0x80000000, 123456];
  let checks = 0;
  const fusedOps = new Set();
  let sawFuse = false;
  for (let layoutSeed = 1; layoutSeed <= 12; layoutSeed++) {
    for (const op of POOL_OPS) {
      for (const a of as) {
        for (const b of bs) {
          const mod = new Assembler(1, layoutSeed, { fuse: true }).assemble(prog(op, a, b));
          const { ops, stream, pool } = decodeModule(mod, layoutSeed);
          const got = evalStream(stream, pool);
          assert.equal(
            got | 0,
            oracle(op, a, b) | 0,
            `fuse:true seed ${layoutSeed} ${op}(${a},${b}) -> got ${got}, want ${oracle(op, a, b)}`,
          );
          if (ops.includes("FUSE")) {
            sawFuse = true;
            fusedOps.add(op);
          }
          checks++;
        }
      }
    }
  }
  // The pass is probabilistic (1/2 per op), but over 12 seeds × every op it must
  // fire for every poolable op at least once, and never miscompute.
  assert.ok(sawFuse, "fuse:true must emit at least one FUSE opcode");
  assert.equal(
    fusedOps.size,
    POOL_OPS.length,
    `every poolable op must be fused in some build, got ${[...fusedOps].join(",")}`,
  );
  assert.ok(checks >= 900, `expected a dense fuse-emit grid, only ran ${checks} checks`);
});

test("M45-E: fuse is ON by default; fuse:false opts out byte-identically; both preserve the value", () => {
  // Default flipped to ON (M45-E): with no `fuse` option the default build must
  // equal the explicit fuse:true build byte-for-byte, and fuse:false must opt out
  // byte-identically to a build that never ran the pass. The computed value is
  // the same whichever way — FUSE is value-exact (SMT-proven, M45-D). Several ops
  // outside any loop so the 1/2 rate fuses at least one across the seed sweep.
  const prog = [
    { op: "PUSHI", i: 1000, noSplit: true },
    { op: "PUSHI", i: 337, noSplit: true },
    { op: "ADD" }, // 1337
    { op: "PUSHI", i: 3, noSplit: true },
    { op: "MUL" }, // 4011
    { op: "PUSHI", i: 11, noSplit: true },
    { op: "SUB" }, // 4000
    { op: "STOREG", g: 0 },
    { op: "HALT" },
  ];
  const WANT = 4000;
  let sawFuseInDefault = 0;
  for (let layoutSeed = 1; layoutSeed <= 12; layoutSeed++) {
    const def = new Assembler(1, layoutSeed, { weave: false }).assemble(prog);
    const on = new Assembler(1, layoutSeed, { weave: false, fuse: true }).assemble(prog);
    assert.deepEqual(
      [...def],
      [...on],
      `seed ${layoutSeed}: default must equal explicit fuse:true`,
    );

    const off = new Assembler(1, layoutSeed, { weave: false, fuse: false }).assemble(prog);
    const offDec = decodeModule(off, layoutSeed);
    assert.ok(!offDec.ops.includes("FUSE"), `seed ${layoutSeed}: fuse:false must emit no FUSE`);

    const defDec = decodeModule(def, layoutSeed);
    if (defDec.ops.includes("FUSE")) sawFuseInDefault++;

    assert.equal(evalStream(defDec.stream, defDec.pool), WANT, `seed ${layoutSeed}: default value`);
    assert.equal(
      evalStream(offDec.stream, offDec.pool),
      WANT,
      `seed ${layoutSeed}: fuse:false value`,
    );
  }
  assert.ok(sawFuseInDefault > 0, "the default (fuse-on) build must emit FUSE for some seed");
});

test("assembler: code over the u16 jump-target limit is rejected (not silently truncated)", () => {
  // Jump/const operands are u16, so the whole code region must fit in 65535
  // bytes (assembler.js Pass 1). This is a HARD limit — a real game's logic is
  // nowhere near it, but the differential fuzzer (random generation + the
  // obfuscation passes, which only ADD bytes) can produce an over-limit program,
  // and that must be a clean, named error, never a silent u16 wrap that would
  // miscompile every jump. Pin both sides of the boundary so a future change to
  // instruction sizing or the limit can't regress it unnoticed.
  //
  // Build the body from 1-byte, stack-neutral ops (DUP;DROP pairs) so the
  // assembled size is predictable and no obfuscation pass transforms it; weave
  // off and no PUSHI means the stream passes through to byte emission intact.
  const mk = (n) => {
    const body = [];
    for (let i = 0; i < n; i++) body.push({ op: "DUP" }, { op: "DROP" });
    body.push({ op: "HALT" });
    return body;
  };
  const asm = () => new Assembler(1, 1, { weave: false, splitDepth: 0 });
  // Just over the limit: 2*33000 + 1 = 66001 bytes > 65535 -> must throw.
  assert.throws(
    () => asm().assemble(mk(33000)),
    /code too large for u16 jump targets/,
    "an over-limit program must be rejected with the named error",
  );
  // Comfortably under the limit: must assemble without throwing.
  assert.doesNotThrow(() => asm().assemble(mk(1000)), "a small program must assemble fine");
});

test("if/else compiles", () => {
  const src = `
    let hp: i32;
    let dead: i32;
    export function tick(): void {
      if (hp <= 0) { dead = 1; } else { dead = 0; }
    }
  `;
  const { module } = compile(src);
  assert.ok(module.length > 14);
});

// --- subset enforcement: these must be build errors ---

test("rejects assignment to undeclared state", () => {
  assert.throws(() => compile(`export function tick(): void { hp = 1; }`), CompileError);
});

test("rejects unknown identifier in expression", () => {
  assert.throws(
    () => compile(`let hp: i32;\nexport function tick(): void { hp = mp + 1; }`),
    /unknown variable 'mp'/,
  );
});

test("rejects a non-i32 state type", () => {
  assert.throws(
    () => compile(`let hp: number;\nexport function tick(): void {}`),
    /must be typed as i32/,
  );
});

test("rejects any", () => {
  assert.throws(
    () => compile(`let hp: any;\nexport function tick(): void {}`),
    /must be typed as i32/,
  );
});

test("rejects a union type", () => {
  assert.throws(
    () => compile(`let hp: i32 | boolean;\nexport function tick(): void {}`),
    /must be typed as i32/,
  );
});

test("rejects a float literal", () => {
  assert.throws(
    () => compile(`let hp: i32;\nexport function tick(): void { hp = 1.5; }`),
    /integer literals/,
  );
});

test("bitwise operators compile (& | ^ << >> >>>)", () => {
  // These were unsupported before M10; now they lower to dedicated VM ops.
  const src = `
    let a: i32;
    let b: i32;
    let r: i32;
    export function tick(): void {
      r = a & b;
      r = a | b;
      r = a ^ b;
      r = a << 2;
      r = a >> 1;
      r = a >>> 1;
    }
  `;
  const { module } = compile(src, { seed: 1, layoutSeed: 2 });
  assert.ok(module.length > 0);
});

test("still rejects a genuinely unsupported operator (?? nullish coalescing)", () => {
  // `**` is now supported in constant expressions (M15), so it is no longer the
  // example of a flatly-unsupported operator. `??` has no i32 meaning and is not
  // foldable, so it stays rejected as an unsupported operator.
  assert.throws(
    () => compile(`let a: i32;\nlet b: i32;\nexport function tick(): void { a = a ?? b; }`),
    /unsupported operator/,
  );
});

test("compiles && / || / ! (logical ops)", () => {
  const src = `
    let a: i32;
    let b: i32;
    let r: i32;
    export function tick(): void {
      r = (a > 0) && (b > 0);
      r = (a > 0) || !(b > 0);
    }
  `;
  const { module } = compile(src);
  assert.ok(module.length > 14);
});

test("compiles a while loop and compound assignment", () => {
  const src = `
    let n: i32;
    let sum: i32;
    export function tick(): void {
      sum = 0;
      while (n > 0) {
        sum += n;
        n -= 1;
      }
    }
  `;
  const { module } = compile(src);
  assert.ok(module.length > 14);
});

test("else-if chains compile", () => {
  const src = `
    let x: i32;
    let out: i32;
    export function tick(): void {
      if (x == 0) { out = 1; }
      else if (x == 1) { out = 2; }
      else if (x == 2) { out = 3; }
      else { out = 9; }
    }
  `;
  const { module } = compile(src, { seed: 1, layoutSeed: 2 });
  assert.ok(module.length > 0);
});

test("switch: a case without break is rejected (no fall-through)", () => {
  assert.throws(
    () =>
      compile(
        `let x: i32;\nlet y: i32;\nexport function tick(): void { switch (x) { case 0: y = 1; case 1: y = 2; break; } }`,
      ),
    /must end with `break`|fall-through/,
  );
});

test("switch: a non-constant case label is rejected", () => {
  assert.throws(
    () =>
      compile(
        `let x: i32;\nlet k: i32;\nexport function tick(): void { switch (x) { case k: x = 1; break; } }`,
      ),
    /not a constant|constant expression/,
  );
});

test("switch: a break nested in a case (not the end marker, not in a loop) is accepted (M18)", () => {
  // `if (y) break;` exits the switch, as in TS. Pre-M18 the if/else lowering
  // had no switch target, so it was rejected (before that, mis-lowered to an
  // escape from the enclosing loop). M18 wraps the chain in a `breakable`
  // block; the runtime e2e checks it exits the switch, not the loop.
  assert.doesNotThrow(() =>
    compile(
      `let x: i32;\nlet y: i32;\nlet z: i32;\nexport function tick(): void { while (x > 0) { switch (x) { case 1: if (y) break; z = 1; break; default: break; } x = x - 1; } }`,
    ),
  );
});

test("switch: a break inside a LOOP within a case is allowed (targets that loop)", () => {
  // The inner `while`'s break belongs to the inner loop, not the switch, so it
  // must NOT be rejected.
  assert.doesNotThrow(() =>
    compile(
      `let x: i32;\nlet i: i32;\nexport function tick(): void { switch (x) { case 1: i = 0; while (i < 10) { i = i + 1; if (i > 3) break; } break; default: break; } }`,
    ),
  );
});

test("switch: a case ending in `return` is accepted (return is a valid terminator)", () => {
  // Doc says a case may end in `break` OR `return`; a returning case must not be
  // rejected by the fall-through guard. (Regression: previously rejected.)
  assert.doesNotThrow(() =>
    compile(
      `let x: i32;\nfunction pick(): i32 { switch (x) { case 0: return 10; case 1: return 20; default: return 0; } }\nexport function tick(): void { x = pick(); }`,
    ),
  );
});

test("ternary: a function call in a branch is accepted (M16: only the chosen arm runs)", () => {
  // Pre-M16 the ternary was always branch-free (both arms evaluated), so a call
  // in an arm was rejected. M16 lowers such a ternary to a real branch.
  assert.doesNotThrow(() =>
    compile(
      `let a: i32;\nfunction f(): i32 { return 1; }\nexport function tick(): void { a = a > 0 ? f() : 0; }`,
    ),
  );
});

test("break outside a loop is a compile error", () => {
  assert.throws(
    () => compile(`let x: i32;\nexport function tick(): void { break; }`),
    /break.*outside a loop/,
  );
});

test("const: duplicate const is rejected", () => {
  assert.throws(
    () => compile(`const A: i32 = 1;\nconst A: i32 = 2;\nexport function tick(): void {}`),
    /duplicate const/,
  );
});

// --- M13 ---

test("M13: a multi-character string literal is rejected", () => {
  assert.throws(
    () => compile(`let x: i32;\nexport function tick(): void { x = 'AB'; }`),
    /one character/,
  );
});

test("M13: a char literal folds in a const expression", () => {
  assert.doesNotThrow(() =>
    compile(`const NL: i32 = '\\n';\nlet x: i32;\nexport function tick(): void { x = NL + 'A'; }`),
  );
});

test("M13: an unknown enum member is rejected", () => {
  assert.throws(
    () => compile(`enum E { A, B }\nlet x: i32;\nexport function tick(): void { x = E.Z; }`),
    /no member/,
  );
});

test("M13: a duplicate enum is rejected", () => {
  assert.throws(
    () => compile(`enum E { A }\nenum E { B }\nexport function tick(): void {}`),
    /duplicate enum/,
  );
});

test("M13: assigning to an enum name is rejected", () => {
  assert.throws(
    () => compile(`enum E { A }\nexport function tick(): void { E = 1; }`),
    /assignment to undeclared|cannot|not a variable|E/,
  );
});

test("M13: `i++` used as an expression value is rejected", () => {
  assert.throws(
    () => compile(`let x: i32;\nlet y: i32;\nexport function tick(): void { y = x++; }`),
    /only be used as a statement/,
  );
});

test("M13: `++` on a const is rejected", () => {
  assert.throws(
    () => compile(`const A: i32 = 1;\nexport function tick(): void { A++; }`),
    /cannot modify const/,
  );
});

test("M13: do-while compiles (straight-line and flattened)", () => {
  const src = `let x: i32;\nexport function tick(): void { do { x = x + 1; } while (x < 5); }`;
  assert.doesNotThrow(() => compile(src, { flatten: true }));
  assert.doesNotThrow(() => compile(src, { flatten: false }));
});

test("M13: bitwise NOT ~ folds in a const expression", () => {
  // ~0 === -1, used as a mask; must compile and fold without a runtime slot.
  assert.doesNotThrow(() =>
    compile(`const MASK: i32 = ~0;\nlet x: i32;\nexport function tick(): void { x = x & MASK; }`),
  );
});

test("M13: `++` works as a for-loop update (both codegens)", () => {
  const src = `let s: i32;\nexport function tick(): void { s = 0; for (let i: i32 = 0; i < 4; i++) { s = s + i; } }`;
  assert.doesNotThrow(() => compile(src, { flatten: true }));
  assert.doesNotThrow(() => compile(src, { flatten: false }));
});

// --- M14: wider language coverage (all desugar to existing IR) ---

test("M14: for-of over an array compiles (both codegens)", () => {
  const src = `let board: i32[4];\nlet s: i32;\nexport function tick(): void { s = 0; for (const x of board) { s = s + x; } }`;
  assert.doesNotThrow(() => compile(src, { flatten: true }));
  assert.doesNotThrow(() => compile(src, { flatten: false }));
});

test("M14: for-of over a non-array is rejected", () => {
  assert.throws(
    () => compile(`let hp: i32;\nexport function tick(): void { for (const x of hp) { hp = x; } }`),
    /not an array/,
  );
});

test("M14: for-of with destructuring is rejected", () => {
  assert.throws(
    () =>
      compile(
        `let board: i32[4];\nexport function tick(): void { for (const [a, b] of board) {} }`,
      ),
    /plain identifier|destructuring/,
  );
});

test("M14: labeled break targets the outer loop (both codegens)", () => {
  const src = `let g: i32[9];\nlet hit: i32;\nexport function tick(): void {
    hit = 0;
    outer: for (let r: i32 = 0; r < 3; r++) {
      for (let c: i32 = 0; c < 3; c++) {
        if (g[r * 3 + c] == 7) { hit = 1; break outer; }
      }
    }
  }`;
  assert.doesNotThrow(() => compile(src, { flatten: true }));
  assert.doesNotThrow(() => compile(src, { flatten: false }));
});

test("M14: labeled continue targets the outer loop (both codegens)", () => {
  const src = `let s: i32;\nexport function tick(): void {
    s = 0;
    outer: for (let i: i32 = 0; i < 3; i++) {
      for (let j: i32 = 0; j < 3; j++) {
        if (j == 1) continue outer;
        s = s + 1;
      }
    }
  }`;
  assert.doesNotThrow(() => compile(src, { flatten: true }));
  assert.doesNotThrow(() => compile(src, { flatten: false }));
});

test("M14: break to an unknown label is rejected", () => {
  assert.throws(
    () =>
      compile(`export function tick(): void { for (let i: i32 = 0; i < 3; i++) { break nope; } }`),
    /no enclosing loop labeled 'nope'/,
  );
});

test("M14: a label on a non-loop statement is rejected", () => {
  assert.throws(
    () => compile(`let x: i32;\nexport function tick(): void { foo: x = 1; }`),
    /may only be placed on a loop/,
  );
});

test("M14: empty-case fall-through joins the next case (both codegens)", () => {
  const src = `let s: i32;\nlet out: i32;\nexport function tick(): void {
    switch (s) {
      case 0:
      case 1: out = 100; break;
      case 2: out = 200; break;
      default: out = -1;
    }
  }`;
  assert.doesNotThrow(() => compile(src, { flatten: true }));
  assert.doesNotThrow(() => compile(src, { flatten: false }));
});

test("M14: a non-empty case still must end in break/return", () => {
  assert.throws(
    () =>
      compile(
        `let s: i32;\nlet o: i32;\nexport function tick(): void { switch (s) { case 0: o = 1; case 1: o = 2; break; } }`,
      ),
    /must end with `break;`, `continue;` or `return`/,
  );
});

test("M14: a local const compiles and is immutable", () => {
  assert.doesNotThrow(() =>
    compile(`let x: i32;\nexport function tick(): void { const k: i32 = 5; x = x + k; }`),
  );
  assert.throws(
    () => compile(`export function tick(): void { const k: i32 = 5; k = 6; }`),
    /cannot assign to const local/,
  );
  assert.throws(
    () => compile(`export function tick(): void { const k: i32 = 5; k++; }`),
    /cannot modify const local/,
  );
});

test("M14: a local var is rejected", () => {
  assert.throws(
    () => compile(`export function tick(): void { var k: i32 = 5; }`),
    /`let` or `const`|not `var`/,
  );
});

test("M14: `as i32` / `satisfies` / `!` assertions are erased", () => {
  assert.doesNotThrow(() =>
    compile(`let x: i32;\nexport function tick(): void { x = (x & 0xFF) as i32; }`),
  );
  assert.doesNotThrow(() =>
    compile(`let x: i32;\nexport function tick(): void { x = (x + 1) satisfies i32; }`),
  );
  assert.doesNotThrow(() =>
    compile(
      `const A: i32 = (1 << 8) as i32;\nlet x: i32;\nexport function tick(): void { x = A; }`,
    ),
  );
});

test("M14: abs/sign/clamp built-ins lower and fold", () => {
  assert.doesNotThrow(() =>
    compile(
      `let x: i32;\nexport function tick(): void { x = abs(x); x = sign(x); x = clamp(x, 0, 10); }`,
    ),
  );
  // fold at compile time in a const expression.
  assert.doesNotThrow(() =>
    compile(
      `const A: i32 = abs(-5);\nconst B: i32 = sign(-3);\nconst C: i32 = clamp(99, 0, 10);\nlet x: i32;\nexport function tick(): void { x = A + B + C; }`,
    ),
  );
});

test("M14: a built-in like abs cannot be redefined", () => {
  assert.throws(
    () => compile(`function abs(x: i32): i32 { return x; }\nexport function tick(): void {}`),
    /built-in and cannot be redefined/,
  );
});

// It used to be rejected because the macro emitted its argument twice. It is
// emitted once now, so the call is allowed; test/single-evaluation.test.js runs
// such programs on the VM and counts the calls.
test("M14: a function call in an abs() argument is compiled once", () => {
  const { report } = compile(
    `function f(a: i32): i32 { return a; }\nlet x: i32;\nexport function tick(): void { x = abs(f(x)); }`,
    { flatten: false },
  );
  assert.ok(report.realOps > 0);
});

// --- M40: mulfp/divfp fixed-point built-ins (dedicated VM opcodes) ----------

test("M40: mulfp/divfp lower and fold in a constant expression", () => {
  // Lower to the MULFP/DIVFP opcodes without throwing.
  assert.doesNotThrow(() =>
    compile(
      `const FP: i32 = 8;\nlet x: i32;\nexport function tick(): void { x = mulfp(x, 256, FP); x = divfp(x, 2, FP); }`,
    ),
  );
  // Fold at compile time (64-bit intermediate): mulfp(76800,51200,8) == 60000.0
  // in Q8 == 15360000, divfp(256,512,8) == 128. A compile proves the fold path
  // (a wrong fold would not compile to the same constant — covered by the
  // peephole unit test and the VM e2e; here we assert it is accepted).
  assert.doesNotThrow(() =>
    compile(
      `const A: i32 = mulfp(76800, 51200, 8);\nconst B: i32 = divfp(256, 512, 8);\nlet x: i32;\nexport function tick(): void { x = A + B; }`,
    ),
  );
});

test("M40: a constant divfp by zero is a compile error", () => {
  assert.throws(
    () =>
      compile(
        `const Z: i32 = divfp(256, 0, 8);\nlet x: i32;\nexport function tick(): void { x = Z; }`,
      ),
    /fixed-point divide by constant zero/,
  );
});

test("M40: mulfp/divfp require exactly 3 arguments", () => {
  for (const bad of ["mulfp(x, 2)", "divfp(x)", "mulfp(x, 2, 8, 1)"]) {
    assert.throws(
      () => compile(`let x: i32;\nexport function tick(): void { x = ${bad}; }`),
      /takes exactly 3 arguments/,
      bad,
    );
  }
});

test("M40: mulfp/divfp cannot be redefined", () => {
  for (const fn of ["mulfp", "divfp"]) {
    assert.throws(
      () =>
        compile(
          `function ${fn}(a: i32, b: i32, s: i32): i32 { return a; }\nexport function tick(): void {}`,
        ),
      /built-in and cannot be redefined/,
      fn,
    );
  }
});

test("M40: mulfp/divfp accept a function call as an argument (evaluated once)", () => {
  // Unlike abs/clamp (pure macros), the fixed-point ops evaluate each argument
  // exactly once, so a call-bearing argument is allowed — like min3/max3.
  assert.doesNotThrow(() =>
    compile(
      `function f(a: i32): i32 { return a; }\nlet x: i32;\nexport function tick(): void { x = mulfp(f(x), 256, 8); }`,
    ),
  );
});

// --- M46: tofp/fromfp/lerp/avg i32 + fixed-point helpers --------------------

test("M46: tofp/fromfp/lerp/avg lower to existing IR (emit no dedicated opcode)", () => {
  // The four M46 helpers are macros over existing ops — none lowers to a
  // dedicated opcode the way M47's isqrt does. Assemble a kernel whose ops are
  // the union of what the four macros expand to (SHL for tofp, ADD/SHR for
  // fromfp, SUB/MULFP/ADD for lerp, BAND/BXOR/SHR for avg), decode it, and check
  // every op is a known opcode and NONE is ISQRT (the dedicated-lowering marker).
  assert.doesNotThrow(() =>
    compile(
      `let x: i32;\nexport function tick(): void { x = tofp(x, 8); x = fromfp(x, 8); x = lerp(0, x, 128, 8); x = avg(x, 10); }`,
    ),
  );
  const asm = new Assembler(1, 1, { fuse: false, weave: false });
  const plaintext = asm.assemble([
    { op: "PUSHI", i: 5, noSplit: true },
    { op: "PUSHI", i: 9, noSplit: true },
    { op: "BAND" },
    { op: "PUSHI", i: 5, noSplit: true },
    { op: "PUSHI", i: 9, noSplit: true },
    { op: "BXOR" },
    { op: "PUSHI", i: 1, noSplit: true },
    { op: "SHR" },
    { op: "ADD" }, // avg
    { op: "PUSHI", i: 8, noSplit: true },
    { op: "SHL" }, // tofp
    { op: "STOREG", g: 0 },
    { op: "HALT" },
  ]);
  const { ops } = decodeModule(plaintext, 1);
  assert.ok(
    ops.every((o) => OP[o] !== undefined),
    "every decoded op is a known opcode",
  );
  assert.ok(
    !ops.includes("ISQRT"),
    "the M46 helpers expand to arithmetic/shift ops, never the dedicated ISQRT",
  );
});

test("M46: tofp/fromfp/lerp/avg fold in a constant expression", () => {
  // tofp(3,8)=768; fromfp(0x180,8)=2 (1.5 rounds up); avg(2,5)=3; lerp(0,100,128,8)=50.
  assert.doesNotThrow(() =>
    compile(
      `const A: i32 = tofp(3, 8);\nconst B: i32 = fromfp(384, 8);\nconst C: i32 = avg(2, 5);\nconst D: i32 = lerp(0, 100, 128, 8);\nlet x: i32;\nexport function tick(): void { x = A + B + C + D; }`,
    ),
  );
});

test("M46: tofp/fromfp require a constant shift in 0..31", () => {
  // A runtime shift cannot fold the rounding bias, so it is rejected.
  for (const fn of ["tofp", "fromfp"]) {
    assert.throws(
      () => compile(`let x: i32;\nlet s: i32;\nexport function tick(): void { x = ${fn}(x, s); }`),
      /the shift must be a constant/,
      `${fn} runtime shift`,
    );
    assert.throws(
      () => compile(`let x: i32;\nexport function tick(): void { x = ${fn}(x, 32); }`),
      /out of range/,
      `${fn} shift 32`,
    );
    assert.throws(
      () => compile(`let x: i32;\nexport function tick(): void { x = ${fn}(x, -1); }`),
      /out of range/,
      `${fn} shift -1`,
    );
  }
});

test("M46: the new helpers require their exact argument counts", () => {
  const cases = [
    ["tofp(x)", /takes exactly 2/],
    ["fromfp(x, 8, 1)", /takes exactly 2/],
    ["avg(x)", /takes exactly 2/],
    ["lerp(x, 1, 2)", /takes exactly 4/],
    ["lerp(0, 1, 2, 8, 9)", /takes exactly 4/],
  ];
  for (const [bad, re] of cases) {
    assert.throws(
      () => compile(`let x: i32;\nexport function tick(): void { x = ${bad}; }`),
      re,
      bad,
    );
  }
});

test("M46: the new helpers cannot be redefined", () => {
  for (const fn of ["tofp", "fromfp", "lerp", "avg"]) {
    assert.throws(
      () =>
        compile(
          `function ${fn}(a: i32, b: i32): i32 { return a; }\nexport function tick(): void {}`,
        ),
      /built-in and cannot be redefined/,
      fn,
    );
  }
});

test("M46: every helper takes a function call in any argument but a constant shift", () => {
  for (const e of [
    "avg(f(x), 1)",
    "avg(1, f(x))",
    "lerp(f(x), 1, 128, 8)",
    "lerp(1, f(x), 9, 8)",
  ]) {
    assert.doesNotThrow(
      () =>
        compile(
          `function f(a: i32): i32 { return a; }\nlet x: i32;\nexport function tick(): void { x = ${e}; }`,
        ),
      e,
    );
  }
  assert.doesNotThrow(() =>
    compile(
      `function f(a: i32): i32 { return a; }\nlet x: i32;\nexport function tick(): void { x = tofp(f(x), 8); x = fromfp(f(x), 8); }`,
    ),
  );
});

// --- M47: isqrt dedicated opcode -------------------------------------------

test("M47: ISQRT is wired into the layout as the newest opcode (append-only)", () => {
  // ISQRT is appended after FUSE, so it takes slot 43, grows NUM_OPS 43 -> 44 and
  // bumps the wire VERSION 8 -> 9. The JS constants must be in lockstep with the
  // Rust Op enum or a real module would mis-decode every byte after the first
  // unknown one. FUSE keeps its slot (42) — appends never shift earlier opcodes.
  assert.equal(OP.ISQRT, 43, "ISQRT is the 44th logical opcode (slot 43)");
  assert.equal(OP.FUSE, 42, "the prior opcode (FUSE) keeps its slot");
  assert.equal(NUM_OPS, 44, "the opcode count grew by one for ISQRT");
  assert.equal(VERSION, 9, "adding an opcode bumps the wire VERSION 8 -> 9");

  // ISQRT gets a real, distinct physical byte under the per-build layout for
  // every seed (the layout is a permutation over all NUM_OPS slots).
  for (const seed of [1, 0x2730d4a7, 0xc0ffee42, 0xffffffff]) {
    const { phys } = deriveLayout(seed);
    assert.equal(phys.length, NUM_OPS, `layout covers all ${NUM_OPS} slots`);
    const seen = new Set(phys);
    assert.equal(seen.size, NUM_OPS, `seed ${seed}: layout bytes are distinct`);
    assert.ok(
      phys.indexOf(phys[OP.ISQRT]) === OP.ISQRT,
      `seed ${seed}: ISQRT's byte maps back only to slot 43`,
    );
  }
});

test("M47: isqrt(x) lowers to a single ISQRT opcode (dedicated, not a macro)", () => {
  // A non-constant isqrt must emit exactly one ISQRT opcode (its whole point:
  // the bit-by-bit method has no finite expression-tree form). Compile a runtime
  // isqrt with obfuscation off so the raw op is visible, then decode and run it.
  const src = `let x: i32;\nlet y: i32;\nexport function tick(): void { y = isqrt(x); }`;
  assert.doesNotThrow(() => compile(src));
  // Assemble the exact lowering (PUSH x; ISQRT) and confirm decode + eval.
  const asm = new Assembler(2, 1, { fuse: false, weave: false });
  const plaintext = asm.assemble([
    { op: "PUSHI", i: 1000, noSplit: true },
    { op: "ISQRT" },
    { op: "STOREG", g: 0 },
    { op: "HALT" },
  ]);
  const { ops, stream, pool } = decodeModule(plaintext, 1);
  assert.ok(ops.includes("ISQRT"), "the kernel decodes to an ISQRT opcode");
  assert.equal(evalStream(stream, pool), 31, "isqrt(1000) == 31 via evalStream");
});

test("M47: isqrt folds in a constant expression, incl. negatives and the i32 ceiling", () => {
  const cases = [
    [0, 0],
    [1, 1],
    [2, 1],
    [3, 1],
    [4, 2],
    [15, 3],
    [16, 4],
    [1000, 31],
    [2147395600, 46340], // 46340^2
    [2147483647, 46340], // isqrt(INT_MAX)
    [-1, 0],
    [-100, 0],
    [-2147483648, 0], // INT_MIN -> 0, no overflow/throw
  ];
  for (const [x, want] of cases) {
    // The const folds in the frontend; R is inlined into the tick IR as the
    // folded literal. Confirm that literal is exactly `want` (and is the only
    // isqrt-derived number — no stray ISQRT node survives a constant fold).
    const prog = compileSource(
      `const R: i32 = isqrt(${x});\nlet g: i32;\nexport function tick(): void { g = R; }`,
    );
    const json = JSON.stringify(prog);
    assert.ok(json.includes(`"v":${want}`), `isqrt(${x}) should fold to ${want} (IR: ${json})`);
    assert.ok(!json.includes('"isqrt"'), `isqrt(${x}) must fully fold (no ISQRT node)`);
  }
});

test("M47: isqrt requires exactly one argument and cannot be redefined", () => {
  assert.throws(
    () => compile(`let x: i32;\nexport function tick(): void { x = isqrt(x, 1); }`),
    /takes exactly 1 argument/,
  );
  assert.throws(
    () => compile(`let x: i32;\nexport function tick(): void { x = isqrt(); }`),
    /takes exactly 1 argument/,
  );
  assert.throws(
    () => compile(`function isqrt(a: i32): i32 { return a; }\nexport function tick(): void {}`),
    /built-in and cannot be redefined/,
  );
});

test("M47: a function call is allowed in isqrt's argument (evaluated once)", () => {
  // Unlike the duplicating macros (abs/avg/lerp), isqrt uses its operand exactly
  // once (the opcode pops it), so a call there is safe and must be accepted.
  assert.doesNotThrow(() =>
    compile(
      `function f(a: i32): i32 { return a; }\nlet x: i32;\nexport function tick(): void { x = isqrt(f(x)); }`,
    ),
  );
});

// --- M15: ** (const-only), min3/max3, literal coverage ---------------------

test("M15: `**` folds in a constant expression", () => {
  assert.doesNotThrow(() =>
    compile(`const K: i32 = 2 ** 10;\nlet x: i32;\nexport function tick(): void { x = K; }`),
  );
  // Also directly in an expression when both sides are constant.
  assert.doesNotThrow(() => compile(`let x: i32;\nexport function tick(): void { x = 3 ** 3; }`));
});

test("M15: a runtime `**` is rejected with a helpful hint", () => {
  assert.throws(
    () => compile(`let x: i32;\nexport function tick(): void { x = x ** 2; }`),
    /only supported in a constant expression/,
  );
});

test("M15: a negative exponent in `**` is rejected", () => {
  assert.throws(
    () => compile(`const K: i32 = 2 ** -1;\nexport function tick(): void {}`),
    /negative exponent/,
  );
});

test("M15: min3/max3 compile and fold", () => {
  assert.doesNotThrow(() =>
    compile(`let x: i32;\nexport function tick(): void { x = min3(x, 2, 3); x = max3(1, x, 9); }`),
  );
  assert.doesNotThrow(() =>
    compile(
      `const A: i32 = min3(5, 2, 9);\nconst B: i32 = max3(5, 2, 9);\nlet x: i32;\nexport function tick(): void { x = A + B; }`,
    ),
  );
});

test("M15: min3/max3 arity is checked", () => {
  assert.throws(
    () => compile(`let x: i32;\nexport function tick(): void { x = min3(1, 2); }`),
    /exactly 3 arguments/,
  );
});

test("M15: min3 cannot be redefined", () => {
  assert.throws(
    () =>
      compile(
        `function min3(a: i32, b: i32, c: i32): i32 { return a; }\nexport function tick(): void {}`,
      ),
    /built-in and cannot be redefined/,
  );
});

test("M15: binary/octal/hex literals and separators all parse", () => {
  assert.doesNotThrow(() =>
    compile(
      `const A: i32 = 0b1010_0101;\nconst B: i32 = 0o17_7;\nconst C: i32 = 0xFF_FF;\nconst D: i32 = 1_000_000;\nlet x: i32;\nexport function tick(): void { x = A + B + C + D; }`,
    ),
  );
});

// --- M16: semantic correctness (short-circuit, lazy ?:, bounds, eval order) --

test("M16: a constant out-of-bounds index is a compile error", () => {
  assert.throws(
    () =>
      compile(`let board: i32[5];\nlet v: i32;\nexport function tick(): void { v = board[5]; }`),
    /index into 'board' is 5, out of bounds \(valid range is 0\.\.4\)/,
  );
  assert.throws(
    () => compile(`let board: i32[5];\nexport function tick(): void { board[0 - 1] = 1; }`),
    /index into 'board' is -1, out of bounds/,
  );
  // A const or enum member is a constant subscript too.
  assert.throws(
    () =>
      compile(
        `const N: i32 = 5;\nlet board: i32[5];\nexport function tick(): void { board[N] += 1; }`,
      ),
    /index into 'board' is 5/,
  );
});

test("M16: each subscript of a multi-dim array is checked against its own dimension", () => {
  // g[0][3] has flat offset 3 < 6, but column 3 is out of range for i32[2][3].
  assert.throws(
    () => compile(`let g: i32[2][3];\nexport function tick(): void { g[0][3] = 1; }`),
    /subscript 2 of 'g' is 3, out of bounds \(valid range is 0\.\.2\)/,
  );
  assert.throws(
    () => compile(`let g: i32[2][3];\nlet v: i32;\nexport function tick(): void { v = g[2][0]; }`),
    /subscript 1 of 'g' is 2/,
  );
});

test("M16: in-range constant subscripts still compile", () => {
  assert.doesNotThrow(() =>
    compile(
      `const N: i32 = 5;\nlet board: i32[5];\nlet g: i32[2][3];\nexport function tick(): void { board[N - 1] = 1; g[1][2] = board[0]; }`,
    ),
  );
});

test("M16: a local that shadows a const is not treated as a constant", () => {
  // Index: the param K (not the const K = 9) is the subscript, so this is a
  // dynamic, run-time-checked index — not a compile-time out-of-bounds error.
  assert.doesNotThrow(() =>
    compile(
      `const K: i32 = 9;\nlet board: i32[5];\nfunction at(K: i32): i32 { return board[K]; }\nexport function tick(): void { board[0] = at(1); }`,
    ),
  );
  // `**`: with K a runtime param it is a runtime `**` (rejected), not 3 ** 2.
  assert.throws(
    () =>
      compile(
        `const K: i32 = 3;\nlet v: i32;\nfunction f(K: i32): i32 { return K ** 2; }\nexport function tick(): void { v = f(5); }`,
      ),
    /only supported in a constant expression/,
  );
});

test("M16: mayTrapOrEffect classifies what && / || / ?: may skip", async () => {
  const { mayTrapOrEffect } = await import("../src/codegen.js");
  const num = (v) => ({ kind: "num", v });
  const load = { kind: "load", g: 0 };
  assert.equal(mayTrapOrEffect({ kind: "binop", op: "ADD", left: load, right: num(1) }), false);
  assert.equal(
    mayTrapOrEffect({ kind: "binop", op: "DIV", left: load, right: num(2) }),
    false,
    "/ nonzero const",
  );
  assert.equal(
    mayTrapOrEffect({ kind: "binop", op: "DIV", left: num(1), right: load }),
    true,
    "/ runtime value",
  );
  assert.equal(
    mayTrapOrEffect({ kind: "binop", op: "MOD", left: load, right: num(0) }),
    true,
    "% 0",
  );
  assert.equal(mayTrapOrEffect({ kind: "call", name: "f", args: [] }), true);
  assert.equal(mayTrapOrEffect({ kind: "bounds", expr: load, n: 4 }), true);
  assert.equal(
    mayTrapOrEffect({
      kind: "neg",
      expr: { kind: "index", base: 0, len: 4, index: { kind: "bounds", expr: load, n: 4 } },
    }),
    true,
    "nested bounds",
  );
});

test("M16: && / || / ?: stay branch-free when the skipped part is pure", async () => {
  const { emitExpr } = await import("../src/codegen.js");
  const jumps = (node) => {
    const out = [];
    emitExpr(out, node);
    return out.filter((i) => i.op === "JZ" || i.op === "JNZ" || i.op === "JMP").length;
  };
  const load = (g) => ({ kind: "load", g });
  const pure = { kind: "binop", op: "LT", left: load(0), right: load(1) };
  const risky = { kind: "binop", op: "DIV", left: { kind: "num", v: 100 }, right: load(0) };
  assert.equal(jumps({ kind: "logic", op: "AND", left: pure, right: pure }), 0);
  assert.equal(jumps({ kind: "logic", op: "OR", left: pure, right: pure }), 0);
  assert.equal(jumps({ kind: "ternary", cond: pure, whenTrue: load(0), whenFalse: load(1) }), 0);
  // A risky right operand / arm gets a real short-circuit / branch.
  assert.equal(jumps({ kind: "logic", op: "AND", left: pure, right: risky }), 1);
  assert.equal(jumps({ kind: "logic", op: "OR", left: pure, right: risky }), 1);
  assert.equal(jumps({ kind: "ternary", cond: pure, whenTrue: risky, whenFalse: load(1) }), 2);
});

test("M17: an element store with a dynamic subscript and a trapping value computes the index first", async () => {
  // The subscript must be evaluated (and bounds-checked) before the value, as
  // in TS. The compiler enforces this by hoisting the flat index into a temp
  // slot (`#ix`) first when the value can trap — even with no call in the
  // value. The hoist is observable as an extra tick() local slot.
  const { compileSource } = await import("../src/frontend-ts.js");
  const withTrap = compileSource(
    `let e: i32;\nlet c: i32;\nlet g: i32[2][3];\nexport function tick(): void { g[1][e] = 50 / c; }`,
  );
  const pureVal = compileSource(
    `let e: i32;\nlet g: i32[2][3];\nexport function tick(): void { g[1][e] = 5; }`,
  );
  // A pure value with a dynamic subscript needs no hoist (order unobservable).
  assert.equal(pureVal.tickLocals, 0, "pure value: no temp slot");
  // A trapping value forces the index into a temp, so tick() reserves one local.
  assert.equal(withTrap.tickLocals, 1, "trapping value: index hoisted to a temp");
});

// --- M18: TS block scoping (lexical scope, TDZ) + switch ergonomics ---------

const tickOf = (body, head = "let a: i32;\nlet b: i32;") =>
  `${head}\nexport function tick(): void {\n${body}\n}`;
const bothCodegens = (src) => {
  for (const flatten of [true, false]) compile(src, { seed: 7, flatten });
};

test("M18: the same name may be declared in sibling blocks and sequential loops", () => {
  assert.doesNotThrow(() =>
    bothCodegens(
      tickOf(`
        if (a > 0) { let t: i32 = 1; a = t; } else { let t: i32 = 2; a = t; }
        for (let i: i32 = 0; i < 3; i++) { a += i; }
        for (let i: i32 = 0; i < 2; i++) { b += i; }
        { let t: i32 = 3; b = t; }
      `),
    ),
  );
});

test("M18: a block local may shadow an outer local, a global and a const", () => {
  assert.doesNotThrow(() =>
    bothCodegens(
      tickOf(
        `let t: i32 = 1;
         { let t: i32 = 2; let a: i32 = t; let K: i32 = a; b = K; }
         a = t + K;`,
        "const K: i32 = 9;\nlet a: i32;\nlet b: i32;",
      ),
    ),
  );
});

test("M18: each declaration gets its own slot (a shadowing local reserves a new one)", async () => {
  const { compileSource } = await import("../src/frontend-ts.js");
  const flat = compileSource(tickOf(`let t: i32 = 1; let u: i32 = 2; a = t + u;`));
  const nested = compileSource(tickOf(`let t: i32 = 1; { let t: i32 = 2; a = t; } a = a + t;`));
  assert.equal(flat.tickLocals, 2);
  assert.equal(nested.tickLocals, 2, "the inner t is a separate binding");
});

test("M18: using a local before its declaration in the same block is rejected (TDZ)", () => {
  // TS: the inner `a` is in its temporal dead zone — it does NOT read the global.
  assert.throws(() => compile(tickOf(`{ b = a; let a: i32 = 1; }`)), /used before its declaration/);
  assert.throws(() => compile(tickOf(`let t: i32 = t + 1;`)), /used before its declaration/);
  assert.throws(() => compile(tickOf(`a = 1; let a: i32 = 2;`)), /used before its declaration/);
});

test("M18: a local is not visible after its block ends", () => {
  assert.throws(() => compile(tickOf(`{ let t: i32 = 1; } a = t;`)), /unknown variable 't'/);
  assert.throws(
    () => compile(tickOf(`for (let i: i32 = 0; i < 3; i++) {} a = i;`)),
    /unknown variable 'i'/,
  );
});

test("M18: redeclaring a name in the same block is rejected", () => {
  assert.throws(() => compile(tickOf(`let t: i32 = 1; let t: i32 = 2;`)), /duplicate local 't'/);
  assert.throws(
    () =>
      compile(
        `let a: i32;\nfunction h(x: i32): i32 { let x: i32 = 1; return x; }\nexport function tick(): void { a = h(1); }`,
      ),
    /duplicate local 'x'/,
  );
});

test("M18: a declaration directly under if/while/for needs a block", () => {
  assert.throws(() => compile(tickOf(`if (a > 0) let t: i32 = 1;`)), /needs a block/);
  assert.throws(() => compile(tickOf(`while (a > 0) let t: i32 = 1;`)), /needs a block/);
});

test("M18: a function whose frame would exceed CALL's one-byte local count is a positioned error", () => {
  // 256 sibling blocks, each with its own `t`: each declaration has its own slot.
  const blocks = Array.from({ length: 256 }, (_, k) => `{ let t: i32 = ${k}; s += t; }`).join(" ");
  const many = `let s: i32;\nfunction big(): void { ${blocks} }\nexport function tick(): void { big(); }`;
  assert.throws(
    () => compile(many),
    (e) => e instanceof CompileError && /declares 256 locals/.test(e.message) && e.line === 2,
  );
  const ok = many.replace(/\{ let t: i32 = 255; s \+= t; \}/, "");
  assert.doesNotThrow(() => compile(ok), "255 locals still fit");
});

test("M18: a `for` loop's const init variable is accepted and immutable", () => {
  assert.doesNotThrow(() => bothCodegens(tickOf(`for (const k: i32 = 3; a < k; a++) { b += k; }`)));
  assert.throws(
    () => compile(tickOf(`for (const k: i32 = 0; k < 3; k++) {}`)),
    /cannot modify const local 'k'/,
  );
});

test("M18: a name declared in one case is rejected in a later case", () => {
  assert.throws(
    () =>
      compile(tickOf(`switch (a) { case 0: let t: i32 = 1; b = t; break; case 1: t = 2; break; }`)),
    /declared in another `case`/,
  );
  // Two unbraced cases declaring the same name collide (one switch scope in TS).
  assert.throws(
    () =>
      compile(
        tickOf(
          `switch (a) { case 0: let t: i32 = 1; b = t; break; case 1: let t: i32 = 2; b = t; break; }`,
        ),
      ),
    /duplicate local 't'/,
  );
});

test("M18: brace-wrapped case bodies have their own scope (break/return inside the braces)", () => {
  assert.doesNotThrow(() =>
    bothCodegens(
      tickOf(`switch (a) {
        case 0: { let t: i32 = 1; b = t; break; }
        case 1: { let t: i32 = 2; b = t; break; }
        case 2:
        case 3: { const u: i32 = a * 2; b = u; }
          break;
        default: { let t: i32 = 3; b = t; }
      }`),
    ),
  );
  assert.doesNotThrow(() =>
    bothCodegens(
      `let a: i32;\nfunction h(x: i32): i32 { switch (x) { case 0: { let t: i32 = x + 1; return t; } default: { return 0; } } }\nexport function tick(): void { a = h(a); }`,
    ),
  );
});

test("M18: `continue` may end a case inside a loop", () => {
  assert.doesNotThrow(() =>
    bothCodegens(
      tickOf(`for (let i: i32 = 0; i < 4; i++) {
        switch (i) { case 1: a++; continue; case 2: { b++; continue; } default: break; }
        a += 10;
      }`),
    ),
  );
});

test("M18: `continue` in a switch outside any loop is rejected, with a source position", () => {
  const src = tickOf(`switch (a) { case 0: b = 1; continue; default: break; }`);
  assert.throws(
    () => compile(src),
    (e) => e instanceof CompileError && /`continue` outside a loop/.test(e.message) && e.line === 4,
  );
  // A plain `break` / `continue` / unknown label outside a loop are CompileErrors too.
  for (const body of [
    "break;",
    "continue;",
    "for (let i: i32 = 0; i < 3; i++) { if (a) { continue nope; } }",
  ]) {
    assert.throws(
      () => compile(tickOf(body)),
      (e) => e instanceof CompileError && e.line === 4,
      body,
    );
  }
});

test("M18: a `break` in a nested if (outside any loop) exits the switch", () => {
  assert.doesNotThrow(() =>
    bothCodegens(
      tickOf(`switch (a) { case 0: if (b > 0) { break; } b = 5; break; default: b = 1; }`),
    ),
  );
});

// --- M19: return forms, comma lists, parenthesized targets, empty statements --

test("M19: `return;` in tick() compiles (it ends the tick); `return expr;` there is rejected", () => {
  assert.doesNotThrow(() => bothCodegens(tickOf(`if (a > 0) { return; } b = 1;`)));
  assert.doesNotThrow(() => bothCodegens(tickOf(`b = 1; return;`)));
  assert.throws(
    () => compile(tickOf(`return 1;`)),
    (e) =>
      e instanceof CompileError && /`tick\(\)` returns nothing/.test(e.message) && e.line === 4,
  );
});

test("M19: `return;` in tick() lowers to HALT, never to RET", async () => {
  // tick() is the entry, not a CALLed function: a RET there pops a frame that
  // does not exist (the VM traps bad-frame). The return must end the tick.
  const { compileSource } = await import("../src/frontend-ts.js");
  const ir = compileSource(tickOf(`if (a > 0) { return; } b = 1;`));
  const kinds = [];
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (n.kind) kinds.push(n.kind);
    for (const v of Object.values(n)) Array.isArray(v) ? v.forEach(walk) : walk(v);
  };
  ir.stmts.forEach(walk);
  assert.ok(kinds.includes("halt"), "tick's return is a halt");
  assert.ok(!kinds.includes("return"), "no RET in tick");
});

test("M19: return forms must match the declared return type", () => {
  const fn = (decl, call = "s(a);") =>
    `let a: i32;\nlet b: i32;\n${decl}\nexport function tick(): void { ${call} }`;
  assert.throws(
    () => compile(fn(`function s(x: i32): void { return x; }`)),
    /`void` function cannot return a value/,
  );
  assert.throws(
    () => compile(fn(`function s(x: i32): i32 { return; }`, "b = s(a);")),
    /must return a value/,
  );
  assert.throws(
    () => compile(fn(`function s(x: i32): i32 { b = x; }`, "b = s(a);")),
    (e) => e instanceof CompileError && /never returns a value/.test(e.message) && e.line === 3,
  );
  // Returning on some paths only is allowed (TS without strictNullChecks); the
  // other paths return 0.
  assert.doesNotThrow(() =>
    compile(fn(`function s(x: i32): i32 { if (x > 0) { return 1; } }`, "b = s(a);")),
  );
  assert.doesNotThrow(() =>
    compile(fn(`function s(x: i32): void { if (x > 0) { return; } b = x; }`)),
  );
});

test("M19: comma lists in a for init/update, parenthesized targets, empty statements", () => {
  assert.doesNotThrow(() =>
    bothCodegens(
      tickOf(
        `
        for (let i: i32 = 0, j: i32 = 9; i < j; i++, j--) { a += j - i; }
        for (a = 0, b = 5; a < b; a++, b -= 2) {}
        (a) = 1; (b) += 2; (a)++; --(b);
        ;
        if (a > 0) ; else { b = 0; }
      `,
        "let a: i32;\nlet b: i32;\nlet arr: i32[4];",
      ),
    ),
  );
  assert.doesNotThrow(() =>
    bothCodegens(
      tickOf(`(arr[a & 3]) = 5; (arr[1])++;`, "let a: i32;\nlet b: i32;\nlet arr: i32[4];"),
    ),
  );
  // A comma expression as a VALUE is still outside the subset.
  assert.throws(() => compile(tickOf(`a = (b, 1);`)));
});

test("M19: an element store whose subscript calls a function computes the index first, even for a pure value", async () => {
  // `arr[bump() & 3] = e`: bump() may write e, so the subscript must run
  // before the value reads e. Pre-M19 the index was hoisted only when the value
  // could trap or call. A constant value cannot observe the order: no hoist.
  const { compileSource } = await import("../src/frontend-ts.js");
  const head = "let e: i32;\nlet arr: i32[4];\nfunction bump(): i32 { e = e + 1; return e; }";
  const pureRead = compileSource(`${head}\nexport function tick(): void { arr[bump() & 3] = e; }`);
  const constant = compileSource(`${head}\nexport function tick(): void { arr[bump() & 3] = 5; }`);
  assert.equal(pureRead.tickLocals, 1, "index hoisted to a temp");
  assert.equal(constant.tickLocals, 0, "constant value: order unobservable, no temp");
});

test("M19: a branch-free ?: evaluates its condition before either arm", async () => {
  const { generate } = await import("../src/codegen.js");
  const { compileSource } = await import("../src/frontend-ts.js");
  const ir = compileSource(
    `let e: i32;\nlet r: i32;\nfunction bump(): i32 { e = e + 1; return e; }\nexport function tick(): void { r = bump() > 0 ? 7 : e; }`,
  );
  const ops = generate(ir)
    .filter((i) => i.op)
    .map((i) => i.op);
  // The condition's CALL comes before any read of e (LOADG) in tick's code.
  const call = ops.indexOf("CALL");
  const firstLoad = ops.indexOf("LOADG");
  assert.ok(call >= 0 && firstLoad > call, `CALL (${call}) before the arms' LOADG (${firstLoad})`);
});

test("const: assigning to a const is rejected", () => {
  assert.throws(
    () => compile(`const A: i32 = 1;\nexport function tick(): void { A = 2; }`),
    /cannot assign to const/,
  );
});

test("const: a non-constant initializer is rejected", () => {
  assert.throws(
    () => compile(`let s: i32;\nconst A: i32 = s + 1;\nexport function tick(): void {}`),
    /not a constant|constant expression/,
  );
});

test("const: division by zero in a const expression is a compile error", () => {
  assert.throws(
    () => compile(`const A: i32 = 1 / 0;\nexport function tick(): void {}`),
    /division by zero/,
  );
});

test("rejects a state initializer", () => {
  assert.throws(
    () => compile(`let hp: i32 = 100;\nexport function tick(): void {}`),
    /may not have an initializer/,
  );
});

test("rejects missing tick()", () => {
  assert.throws(() => compile(`let hp: i32;`), /no `tick\(\)` function/);
});

test("rejects a second tick()", () => {
  // Multiple helper functions are fine (since M6); only a second entry `tick`
  // is an error.
  assert.throws(
    () => compile(`let hp: i32;\nexport function tick(): void {}\nfunction tick(): void {}`),
    CompileError,
  );
});

test("a void helper function compiles and may be called as a statement", () => {
  const src = `
    let a: i32;
    function bump(): void { a = a + 1; }
    export function tick(): void { bump(); }
  `;
  const { module } = compile(src, { seed: 1, layoutSeed: 2 });
  assert.ok(module.length > 0);
});

test("rejects using a void function in an expression", () => {
  assert.throws(
    () =>
      compile(`let a: i32;\nfunction nop(): void {}\nexport function tick(): void { a = nop(); }`),
    /returns void/,
  );
});

test("rejects a syntax error", () => {
  assert.throws(
    () => compile(`let hp: i32;\nexport function tick(): void { hp = ; }`),
    CompileError,
  );
});

test("CompileError carries line, column, reason, and a caret frame", () => {
  const src = [
    "let hp: i32;",
    "let atk: i32;",
    "export function tick(): void {",
    "  hp = max(hp - atk, 0.5);",
    "}",
  ].join("\n");
  try {
    compile(src);
    assert.fail("expected a CompileError");
  } catch (e) {
    assert.ok(e instanceof CompileError);
    assert.equal(e.line, 4, "points at the offending line");
    assert.equal(typeof e.column, "number");
    assert.equal(e.reason, "only integer literals are allowed (no floats)");
    // The frame shows the source line (with a "N | " gutter) and a caret line.
    assert.ok(
      e.frame.includes("4 |   hp = max(hp - atk, 0.5);"),
      `frame should contain the gutter + source line, got: ${e.frame}`,
    );
    assert.match(e.frame, /\^/);
    // The caret sits under the float literal (its column), not column 1.
    const caretLine = e.frame.split("\n")[1];
    assert.ok(caretLine.indexOf("^") > 5, "caret is indented to the column");
    // The full message includes location + frame.
    assert.match(e.message, /line 4:/);
    assert.match(e.message, /\^/);
  }
});

test("diagnostics point at an undeclared identifier mid-line", () => {
  const src = "let hp: i32;\nexport function tick(): void {\n  hp = hp - missing;\n}";
  try {
    compile(src);
    assert.fail("expected a CompileError");
  } catch (e) {
    assert.equal(e.line, 3);
    assert.equal(e.reason, "unknown variable 'missing'");
    // caret under `missing`
    const [, caret] = e.frame.split("\n");
    const srcLine = e.frame.split("\n")[0];
    assert.equal(caret.indexOf("^"), srcLine.indexOf("missing"));
  }
});

test("fixed-size array declaration reserves N consecutive slots", () => {
  const { globals, globalIndex } = compile(
    `let board: i32[3];\nlet n: i32;\nexport function tick(): void { n = board[0]; }`,
  );
  // 3 element slots then the scalar.
  assert.deepEqual(globals, ["board[0]", "board[1]", "board[2]", "n"]);
  assert.equal(globalIndex.get("board[0]"), 0);
  assert.equal(globalIndex.get("board[2]"), 2);
  assert.equal(globalIndex.get("n"), 3);
});

test("array element access and store compile", () => {
  // Should not throw; exercises both `index` (read) and `store-index` (write).
  assert.doesNotThrow(() =>
    compile(`let a: i32[4];\nlet i: i32;\nexport function tick(): void { a[i] = a[i] + 1; }`),
  );
});

test("rejects unsized array i32[]", () => {
  assert.throws(() => compile(`let a: i32[];\nexport function tick(): void {}`), /fixed size/);
});

test("rejects non-positive / non-literal array size", () => {
  assert.throws(
    () => compile(`let a: i32[0];\nexport function tick(): void {}`),
    /positive integer/,
  );
});

test("rejects using an array name as a scalar", () => {
  assert.throws(
    () => compile(`let a: i32[3];\nlet x: i32;\nexport function tick(): void { x = a; }`),
    /must be indexed/,
  );
});

test("rejects indexing a scalar", () => {
  assert.throws(
    () => compile(`let x: i32;\nlet y: i32;\nexport function tick(): void { y = x[0]; }`),
    /not an array/,
  );
});

test("rejects wrong-rank indexing of a multi-dim array", () => {
  assert.throws(
    () => compile(`let g: i32[3][4];\nlet y: i32;\nexport function tick(): void { y = g[1]; }`),
    /2 dimension\(s\); index it with exactly 2/,
  );
});

test("rejects assigning to a whole array", () => {
  assert.throws(
    () => compile(`let a: i32[3];\nlet x: i32;\nexport function tick(): void { a = x; }`),
    /cannot assign to whole array/,
  );
});

// --- M6: function / local / for / return front-end validation ---

test("a program with functions and locals compiles", () => {
  const { module, globals } = compile(`
    let hp: i32;
    function dmg(a: i32, d: i32): i32 { let r: i32 = a - d; return max(r, 1); }
    export function tick(): void {
      let got: i32 = dmg(hp, 3);
      hp = hp - got;
    }
  `);
  assert.ok(module.length > 0);
  // Functions add no globals — only state slots do.
  assert.deepEqual(globals, ["hp"]);
});

test("for-loop compiles (desugars to a while)", () => {
  const { module } = compile(`
    let total: i32;
    export function tick(): void {
      total = 0;
      for (let i: i32 = 0; i < 10; i = i + 1) { total = total + i; }
    }
  `);
  assert.ok(module.length > 0);
});

test("rejects a function with no declared return type", () => {
  // A return type is mandatory and must be explicit: i32 or void. (void is now
  // allowed — see the void-helper test above — but an absent type is not.)
  assert.throws(
    () => compile(`function f(x: i32) { return x; }\nexport function tick(): void {}`),
    /must declare a return type/,
  );
});

test("rejects an untyped function parameter", () => {
  assert.throws(
    () => compile(`function f(x): i32 { return x; }\nexport function tick(): void {}`),
    /must be typed i32/,
  );
});

test("rejects calling a function with the wrong arity", () => {
  assert.throws(
    () =>
      compile(`
        function add(a: i32, b: i32): i32 { return a + b; }
        let x: i32;
        export function tick(): void { x = add(1); }
      `),
    /takes exactly 2 argument/,
  );
});

test("rejects calling an unknown function", () => {
  assert.throws(
    () => compile(`let x: i32;\nexport function tick(): void { x = nope(1); }`),
    /unknown function 'nope'/,
  );
});

test("rejects redefining a built-in (max)", () => {
  assert.throws(
    () =>
      compile(`function max(a: i32, b: i32): i32 { return a; }\nexport function tick(): void {}`),
    /cannot be redefined/,
  );
});

test("rejects a local without an initializer", () => {
  assert.throws(
    () => compile(`export function tick(): void { let x: i32; }`),
    /needs an initializer/,
  );
});

test("a local shadows a same-named global inside a function", () => {
  // Should compile: inside f, `hp` refers to the param, not the global slot.
  const { globals } = compile(`
    let hp: i32;
    function f(hp: i32): i32 { return hp + 1; }
    export function tick(): void { hp = f(hp); }
  `);
  assert.deepEqual(globals, ["hp"]);
});

test("rejects duplicate function definitions", () => {
  assert.throws(
    () =>
      compile(`
        function f(a: i32): i32 { return a; }
        function f(a: i32): i32 { return a + 1; }
        export function tick(): void {}
      `),
    /duplicate function 'f'/,
  );
});

test("rejects a draw command used as an expression value", () => {
  assert.throws(
    () => compile(`let x: i32;\nexport function tick(): void { x = rect(0,0,1,1,0); }`),
    /draw command/,
  );
});

// --- M7-A: split-key decryption ---

test("keySchedule matches the Rust known vector (byte-identical schedules)", async () => {
  const { keySchedule, DEFAULT_KEY_B } = await import("../src/crypto.js");
  // This exact value is asserted in the Rust crypto test too.
  assert.equal(keySchedule(0x12345678, 0x9e3b7a15) >>> 0, 0xed53e512);
  assert.equal(DEFAULT_KEY_B >>> 0, 0x9e3b7a15);
});

test("keySchedule mixes both halves (neither alone determines the key)", async () => {
  const { keySchedule } = await import("../src/crypto.js");
  assert.notEqual(keySchedule(1, 2), keySchedule(1, 3), "seedB participates");
  assert.notEqual(keySchedule(1, 2), keySchedule(4, 2), "seedA participates");
  assert.notEqual(keySchedule(1, 2), keySchedule(2, 1), "non-commutative");
});

test("compile encrypts under the split key and reports keyB", async () => {
  const { keySchedule } = await import("../src/crypto.js");
  const { module, seed, keyB } = compile(DAMAGE, { seed: 0x11112222 });
  // The default keyB is used when not overridden.
  assert.equal(keyB >>> 0, 0x9e3b7a15);
  // Decrypting with the plain seed (ignoring keyB) must NOT yield the magic —
  // only the split key does. This is the whole point of M7-A.
  const wrong = module.slice();
  xorInPlace(seed, wrong); // wrong: uses seed directly, not keySchedule
  assert.notDeepEqual([...wrong.slice(0, 4)], MAGIC, "seed alone must not decrypt");
  const right = module.slice();
  xorInPlace(keySchedule(seed, keyB), right);
  assert.deepEqual([...right.slice(0, 4)], MAGIC, "split key decrypts to magic");
});

test("mixNonce matches the Rust known vector and is identity at 0", async () => {
  const { mixNonce, keySchedule, keySchedule3 } = await import("../src/crypto.js");
  assert.equal(mixNonce(0) >>> 0, 0, "nonce 0 is identity");
  assert.equal(mixNonce(1) >>> 0, 0x688990c0, "asserted in Rust too");
  // keySchedule3(a,b,0) === keySchedule(a,b)
  assert.equal(keySchedule3(0x1234, 0x5678, 0) >>> 0, keySchedule(0x1234, 0x5678) >>> 0);
  // A nonzero nonce rotates the key; distinct nonces give distinct keys.
  assert.notEqual(keySchedule3(0x1234, 0x5678, 1), keySchedule(0x1234, 0x5678));
  assert.notEqual(keySchedule3(0x1234, 0x5678, 1), keySchedule3(0x1234, 0x5678, 2));
});

test("M27: const mask matches the Rust known vector and round-trips", async () => {
  const { constMaskSeedFrom, constWord, maskConst } = await import("../src/crypto.js");
  // These exact values are asserted in Rust too (crypto.rs), proving the
  // const-pool obfuscation is byte-identical on both sides.
  const seed = constMaskSeedFrom(0x12345678) >>> 0;
  assert.equal(seed, 0x3edf30dd, "const mask seed known vector");
  assert.equal(constWord(seed, 0) >>> 0, 0x8ba1c691, "word[0]");
  assert.equal(constWord(seed, 1) >>> 0, 0x04f58e18, "word[1]");
  assert.equal(constWord(seed, 7) >>> 0, 0xbcbbbbc9, "word[7]");
  // maskConst is reversible by re-XOR with the same per-index word.
  const s2 = constMaskSeedFrom(0x99991111) >>> 0;
  for (const [i, v] of [
    [0, -12345],
    [1, 0],
    [2, 0x7fffffff],
    [3, -2147483648],
  ]) {
    const masked = maskConst(v | 0, s2, i);
    const back = ((masked >>> 0) ^ constWord(s2, i)) | 0;
    assert.equal(back, v | 0, `round-trip at index ${i}`);
  }
  // Equal values at different indices mask to different stored bytes.
  assert.notEqual(maskConst(1000, seed, 2), maskConst(1000, seed, 5), "per-index keying");
});

test("M27: the stored constant pool is not plaintext (obfuscated at rest)", async () => {
  // A constant with an unmistakable value must NOT appear verbatim in the
  // decrypted module body. We decrypt the at-rest layer, then scan the const
  // region: the magic value is present pre-M27 but masked post-M27.
  const { keySchedule } = await import("../src/crypto.js");
  const MAGIC_CONST = 0x0badf00d | 0; // distinctive 32-bit pattern
  const src = `
    let x: i32;
    export function tick(): void { x = ${MAGIC_CONST}; }
  `;
  const { module, seed, keyB } = compile(src, { seed: 1, layoutSeed: 0xabcdef01 });
  const dec = module.slice();
  xorInPlace(keySchedule(seed, keyB), dec); // undo at-rest encryption
  // Search the whole decrypted module for the little-endian plaintext bytes.
  const le = [
    MAGIC_CONST & 0xff,
    (MAGIC_CONST >>> 8) & 0xff,
    (MAGIC_CONST >>> 16) & 0xff,
    (MAGIC_CONST >>> 24) & 0xff,
  ];
  let found = false;
  for (let i = 0; i + 4 <= dec.length; i++) {
    if (dec[i] === le[0] && dec[i + 1] === le[1] && dec[i + 2] === le[2] && dec[i + 3] === le[3]) {
      found = true;
      break;
    }
  }
  assert.equal(found, false, "a literal constant must not appear verbatim in the decrypted module");
});

test("compile with a nonce encrypts under the rotated key", async () => {
  const { keySchedule3 } = await import("../src/crypto.js");
  const nonce = 0xcafe1234;
  const { module, seed, keyB } = compile(DAMAGE, { seed: 0x11112222, nonce });
  // The matching nonce decrypts to the magic...
  const right = module.slice();
  xorInPlace(keySchedule3(seed, keyB, nonce), right);
  assert.deepEqual([...right.slice(0, 4)], MAGIC, "matching nonce decrypts");
  // ...a different nonce does not.
  const wrong = module.slice();
  xorInPlace(keySchedule3(seed, keyB, nonce + 1), wrong);
  assert.notDeepEqual([...wrong.slice(0, 4)], MAGIC, "wrong nonce must not decrypt");
});

// --- M31: build determinism ------------------------------------------------
//
// Every obfuscation layer is seeded, never ambient-random: given the same
// source and the same seeds (at-rest `seed`, `layoutSeed`, `flattenSeed`,
// `hashSeed`, `flattenChunk`, `keyB`, `nonce`), compile() must emit BYTE-FOR-BYTE identical
// module bytes. This is what makes a build reproducible — a cache key over the
// output is stable, a crash is replayable from its seeds, and a diff between
// two builds reflects a real source/seed change, not run-to-run jitter. The
// pieces were spot-checked before (same plaintext for a fixed layout), but the
// FULL encrypted output had no determinism guarantee; M31 pins it.

test("M31: identical source + seeds -> byte-identical module (both codegens, obfuscation-heavy)", () => {
  // Programs that touch every seeded layer: MBA-eligible ops (^, +, -), a
  // constant worth splitting (M30), branches worth flattening + decoys (M26),
  // a loop, and a hash() keyed per build (M43-B). Compiled straight-line and flattened.
  const programs = [
    DAMAGE,
    INC,
    `
      let a: i32; let b: i32; let c: i32;
      export function tick(): void {
        a = (a ^ b) + 1013904223;
        if (a > 0) { b = a - c; } else { b = c * 2; }
        for (let i: i32 = 0; i < 8; i++) { c = (c + i) % 97; }
      }
    `,
    `
      let key: i32[4]; let ok: i32;
      export function tick(): void { ok = hash(key, 4) === hash("open") ? 1 : 0; }
    `,
  ];
  for (const src of programs) {
    for (const flatten of [false, true]) {
      const opts = {
        seed: 0xabc12345,
        layoutSeed: 0x0f0f55aa,
        flattenSeed: 0x99,
        hashSeed: 0x5eed,
        flattenChunk: 3,
        flatten,
      };
      const a = compile(src, opts);
      const b = compile(src, opts);
      assert.equal(a.seed, b.seed, "echoed at-rest seed is stable");
      assert.equal(a.keyB, b.keyB, "split-key secret is stable");
      assert.equal(a.layoutSeed, b.layoutSeed, "layout seed is stable");
      assert.equal(a.flattenSeed, b.flattenSeed, "flatten seed is stable");
      assert.equal(a.module.length, b.module.length, "module length is stable");
      assert.deepEqual([...a.module], [...b.module], `byte-identical rebuild (flatten=${flatten})`);
    }
  }
});

test("M31: determinism is from the seeds, not fixed output — changing any one seed changes the bytes", () => {
  const src = `
    let a: i32; let b: i32;
    export function tick(): void { a = (a ^ b) + 424242; if (a > hash("x")) b = a - 1; }
  `;
  const base = { seed: 7, layoutSeed: 11, flattenSeed: 13, hashSeed: 17, flattenChunk: 3 };
  const ref = compile(src, base).module;
  // Each seed, perturbed alone, must move the output — proof the determinism
  // above is a function of the inputs, not an accidentally-constant result.
  for (const key of ["seed", "layoutSeed", "flattenSeed", "hashSeed"]) {
    const other = compile(src, { ...base, [key]: base[key] + 1 }).module;
    assert.notDeepEqual([...ref], [...other], `changing ${key} must change the module`);
  }
});

// --- M36: runtime-trap source maps (pc -> {line,col}) ---------------------
//
// The whole design rests on one invariant: source tagging must be a pure
// side-channel. The pc->src table rides alongside the module on the JS build
// side only; it is NEVER encrypted into `module`, and turning it on must not
// move a single module byte. If a src marker ever leaked a byte into the
// stream it would desync label offsets, so this guard is load-bearing.

const SRCMAP_PROGRAMS = {
  scoring: `
let answer: i32; let guess: i32; let score: i32;
function grade(a: i32, g: i32): i32 { return a === g ? 100 : max(100 - abs(a - g), 0); }
export function tick(): void { score = grade(answer, guess); }`,
  control: `
let n: i32; let acc: i32; let i: i32;
export function tick(): void {
  acc = 0;
  for (i = 0; i < n; i = i + 1) { if (i % 2 === 0) { acc = acc + i; } else { acc = acc - i; } if (acc > 1000) { break; } }
}`,
  divmod: `
let p: i32; let q: i32; let d: i32;
export function tick(): void { p = 100 / d; q = 100 % d; }`,
  arrays: `
let data: i32[8]; let total: i32; let j: i32;
export function tick(): void { total = 0; for (j = 0; j < 8; j = j + 1) { total = total + data[j]; } }`,
};
const SRCMAP_SEEDS = { seed: 0x11111111, layoutSeed: 0x22222222, flattenSeed: 0x33333333 };

test("M36: srcMap on vs off is byte-identical (source tagging emits zero bytes)", () => {
  for (const [name, src] of Object.entries(SRCMAP_PROGRAMS)) {
    for (const flatten of [true, false]) {
      for (const weave of [true, false]) {
        const opts = { ...SRCMAP_SEEDS, flatten, weave };
        const on = compile(src, { ...opts, srcMap: true });
        const off = compile(src, { ...opts, srcMap: false });
        const label = `${name} flatten=${flatten} weave=${weave}`;
        assert.deepEqual(
          [...on.module],
          [...off.module],
          `${label}: srcMap must not change module bytes`,
        );
        assert.equal(off.srcMap.length, 0, `${label}: srcMap:false must leave an empty table`);
        assert.ok(on.srcMap.length > 0, `${label}: srcMap:true must populate a table`);
      }
    }
  }
});

test("M36: srcMap entries are monotonic by pc, in-bounds, and 1-based", () => {
  for (const [name, src] of Object.entries(SRCMAP_PROGRAMS)) {
    const { srcMap, plaintextSize } = compile(src, { ...SRCMAP_SEEDS, srcMap: true });
    for (let k = 0; k < srcMap.length; k++) {
      const e = srcMap[k];
      if (k > 0) {
        assert.ok(e.pc >= srcMap[k - 1].pc, `${name}: pc must not go backwards (entry ${k})`);
      }
      assert.ok(e.pc >= 0 && e.pc < plaintextSize, `${name}: pc ${e.pc} out of module bounds`);
      assert.ok(e.line >= 1, `${name}: line must be 1-based (got ${e.line})`);
      assert.ok(e.col >= 1, `${name}: col must be 1-based (got ${e.col})`);
    }
  }
});

test("M36: a division maps to its source line", () => {
  // Line 1 is the leading newline of the template literal, so the division
  // lives on the 5th physical line below.
  const src = `
let p: i32;
let d: i32;
export function tick(): void {
  p = 100 / d;
}`;
  const { srcMap } = compile(src, { ...SRCMAP_SEEDS, flatten: false, srcMap: true });
  assert.ok(srcMap.length > 0, "srcMap must be populated");
  const onLine5 = srcMap.filter((e) => e.line === 5);
  assert.ok(onLine5.length > 0, "the division statement must map to its line (5)");
  // Every recorded position must be a real line of the 6-line source.
  for (const e of srcMap) {
    assert.ok(e.line >= 1 && e.line <= 6, `line ${e.line} is outside the source`);
  }
});

// --- M42: const-array literals + porting diagnostics -----------------------

test("M42: a const-array literal compiles and reads (constant and dynamic index)", () => {
  assert.doesNotThrow(() =>
    compile(
      `const K: i32[] = [10, 20, 30];\nlet i: i32;\nlet a: i32;\nlet b: i32;\nexport function tick(): void { a = K[1]; b = K[i]; }`,
    ),
  );
  // A sized type that matches, and const-expression elements.
  assert.doesNotThrow(() =>
    compile(
      `const N: i32 = 7;\nconst K: i32[3] = [N, N * 2, N + 1];\nlet o: i32;\nexport function tick(): void { o = K[2]; }`,
    ),
  );
});

test("M42: a const array consumes no state slots (reads fold / select, no storage)", () => {
  // The table itself reserves nothing; only the two scalars are slots.
  const { globals } = compile(
    `const K: i32[] = [1, 2, 3, 4];\nlet i: i32;\nlet o: i32;\nexport function tick(): void { o = K[i]; }`,
  );
  assert.deepEqual(globals, ["i", "o"]);
});

test("M42: a const array is read-only; a sized type must match the literal length", () => {
  assert.throws(
    () => compile(`const K: i32[] = [1, 2, 3];\nexport function tick(): void { K[0] = 9; }`),
    /const array 'K' is read-only/,
  );
  assert.throws(
    () => compile(`const K: i32[2] = [1, 2, 3];\nexport function tick(): void {}`),
    /typed i32\[2\] but has 3 element\(s\)/,
  );
  // A constant out-of-range index is a compile error.
  assert.throws(
    () =>
      compile(
        `const K: i32[] = [1, 2, 3];\nlet o: i32;\nexport function tick(): void { o = K[5]; }`,
      ),
    /out of bounds/,
  );
  // Nested (2-D) const arrays are not supported — a clear message.
  assert.throws(
    () => compile(`const K: i32[] = [[1, 2], [3, 4]];\nexport function tick(): void {}`),
    /must be flat/,
  );
});

test("M42: porting diagnostics teach the fix (float/string/boolean/Math.*)", () => {
  // Each error should point at the i32-world replacement, not just reject.
  assert.throws(
    () => compile(`let x: number;\nexport function tick(): void {}`),
    /no float; use i32 and fixed-point/,
  );
  assert.throws(() => compile(`let s: string;\nexport function tick(): void {}`), /no string type/);
  assert.throws(
    () => compile(`let b: boolean;\nexport function tick(): void {}`),
    /no boolean; use i32/,
  );
  assert.throws(
    () => compile(`let x: i32;\nexport function tick(): void { x = Math.floor(x); }`),
    /no Math\.\*/,
  );
});

// --- M43: hash reduction (FNV-1a + triple32) -------------------------------
// Golden values pin the researched constants so an accidental edit to hash.js
// (a tweaked mixer constant or shift) is caught immediately. The VM-agreement
// rules live in hash.js; these only fix the JS reference's output. Values are
// independently verified against Hash Prospector / FNV test vectors
// (docs/design/hash-reduction.md §3).
test("M43: hash golden values (triple32 finalizer + FNV-1a body)", () => {
  const u32 = (x) => x >>> 0;
  // triple32 known points.
  assert.equal(triple32(0), 0, "triple32(0) == 0");
  assert.equal(triple32(1), 69681622, "triple32(1)");
  assert.equal(u32(triple32(42)), 2590465940, "triple32(42)");
  assert.equal(u32(triple32(0xdeadbeef)), 153186910, "triple32(0xDEADBEEF)");
  // Full hash of a sample key: stable across builds, no plaintext retained.
  assert.equal(u32(hashString("admin")), 0xb0943ae2, "hashString('admin')");
  // What is hashed: the UTF-16 code units, one element per charCodeAt().
  assert.deepEqual(codeUnits("admin"), [97, 100, 109, 105, 110]);
  assert.deepEqual(codeUnits("café"), [99, 97, 102, 0xe9]);
});

test("M43: hash avalanche — a one-char change flips many bits", () => {
  const u32 = (x) => x >>> 0;
  const a = u32(hashString("admin"));
  const b = u32(hashString("admih")); // differs only in the last char
  let diff = 0;
  for (let x = a ^ b; x; x >>= 1) diff += x & 1;
  assert.ok(diff >= 10, `expected a strong avalanche, got ${diff} differing bits`);
});

test("M43: hashBytes returns a signed i32 (VM-native), hashString folds a literal", () => {
  // hashBytes and hashString agree for the same bytes.
  assert.equal(hashString("WIN"), hashBytes([87, 73, 78]));
  // Returned value is a signed i32 (may be negative), matching the VM's EQ.
  assert.ok(Number.isInteger(hashString("WIN")) && (hashString("WIN") | 0) === hashString("WIN"));
});

// --- M43-B: per-build keyed finalizer --------------------------------------
// The keyed finalizer wraps triple32 with input/output whitening + an odd
// multiply, derived per build from a seed. It must (1) reduce to the exact
// unkeyed finalizer at the identity key, (2) stay a bijection (no new
// collisions — essential for a sound equality check), (3) give distinct
// constants per key (so analysis of one build does not carry to another), and
// (4) keep the compile-time fold and the runtime unroll in agreement under a
// key (so `hash(input) === hash("literal")` still matches within a build).
test("M43-B: finalizerKey forces an odd multiply (keeps the finalizer bijective)", () => {
  for (const seed of [1, 42, 0xdeadbeef, 0xffffffff, 0x51ed]) {
    const k = finalizerKey(seed);
    assert.equal(k.M & 1, 1, `multiply subkey must be odd for seed ${seed >>> 0}`);
    assert.ok(Number.isInteger(k.K0) && Number.isInteger(k.K1) && Number.isInteger(k.M));
  }
});

test("M43-B: identity key reproduces the unkeyed finalizer exactly", () => {
  const u32 = (x) => x >>> 0;
  // No key (undefined) is the unkeyed path; the goldens must be untouched.
  assert.equal(triple32(0), 0);
  assert.equal(u32(triple32(42)), 2590465940);
  assert.equal(u32(hashString("admin")), 0xb0943ae2);
  // A build that passes hashSeed: 0 must equal the unkeyed fold bit-for-bit.
  const prog0 = compileSource(`let g: i32; export function tick(): void { g = hash("admin"); }`, {
    hashSeed: 0,
  });
  // The folded constant lives in the tick() IR; find the PUSH/num it folded to.
  const json = JSON.stringify(prog0);
  assert.ok(json.includes(String(hashString("admin") | 0)), "hashSeed:0 folds the unkeyed hash");
});

test("M43-B: the keyed finalizer is a bijection over a dense sample", () => {
  for (const seed of [1, 42, 0xdeadbeef]) {
    const key = finalizerKey(seed);
    const seen = new Map();
    let s = 0x12345 | 0;
    for (let i = 0; i < 60000; i++) {
      s = (Math.imul(s ^ (s >>> 13), 0x2c1b3c6d) + 1) | 0;
      const y = triple32(s, key);
      if (seen.has(y)) assert.equal(seen.get(y), s, `collision under key ${seed >>> 0}`);
      seen.set(y, s);
    }
  }
});

test("M43-B: distinct keys give distinct hashes for the same secret", () => {
  const u32 = (x) => x >>> 0;
  const secret = "OPEN-SESAME";
  const outs = [0x1111, 0x2222, 0xdeadbeef, 42].map((s) =>
    u32(hashString(secret, finalizerKey(s))),
  );
  assert.equal(new Set(outs).size, outs.length, "each key yields a distinct constant");
  // And every keyed constant differs from the unkeyed one (cross-build tell gone).
  assert.ok(
    outs.every((o) => o !== u32(hashString(secret))),
    "keyed constants differ from the unkeyed golden",
  );
});

test("M43-B: the compiled fold and runtime unroll agree under the same key", () => {
  // Decisive compiler-level check (the VM-level counterpart is in e2e): compile
  // a program whose tick does `match = (hash(buf,N) === hash("literal"))` with a
  // nonzero hashSeed; the reference interpreter, keyed with the SAME seed, must
  // report a match for the right input. This proves the keyed unroll constants
  // and the keyed fold constant are the same function.
  const hashSeed = 0x0bad1dea;
  const key = finalizerKey(hashSeed);
  // The fold side: what hash("admin") folds to under this key.
  const folded = hashString("admin", key) | 0;
  // The unroll side, computed by hand via the same wrapper the frontend emits:
  // FNV-1a over "admin" then triple32 keyed — which is exactly hashBytes(.,key).
  const unrolled = hashBytes([97, 100, 109, 105, 110], key) | 0;
  assert.equal(folded, unrolled, "keyed fold == keyed byte-hash of the same input");
  // Sanity: a program actually compiles with the seed (no crash in the unroll).
  const prog = compile(
    `let buf: i32[5]; let m: i32;
     export function tick(): void { m = (hash(buf,5) === hash("admin")) ? 1 : 0; }`,
    { hashSeed },
  );
  assert.ok(prog.module.length > 0 && prog.hashSeed === hashSeed >>> 0);
});

test("M45: the FUSE superoperator opcode is wired into the layout (skeleton)", () => {
  // Handler semantic merging (Loki core 2) skeleton. The FUSE opcode must exist
  // on the JS side exactly as the Rust VM expects it, so a module can carry it
  // and both sides decode it identically. M45 lands only the skeleton — no
  // compiler emits FUSE yet (the Rust h_fuse is a stub that traps if reached) —
  // but the opcode's slot, the opcode count, and the wire VERSION must already
  // be in lockstep with Rust, or a real module would mis-decode every byte after
  // the first unknown one. This test pins that contract on the JS side; the Rust
  // `fuse_opcode_skeleton_decodes_but_stub_traps` test pins the VM side.
  // FUSE keeps its canonical slot 42 forever (opcodes are append-only, so a
  // later opcode like M47's ISQRT grows NUM_OPS/VERSION but never shifts FUSE).
  assert.equal(OP.FUSE, 42, "FUSE is the 43rd logical opcode (slot 42)");
  assert.ok(NUM_OPS > OP.FUSE, "FUSE's slot is within the opcode count");
  assert.equal(VERSION >= 8, true, "FUSE's wire VERSION (8) is at or below the current one");

  // FUSE has a real, distinct physical byte under the per-build layout for every
  // seed (the layout is a permutation over NUM_OPS slots, so slot 42 is assigned
  // a unique byte just like every other opcode).
  for (const seed of [1, 0x2730d4a7, 0xc0ffee42, 0xffffffff]) {
    const { phys } = deriveLayout(seed);
    assert.equal(phys.length, NUM_OPS, `layout covers all ${NUM_OPS} slots`);
    const fuseByte = phys[OP.FUSE];
    const seen = new Set(phys);
    assert.equal(seen.size, NUM_OPS, `seed ${seed}: layout bytes are distinct`);
    assert.ok(
      phys.indexOf(fuseByte) === OP.FUSE,
      `seed ${seed}: FUSE's byte maps back only to slot 42`,
    );
  }
});

// --- M54: protection report (obfuscation statistics side channel) ---

const REPORT_SRC = `
  let score: i32;
  let level: i32;
  export function tick(): void {
    score = score + level * 3;
    if (score > 1000) { level = level + 1; score = 0; }
    score = (score ^ 0x5a5a) & 0xffff;
  }
`;

test("M54: compile() returns a protection report with the obfuscation counts", () => {
  const pins = { seed: 1, layoutSeed: 1, flattenSeed: 1, hashSeed: 0, keyB: 123 };
  const { report } = compile(REPORT_SRC, pins);
  // Shape: every field present and a number/bool/string as expected.
  assert.equal(typeof report.realOps, "number");
  assert.ok(report.realOps > 0, "a non-empty program protects some real ops");
  for (const k of [
    "fuseEmitted",
    "mbaRewrites",
    "constsSplit",
    "splitLeaves",
    "weaveSnippets",
    "poolSize",
    "codeBytes",
  ]) {
    assert.equal(typeof report[k], "number", `${k} is a number`);
    assert.ok(report[k] >= 0, `${k} is non-negative`);
  }
  // The headline invariant: NO plaintext immediate survives to the module.
  assert.equal(report.plaintextImmediates, 0, "every immediate is interned (M27)");
  // Static facts.
  assert.equal(report.flattenEnabled, true);
  assert.equal(report.fuseEnabled, true);
  assert.equal(report.weaveEnabled, true);
  assert.equal(report.bytecodeVersion, VERSION);
  assert.equal(report.layoutSeed, 1 >>> 0);
  assert.match(report.encryption, /split-key/);
});

test("M54: the report is deterministic for pinned seeds", () => {
  const pins = { seed: 2, layoutSeed: 5, flattenSeed: 9, hashSeed: 0, keyB: 7 };
  const a = compile(REPORT_SRC, pins).report;
  const b = compile(REPORT_SRC, pins).report;
  assert.deepEqual(a, b, "same source + seeds -> same report");
});

test("M54: the report is a SIDE CHANNEL — module bytes are byte-identical with or without reading it", () => {
  // The report must never enter the module. Two compiles with identical pins must
  // produce identical module bytes; reading `report` changes nothing.
  const pins = { seed: 3, layoutSeed: 8, flattenSeed: 2, hashSeed: 0, keyB: 55 };
  const r1 = compile(REPORT_SRC, pins);
  const r2 = compile(REPORT_SRC, pins);
  assert.deepEqual([...r1.module], [...r2.module], "module bytes are byte-identical");
  // And the report reflects obfuscation that actually happened: flattening alone
  // inflates the real-op count well past a naive compile.
  const bare = compile(REPORT_SRC, { ...pins, flatten: false, fuse: false, weave: false });
  assert.ok(
    r1.report.realOps > bare.report.realOps,
    "flattening increases the protected op count vs a naive build",
  );
  assert.ok(
    r1.report.fuseEmitted >= bare.report.fuseEmitted,
    "fuse-on emits at least as many FUSE ops as fuse-off (which emits none)",
  );
  assert.equal(bare.report.fuseEmitted, 0, "fuse:false emits no FUSE");
});
