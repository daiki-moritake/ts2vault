// `boolean` in .ts2 (M85): which expressions are booleans, as TypeScript sees it.
//
// To the VM a boolean is an i32, false is 0 and true is 1, so it may stand wherever a
// number may. The other way round a number is refused, as in TypeScript: a boolean that
// held 4 would be true in `if (on)` and not equal to `true`. So a boolean is 0 or 1,
// unless the host wrote another number into its slot. That number is also what a copy of
// it then holds.
//
// A value can also be one or the other: `a > b && n` is false or a number. In TypeScript
// false and 0 are then two values, and `===` tells them apart. The VM cannot. TypeScript
// does not always report such a value where a number belongs, so the compiler refuses it.

import ts from "typescript";

const K = ts.SyntaxKind;

// What a value can be, as a set of bits.
const FALSE = 1;
const TRUE = 2;
const ZERO = 4;
const ONE = 8;
const OTHER = 16; // any other number
/** Next to NUMBER: it may be a character, which is a number here and a string in TypeScript. */
export const TEXT = 32;
export const BOOLEAN = FALSE | TRUE;
export const NUMBER = ZERO | ONE | OTHER;

/** The set for a type by its name in the source. */
export const TYPES = { __proto__: null, boolean: BOOLEAN, i32: NUMBER };

/** Can a value of this set be a boolean as well as a number? */
export const isMixed = (values) => (values & BOOLEAN) !== 0 && (values & NUMBER) !== 0;

/** The set of a variable that starts with one of `values` and can be given others. */
export const widened = (values) =>
  values | (values & BOOLEAN ? BOOLEAN : 0) | (values & NUMBER ? NUMBER : 0);

/** The part of `values` that the VM holds as the constant `v`. */
export const holding = (values, v) =>
  values & (v === 0 ? FALSE | ZERO : v === 1 ? TRUE | ONE : OTHER);

/** Can `===` find a value of `a` and one of `b` equal in the VM and not in TypeScript? */
export const canBeConfused = (a, b) =>
  ((a & FALSE) !== 0 && (b & ZERO) !== 0) ||
  ((a & ZERO) !== 0 && (b & FALSE) !== 0) ||
  ((a & TRUE) !== 0 && (b & ONE) !== 0) ||
  ((a & ONE) !== 0 && (b & TRUE) !== 0);

const COMPARISONS = new Set([
  K.EqualsEqualsToken,
  K.EqualsEqualsEqualsToken,
  K.ExclamationEqualsToken,
  K.ExclamationEqualsEqualsToken,
  K.LessThanToken,
  K.LessThanEqualsToken,
  K.GreaterThanToken,
  K.GreaterThanEqualsToken,
]);

const isLogical = (node) =>
  ts.isBinaryExpression(node) &&
  (node.operatorToken.kind === K.AmpersandAmpersandToken ||
    node.operatorToken.kind === K.BarBarToken);

/**
 * What `node` can be. `b` is the front-end's Builder, which knows the types of the names.
 * The names in `node` must have been resolved already.
 */
export function valuesOf(node, b) {
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) {
    return valuesOf(node.expression, b);
  }
  if (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node)
  ) {
    return only(node.type.kind === K.BooleanKeyword);
  }
  if (isLogical(node)) {
    // The left side is the value only where it decides.
    const left = valuesOf(node.left, b);
    const decides =
      node.operatorToken.kind === K.BarBarToken ? truthy(left) : left & (FALSE | ZERO);
    return decides | valuesOf(node.right, b);
  }
  if (ts.isConditionalExpression(node)) {
    return valuesOf(node.whenTrue, b) | valuesOf(node.whenFalse, b);
  }
  if (node.kind === K.TrueKeyword || node.kind === K.FalseKeyword) return BOOLEAN;
  if (ts.isStringLiteral(node)) return NUMBER | TEXT;
  if (ts.isPrefixUnaryExpression(node)) return only(node.operator === K.ExclamationToken);
  if (ts.isBinaryExpression(node)) return only(COMPARISONS.has(node.operatorToken.kind));
  if (ts.isCallExpression(node)) {
    return only(ts.isIdentifier(node.expression) && b.returnsBoolean(node.expression.text));
  }
  while (ts.isElementAccessExpression(node)) node = node.expression;
  return ts.isIdentifier(node) ? b.valuesOfName(node) : NUMBER;
}

