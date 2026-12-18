// Safe arithmetic evaluator for the calc_eval tool.
//
// A hand-written tokenizer + recursive-descent parser. No eval, no
// Function constructor, no property access, no identifiers beyond the
// whitelisted functions and constants. Anything else is a clear error.
//
// Grammar:
//   expr    := term (("+" | "-") term)*
//   term    := unary (("*" | "/" | "%") unary)*
//   unary   := ("-" | "+") unary | power
//   power   := primary ("^" unary)?        // right-associative
//   primary := number | constant | function "(" args ")" | "(" expr ")"

export const CALC_MAX_EXPRESSION_CHARS = 500;

const CONSTANTS = { pi: Math.PI, e: Math.E };

const FUNCTIONS = {
  sqrt: { arity: [1, 1], fn: ([x]) => Math.sqrt(x) },
  abs: { arity: [1, 1], fn: ([x]) => Math.abs(x) },
  round: { arity: [1, 1], fn: ([x]) => Math.round(x) },
  floor: { arity: [1, 1], fn: ([x]) => Math.floor(x) },
  ceil: { arity: [1, 1], fn: ([x]) => Math.ceil(x) },
  log: { arity: [1, 1], fn: ([x]) => Math.log(x) },
  exp: { arity: [1, 1], fn: ([x]) => Math.exp(x) },
  min: { arity: [1, Infinity], fn: (args) => Math.min(...args) },
  max: { arity: [1, Infinity], fn: (args) => Math.max(...args) },
};

function tokenize(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const match = input.slice(i).match(/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/);
      if (!match) throw new Error(`invalid number at position ${i + 1}`);
      tokens.push({ type: "number", value: Number(match[0]), pos: i });
      i += match[0].length;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const match = input.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
      tokens.push({ type: "ident", value: match[0].toLowerCase(), pos: i });
      i += match[0].length;
      continue;
    }
    if ("+-*/%^(),".includes(ch)) {
      tokens.push({ type: ch, pos: i });
      i++;
      continue;
    }
    throw new Error(
      `unexpected character ${JSON.stringify(ch)} at position ${i + 1}; ` +
        "only numbers, + - * / % ^, parentheses, and the listed functions/constants are allowed",
    );
  }
  return tokens;
}

export function calcEval(expression) {
  if (typeof expression !== "string" || expression.trim().length === 0) {
    throw new Error("expression is required and must be a non-empty string");
  }
  if (expression.length > CALC_MAX_EXPRESSION_CHARS) {
    throw new Error(
      `expression is too long (max ${CALC_MAX_EXPRESSION_CHARS} characters)`,
    );
  }
  const tokens = tokenize(expression);
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function expect(type) {
    const token = next();
    if (!token || token.type !== type) {
      throw new Error(
        `expected "${type}"${token ? ` at position ${token.pos + 1}` : " at end of expression"}`,
      );
    }
  }

  function parseExpression() {
    let value = parseTerm();
    while (peek()?.type === "+" || peek()?.type === "-") {
      const op = next().type;
      const rhs = parseTerm();
      value = op === "+" ? value + rhs : value - rhs;
    }
    return value;
  }

  function parseTerm() {
    let value = parseUnary();
    while (["*", "/", "%"].includes(peek()?.type)) {
      const op = next().type;
      const rhs = parseUnary();
      if ((op === "/" || op === "%") && rhs === 0) {
        throw new Error(op === "/" ? "division by zero" : "modulo by zero");
      }
      value = op === "*" ? value * rhs : op === "/" ? value / rhs : value % rhs;
    }
    return value;
  }

  function parseUnary() {
    if (peek()?.type === "-") {
      next();
      return -parseUnary();
    }
    if (peek()?.type === "+") {
      next();
      return parseUnary();
    }
    return parsePower();
  }

  function parsePower() {
    const base = parsePrimary();
    if (peek()?.type === "^") {
      next();
      const exponent = parseUnary();
      return base ** exponent;
    }
    return base;
  }

  function parsePrimary() {
    const token = next();
    if (!token) throw new Error("unexpected end of expression");
    if (token.type === "number") return token.value;
    if (token.type === "(") {
      const value = parseExpression();
      expect(")");
      return value;
    }
    if (token.type === "ident") {
      if (Object.hasOwn(CONSTANTS, token.value)) return CONSTANTS[token.value];
      const fn = FUNCTIONS[token.value];
      if (!fn) {
        throw new Error(
          `unknown name "${token.value}"; allowed functions: ${Object.keys(FUNCTIONS).join(", ")}; ` +
            `allowed constants: ${Object.keys(CONSTANTS).join(", ")}`,
        );
      }
      expect("(");
      const args = [];
      if (peek()?.type !== ")") {
        args.push(parseExpression());
        while (peek()?.type === ",") {
          next();
          args.push(parseExpression());
        }
      }
      expect(")");
      const [minArity, maxArity] = fn.arity;
      if (args.length < minArity || args.length > maxArity) {
        throw new Error(
          `${token.value}() takes ${minArity === maxArity ? minArity : `${minArity} or more`} ` +
            `argument(s), got ${args.length}`,
        );
      }
      return fn.fn(args);
    }
    throw new Error(`unexpected "${token.type}" at position ${token.pos + 1}`);
  }

  const result = parseExpression();
  if (pos < tokens.length) {
    const token = tokens[pos];
    throw new Error(
      `unexpected trailing input at position ${token.pos + 1}; ` +
        "implicit multiplication is not supported — write 2*pi, not 2pi",
    );
  }
  if (typeof result !== "number" || Number.isNaN(result)) {
    throw new Error("expression result is not a number (check domains, e.g. sqrt of a negative)");
  }
  if (!Number.isFinite(result)) {
    throw new Error("expression result is infinite or overflowed");
  }
  // Trim float noise for display without hiding real precision.
  const display = Number.isInteger(result)
    ? String(result)
    : String(Number(result.toPrecision(12)));
  return `${expression.trim()} = ${display}`;
}
