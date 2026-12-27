// Starter programs for the playground. Each is valid `.ts2` (the strict
// TypeScript subset: i32 and boolean, no floats/strings/objects, fixed-size arrays).
// `screen` (when present) sizes the canvas for draw-based programs; `initial`
// seeds state slots before the first tick.
//
// `nameKey`/`blurbKey` index the i18n dictionary (examples.js carries no UI
// copy itself) so the example chips and tooltips localize with the rest of the
// UI. The `.ts2` source stays English — it is the language's own syntax.

export const EXAMPLES = [
  {
    nameKey: "exCalculatorName",
    blurbKey: "exCalculatorBlurb",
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
    nameKey: "exPriceName",
    blurbKey: "exPriceBlurb",
    initial: { "qty[0]": 3, "qty[1]": 2, "qty[2]": 1 },
    source: `// Written as in ordinary TypeScript. There are no decimals, so money is in cents.
const PRICE: i32[] = [1250, 899, 19999];
const TAX_BPS: i32 = 880;   // 8.8% (1 is 0.01%)

let qty: i32[3];            // how many of each

let subtotal: i32;
let tax: i32;
let total: i32;
let average: i32;           // per item

export function tick(): void {
  let items: i32 = 0;
  subtotal = 0;
  for (let i: i32 = 0; i < PRICE.length; i++) {
    items += qty[i];
    subtotal += PRICE[i] * qty[i];
  }
  // The division belongs inside Math.round(): outside of it, / drops the fraction.
  // The product before it may be larger than an i32.
  tax = Math.round(subtotal * TAX_BPS / 10000);
  total = subtotal + tax;
  average = Math.round(subtotal / Math.max(items, 1));
}
`,
  },
  {
    nameKey: "exCounterName",
    blurbKey: "exCounterBlurb",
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
    nameKey: "exBouncingName",
    blurbKey: "exBouncingBlurb",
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
    nameKey: "exClampName",
    blurbKey: "exClampBlurb",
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
  {
    nameKey: "exFixedName",
    blurbKey: "exFixedBlurb",
    initial: { intIn: 37, aEnd: 10, bEnd: 20, t: 64 },
    source: `// Fixed-point & integer helpers (no new VM op — they lower to existing
// shifts/mul). Q8 means 8 fractional bits, so 1.0 == 256.
let intIn: i32;   // a plain integer, e.g. 37
let aEnd: i32;    // lerp endpoint A (integer units)
let bEnd: i32;    // lerp endpoint B (integer units)
let t: i32;       // Q8 interpolation parameter: 64 == 0.25

let asFixed: i32;   // tofp: 37 -> 37.0 in Q8 (== 37 << 8)
let backToInt: i32; // fromfp: round(asFixed / 256) back to 37
let midQ8: i32;     // lerp A..B at t, in Q8
let midInt: i32;    // the lerp result rounded back to an integer
let safeMean: i32;  // avg(INT_MAX, INT_MAX) stays INT_MAX (no overflow)

export function tick(): void {
  asFixed = tofp(intIn, 8);          // 37 << 8 == 9472
  backToInt = fromfp(asFixed, 8);    // (9472 + 128) >> 8 == 37
  // interpolate between A and B as Q8, then round back to an integer.
  midQ8 = lerp(tofp(aEnd, 8), tofp(bEnd, 8), t, 8); // 10..20 at 0.25 -> 12.5 Q8
  midInt = fromfp(midQ8, 8);                         // rounds 12.5 -> 13
  // (a & b) + ((a ^ b) >> 1) never overflows the way (a + b) >> 1 would.
  safeMean = avg(2147483647, 2147483647);            // == 2147483647
}
`,
  },
  {
    nameKey: "exIsqrtName",
    blurbKey: "exIsqrtBlurb",
    initial: { n: 1000, perfect: 4096, neg: -5 },
    source: `// isqrt(x) = floor(sqrt(x)) for x >= 0, and 0 for x < 0. It is a dedicated
// VM opcode (ISQRT) because the bit-by-bit method can't be an expression
// macro — it is total (never traps) and branch-free.
let n: i32;
let perfect: i32;
let neg: i32;

let root: i32;        // isqrt(1000) == 31  (31*31=961 <= 1000 < 1024=32*32)
let exact: i32;       // isqrt(4096) == 64  (a perfect square)
let ofNegative: i32;  // isqrt(-5) == 0     (clamped, no trap)
let ceilingRoot: i32; // isqrt(INT_MAX) == 46340 (the largest possible result)

export function tick(): void {
  root = isqrt(n);
  exact = isqrt(perfect);
  ofNegative = isqrt(neg);
  ceilingRoot = isqrt(2147483647);
}
`,
  },
];