// TypeScript has no type for "any number but 0", so `n || on` can be 0 to it. Follow it
// there: what is a boolean here has to be one to TypeScript, or it would not report
// `=== 0` on it.
const truthy = (values) => values & (values & (ONE | OTHER) ? ~FALSE : TRUE);

const only = (boolean) => (boolean ? BOOLEAN : NUMBER);

/** Is `node` a boolean and nothing else? */
export const isBoolean = (node, b) => (valuesOf(node, b) & NUMBER) === 0;

// --- what the errors say to write ---

/** `node`, a number, as a boolean; undefined if that is too long to print. */
export function asBoolean(node, b) {
  return short(rewrite(node, b));
}

/** `node`, which may be a boolean, as a number; undefined if that is too long to print. */
export function asNumber(node, b) {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  if (node.kind === K.TrueKeyword) return "1";
  if (node.kind === K.FalseKeyword) return "0";
  return short(`+(${node.getText(b.sf)})`);
}

const short = (text) => (text.length <= 60 && !text.includes("\n") ? text : undefined);

function rewrite(node, b) {
  const text = node.getText(b.sf);
  if (isBoolean(node, b)) return text;
  if (ts.isParenthesizedExpression(node)) return `(${rewrite(node.expression, b)})`;
  const known = b.knownValue(node);
  if (known !== undefined) return known === 0 ? "false" : "true";
  if (isLogical(node)) {
    // `|` binds tighter than `&&`, and the `||` written for it does not.
    const isAnd = node.operatorToken.kind === K.AmpersandAmpersandToken;
    const side = (n) =>
      isAnd && n.operatorToken?.kind === K.BarToken && withLogicalOperators(n, b)
        ? `(${rewrite(n, b)})`
        : rewrite(n, b);
    return `${side(node.left)} ${node.operatorToken.getText(b.sf)} ${side(node.right)}`;
  }
  if (ts.isConditionalExpression(node)) {
    const arms = [rewrite(node.whenTrue, b), rewrite(node.whenFalse, b)];
    if (arms.join() === "true,false") return rewrite(node.condition, b); // `a > b ? 1 : 0`
    return `${node.condition.getText(b.sf)} ? ${arms.join(" : ")}`;
  }
  const logical = withLogicalOperators(node, b);
  if (logical) return logical;
  const simple =
    ts.isIdentifier(node) ||
    ts.isCallExpression(node) ||
    ts.isElementAccessExpression(node) ||
    ts.isPropertyAccessExpression(node);
  const operand = simple ? text : `(${text})`;
  // TypeScript may take such a value for a boolean and reject a comparison with 0.
  return isMixed(valuesOf(node, b)) ? `!!${operand}` : `${operand} != 0`;
}

const LOGICAL = {
  __proto__: null,
  [K.AmpersandToken]: "&&",
  [K.BarToken]: "||",
  [K.CaretToken]: "!=",
};

// `p & q`, `p | q` or `p ^ q` of booleans, which TypeScript rejects, with the operators it
// has for them. Undefined for anything else, and where `&&` or `||` would skip a call.
function withLogicalOperators(node, b) {
  if (ts.isParenthesizedExpression(node)) {
    const inner = withLogicalOperators(node.expression, b);
    return inner && `(${inner})`;
  }
  const op = ts.isBinaryExpression(node) && LOGICAL[node.operatorToken.kind];
  if (!op || (op !== "!=" && hasCall(node.right))) return undefined;
  const [left, right] = [node.left, node.right].map((side) => {
    const text = isBoolean(side, b) ? side.getText(b.sf) : withLogicalOperators(side, b);
    return text && op === "!=" && ts.isBinaryExpression(side) ? `(${text})` : text;
  });
  return left && right && `${left} ${op} ${right}`;
}

/** Is there a call anywhere in `node`? */
export const hasCall = (node) => ts.isCallExpression(node) || !!ts.forEachChild(node, hasCall);
