// `Math.*` in .ts2 (M84): reads a use of `Math` and says which integer operation it is.
//
// The rule is that an accepted call gives the number TypeScript gives. `Math.max`, `abs`
// and `imul` see integers here as there, so they need no care. Rounding does: `/` is an
// integer division in .ts2, so in `Math.floor(a / b)` the fraction would be gone before
// Math.floor saw it, and -7 / 2 would give -3 instead of -4. A division right inside a
// rounding function is therefore read together with it, as one operation (`quotient`).
// Where the fraction is lost before that, as in `Math.floor(a / b * c)` or in a variable,
// no rounding can bring it back, and the call is refused with the way to write it.

import ts from "typescript";
import { ROUNDING } from "./opcodes.js";

const K = ts.SyntaxKind;
const UINT_MAX = 0xffffffff;

// The fewest and the most arguments of each supported function.
const ARGUMENTS = {
  __proto__: null,
  max: [1, Infinity],
  min: [1, Infinity],
  abs: [1, 1],
  sign: [1, 1],
  imul: [2, 2],
  pow: [2, 2],
  floor: [1, 1],
  ceil: [1, 1],
  round: [1, 1],
  trunc: [1, 1],
};

const SUPPORTED =
  "Math.max, min, abs, sign, floor, ceil, round, trunc, imul and pow, and Math.sqrt inside Math.floor";

/**
 * Read `Math.name(...)`. `b` is the front-end's Builder, for its errors and its check of
 * type assertions.
 *
 * @returns {{ op: string, args: ts.Expression[], rounding?: string, reason?: string }}
 *   `op` is
 *   - `max` `min` `abs` `sign` `imul` `pow`: that function of `args`;
 *   - `quotient`: `args` is [a, d] for a / d or [a, b, d] for a * b / d, rounded as the
 *     Math function named `rounding` does;
 *   - `isqrt`: the integer square root of args[0];
 *   - `refused`: an error with this `reason`, unless `args` have one of their own, which
 *     says more (`Math.round(x * 1.1)`).
 */
export function readMathCall(node, b) {
  const name = node.expression.name.text;
  const args = [...node.arguments];
  const limits = ARGUMENTS[name];
  if (!limits) throw b.err(node, unsupportedFunction(name));
  const [least, most] = limits;
  const count = most === Infinity ? `at least ${least}` : `exactly ${least}`;
  const takes = `Math.${name}() takes ${count} argument${least === 1 ? "" : "s"}`;
  const spread = args.find(ts.isSpreadElement);
  if (spread) {
    const instead =
      most === Infinity
        ? `go through the array in a loop, e.g. for (const x of arr) m = Math.${name}(m, x);`
        : takes;
    throw b.err(spread, `\`...\` is not supported; ${instead}`);
  }
  if (args.length < least || args.length > most) throw b.err(node, takes);
  if (ROUNDING[name] === undefined) {
    if (name !== "imul") checkLiterals(args, name, b);
    return { op: name, args };
  }

  const value = bare(args[0], b);
  if (isMathSqrt(value, b)) {
    if (name !== "floor" && name !== "trunc") {
      throw b.err(
        node,
        `a square root can only be rounded down: write Math.floor(Math.sqrt(x)). Math.${name}(Math.sqrt(x)) is not supported`,
      );
    }
    b.checkCallSyntax(value);
    b.checkNoOptionalChain(value.expression);
    if (value.arguments.length !== 1) {
      throw b.err(value, "Math.sqrt() takes exactly 1 argument");
    }
    checkNoFraction(value.arguments[0], name, b);
    checkLiterals(value.arguments, "sqrt", b);
    return { op: "isqrt", args: [...value.arguments] };
  }
  if (!isBinary(value, K.SlashToken)) {
    checkNoFraction(value, name, b);
    return {
      op: "refused",
      args,
      reason: `Math.${name}() has nothing to round here: every value is an i32, and a division outside of it has already dropped its fraction. Put the division inside, as in Math.${name}(a / b), or leave Math.${name}() out`,
    };
  }
  const dividend = bare(value.left, b);
  if (isBinary(dividend, K.SlashToken)) {
    throw b.err(
      dividend.operatorToken,
      `Math.${name}() can round only one division, and this \`/\` would drop its fraction before that. Divide once, as in Math.${name}(a / (b * c))`,
    );
  }
  checkNoFraction(dividend, name, b);
  checkNoFraction(value.right, name, b);
  const operands = isBinary(dividend, K.AsteriskToken)
    ? [dividend.left, dividend.right, value.right]
    : [value.left, value.right];
  checkLiterals(operands, name, b);
  return { op: "quotient", rounding: name, args: operands };
}

