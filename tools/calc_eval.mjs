import { CALC_MAX_EXPRESSION_CHARS, calcEval } from "../lib/calc.mjs";

export default {
  name: "calc_eval",
  description:
    "Evaluate an arithmetic expression exactly instead of doing mental " +
    "math. Supports numbers, + - * / % ^ (power), parentheses, constants " +
    "pi and e, and functions sqrt, abs, round, floor, ceil, min, max, " +
    "log (natural), exp. Example: \"sqrt(2)^2 + 3*(4+1)\" or \"min(8, 3, 5)\". " +
    "Write multiplication explicitly (2*pi, not 2pi). Anything else — " +
    `names, units, text — is rejected. Max ${CALC_MAX_EXPRESSION_CHARS} characters.`,
  inputSchema: {
    type: "object",
    properties: {
      expression: {
        type: "string",
        description: "Arithmetic expression, e.g. \"(12.5 * 4) / sqrt(9)\".",
      },
    },
    required: ["expression"],
    additionalProperties: false,
  },
  handler: async ({ expression } = {}) => calcEval(expression),
};
