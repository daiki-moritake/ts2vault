// Starter programs for the playground. Each is valid `.ts2` (the strict
// TypeScript subset: i32 only, no floats/strings/objects, fixed-size arrays).
// `screen` (when present) sizes the canvas for draw-based programs; `initial`
// seeds state slots before the first tick.

export const EXAMPLES = [
  {
    name: "Calculator",
    blurb: "Pure function of its inputs — no draw, watch the State tab.",
    initial: { a: 6, b: 7, divisor: 3 },
    source: `// A pure calculation. The host sets a, b, divisor; the VM computes the
// outputs. None of the logic is visible in the shipped bytecode.
let a: i32;
let b: i32;
let divisor: i32;

let sum: i32;
let product: i32;
let quotient: i32;   // divisor==0 would trap div-by-zero
let bigMul: i32;     // a fixed-point multiply that would overflow a plain i32

export function tick(): void {
  sum = a + b;
  product = a * b;
  quotient = a / divisor;
  // Q8 fixed-point: 300.0 * 200.0 needs a 42-bit product; mulfp keeps it exact.
  bigMul = mulfp(300 * 256, 200 * 256, 8);  // == 60000.0 in Q8 == 15360000
}
`,
  },
  {
    name: "Counter",
    blurb: "State persists across ticks — press Loop and watch it climb.",
    initial: {},
    source: `// State carries across ticks: one VaultModule instance is one session.
// Press "Loop" and watch the counter and a Fibonacci pair advance.
let n: i32;
let fib: i32;
let prev: i32;

export function tick(): void {
  if (n == 0) {
    fib = 1;
    prev = 0;
  } else {
    let next: i32 = fib + prev;
    prev = fib;
    fib = next;
  }
  n = n + 1;
}
`,
  },
  {
    name: "Bouncing box",
    blurb: "A draw() program: logic + rendering inside the VM, one canvas out.",
    screen: { w: 240, h: 160 },
    initial: {},
    source: `// A box bouncing in a 240x160 field. All motion and collision run in the
// VM; the host only sees draw commands on one <canvas>. Colors are 0xRRGGBBAA.
const W: i32 = 240;
const H: i32 = 160;
const SZ: i32 = 16;
const C_BG: i32 = 0x0F172AFF;
const C_BOX: i32 = 0x60A5FAFF;

let x: i32;
let y: i32;
let vx: i32;
let vy: i32;
let started: i32;

export function tick(): void {
  if (started == 0) {
    x = 40;
    y = 30;
    vx = 3;
    vy = 2;
    started = 1;
  }
  x = x + vx;
  y = y + vy;
  if (x < 0) { x = 0; vx = -vx; }
  if (x > W - SZ) { x = W - SZ; vx = -vx; }
  if (y < 0) { y = 0; vy = -vy; }
  if (y > H - SZ) { y = H - SZ; vy = -vy; }

  clear(C_BG);
  rect(x, y, SZ, SZ, C_BOX);
  number(6, 6, x, 0xE2E8F0FF);
}
`,
  },
  {
    name: "Clamp & bits",
    blurb: "Built-ins (clamp, min/max, abs) and bitwise ops in one tick.",
    initial: { input: 130, lo: 0, hi: 100 },
    source: `// Built-in pure helpers and bit operations. All lower to existing VM ops
// with no call frame; constants fold at compile time.
let input: i32;
let lo: i32;
let hi: i32;

let clamped: i32;
let absVal: i32;
let packed: i32;    // pack two bytes with shifts + OR
let hiByte: i32;

export function tick(): void {
  clamped = clamp(input, lo, hi);
  absVal = abs(lo - input);
  packed = (input << 8) | (lo & 0xFF);
  hiByte = (packed >> 8) & 0xFF;
}
`,
  },
];