// A literal above the i32 range stands for its bits, as in the color 0xff8800ff. Read as a
// number, which is how these functions read it, it is negative here and not in TypeScript.
// With a minus in front it is the other way round.
function checkLiterals(args, name, b) {
  for (const operand of args.flatMap((arg) => results(arg, b))) {
    const n = literalValue(operand, b);
    // The literal itself is refused where it is lowered if it has more than 32 bits.
    if (n !== undefined && n !== (n | 0) && Math.abs(n) <= UINT_MAX) {
      throw b.err(
        operand,
        `${operand.getText(b.sf)} does not fit in an i32, and Math.${name}() would see ${n | 0} instead`,
      );
    }
  }
}

// The parts of `node` that it can have the value of: `a || b` is one of the two, and
// `a && b` is b, or a where that is 0.
function results(node, b) {
  node = bare(node, b);
  if (ts.isConditionalExpression(node)) {
    return [...results(node.whenTrue, b), ...results(node.whenFalse, b)];
  }
  if (isBinary(node, K.BarBarToken)) return [...results(node.left, b), ...results(node.right, b)];
  if (isBinary(node, K.AmpersandAmpersandToken)) return results(node.right, b);
  return [node];
}

// The value in TypeScript of a number with any signs in front, or undefined for anything else.
function literalValue(node, b) {
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (!isSigned(node)) return undefined;
  const n = literalValue(bare(node.operand, b), b);
  return n !== undefined && node.operator === K.MinusToken ? -n : n;
}

function isSigned(node) {
  return (
    ts.isPrefixUnaryExpression(node) &&
    (node.operator === K.MinusToken || node.operator === K.PlusToken)
  );
}

/** Why `Math.name` cannot stand on its own as a value. */
export function mathValueError(name) {
  if (typeof Math[name] === "function") {
    return ARGUMENTS[name] ? `\`Math.${name}\` is a function: call it` : unsupportedFunction(name);
  }
  if (!Object.hasOwn(Math, name)) return `Math has no member '${name}'`;
  const fixed = Math.round(Math[name] * 256);
  return `\`Math.${name}\` is a fraction, and every value here is an i32. Use it in fixed point: ${fixed} is ${name} with 8 fraction bits, as in mulfp(x, ${fixed}, 8)`;
}

function unsupportedFunction(name) {
  if (name === "random") {
    return '`Math.random()` is not supported, because the VM has no random numbers. Keep a seed in a state slot and compute them from it: see "Random numbers" in docs/language.en.md';
  }
  if (name === "sqrt") {
    return "`Math.sqrt()` gives a fraction, and every value here is an i32. Write Math.floor(Math.sqrt(x)), or isqrt(x)";
  }
  if (name === "hypot") {
    return "`Math.hypot()` gives a fraction, and every value here is an i32. Write isqrt(x * x + y * y)";
  }
  return `\`Math.${name}()\` is not supported. There are ${SUPPORTED}. For a function with fractions, use a \`const\` table of fixed-point values`;
}

function isBinary(node, operator) {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === operator;
}

function isMathSqrt(node, b) {
  return (
    ts.isCallExpression(node) && b.isMath(node.expression) && node.expression.name.text === "sqrt"
  );
}

// `node` without the parentheses and assertions around it, which do nothing at run time.
// `as boolean` stays: whether its operand is one is checked where the whole is lowered.
function bare(node, b) {
  while (ts.isParenthesizedExpression(node) || (b.isErasedAssertion(node) && !toBoolean(node))) {
    node = node.expression;
  }
  return node;
}

const toBoolean = (assertion) => assertion.type?.kind === K.BooleanKeyword;

// Operators that hand on the fraction of an operand. The others (bitwise, comparisons)
// give a whole number in TypeScript too.
const KEEP_FRACTION = new Set([
  K.PlusToken,
  K.MinusToken,
  K.AsteriskToken,
  K.PercentToken,
  K.AsteriskAsteriskToken,
  K.AmpersandAmpersandToken,
  K.BarBarToken,
]);
const KEEP_FRACTION_CALLS = new Set(["max", "min", "abs", "pow"]);
// The built-ins that are such a function by another name.
const KEEP_FRACTION_BUILTINS = new Set(["max", "min", "abs", "max3", "min3", "clamp"]);

// Does the call `node` hand on the fraction of an argument?
function keepsFraction({ expression: callee }, b) {
  if (ts.isIdentifier(callee)) return KEEP_FRACTION_BUILTINS.has(callee.text);
  return b.isMath(callee) && KEEP_FRACTION_CALLS.has(callee.name.text);
}

// The division in `node` whose fraction would be part of its value in TypeScript.
function divisionIn(node, b) {
  node = bare(node, b);
  if (ts.isBinaryExpression(node)) {
    if (node.operatorToken.kind === K.SlashToken) return node;
    if (!KEEP_FRACTION.has(node.operatorToken.kind)) return undefined;
    return divisionIn(node.left, b) ?? divisionIn(node.right, b);
  }
  if (isSigned(node)) return divisionIn(node.operand, b);
  if (ts.isConditionalExpression(node)) {
    return divisionIn(node.whenTrue, b) ?? divisionIn(node.whenFalse, b);
  }
  if (ts.isCallExpression(node) && keepsFraction(node, b)) {
    for (const a of node.arguments) {
      const found = divisionIn(a, b);
      if (found) return found;
    }
  }
  return undefined;
}

function checkNoFraction(node, name, b) {
  const division = divisionIn(node, b);
  if (!division) return;
  // A whole number can be added after the rounding, but not after Math.trunc, which rounds
  // up below zero: 1 + -1 / 2 is 0.5 and gives 0, while 1 + Math.trunc(-1 / 2) is 1.
  const sum =
    name === "trunc"
      ? "for a / b + c write Math.trunc((a + b * c) / b)"
      : `for a / b + c write Math.${name}(a / b) + c, and for c - a / b write Math.${name}(-a / b) + c`;
  throw b.err(
    division.operatorToken,
    `Math.${name}() can round a division only as its last step. This \`/\` would drop its fraction before that, which TypeScript does not do. Divide last: for a / b * c write Math.${name}(a * c / b), ${sum}`,
  );
}

// Operators that take their operands as i32, which cuts off a fraction.
const TRUNCATE = new Set([
  K.BarToken,
  K.AmpersandToken,
  K.CaretToken,
  K.LessThanLessThanToken,
  K.GreaterThanGreaterThanToken,
  K.GreaterThanGreaterThanGreaterThanToken,
]);

/**
 * The name of the function that rounds the value of `node` in TypeScript, or undefined:
 * floor for the literal in `Math.floor(x * 1.5 + 1)`, trunc for that in `x * 1.5 | 0`,
 * none for that in `Math.floor(arr[x * 1.5] / 2)`.
 */
export function roundingAround(node, b) {
  for (let n = node.parent; n; n = n.parent) {
    if (ts.isCallExpression(n)) {
      if (b.isMath(n.expression) && ROUNDING[n.expression.name.text] !== undefined) {
        return n.expression.name.text;
      }
      if (!keepsFraction(n, b)) return undefined;
    } else if (ts.isBinaryExpression(n)) {
      const { kind } = n.operatorToken;
      if (TRUNCATE.has(kind)) return "trunc";
      if (kind !== K.SlashToken && !KEEP_FRACTION.has(kind)) return undefined;
    } else if (ts.isPrefixUnaryExpression(n) && n.operator === K.TildeToken) {
      return "trunc";
    } else if (
      !ts.isConditionalExpression(n) &&
      !ts.isParenthesizedExpression(n) &&
      !isSigned(n) &&
      !b.isErasedAssertion(n)
    ) {
      return undefined;
    }
  }
  return undefined;
}
