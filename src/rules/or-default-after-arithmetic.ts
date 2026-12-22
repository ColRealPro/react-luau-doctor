import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, RuleDefinition } from "../types";

const ARITHMETIC = new Set(["+", "-", "*", "/", "//", "%", "^", ".."]);
const UNARY_ARITHMETIC = new Set(["-", "#"]);

export function operatorOf(node: SyntaxNode): string | null {
  return node.children.find((child) => !node.namedChildren.includes(child))?.type ?? null;
}

// The operand that sits next to `or`, which is the one the author most likely meant to default
function operandBeforeOr(expression: SyntaxNode): { operator: string; operand: SyntaxNode } | null {
  const operator = operatorOf(expression);
  if (!operator) return null;

  if (expression.type === "binary_expression" && ARITHMETIC.has(operator)) {
    const operand = expression.childForFieldName("right");
    return operand ? { operator, operand } : null;
  }

  if (expression.type === "unary_expression" && UNARY_ARITHMETIC.has(operator)) {
    const operand = expression.childForFieldName("operand");
    return operand ? { operator, operand } : null;
  }

  return null;
}

export const orDefaultAfterArithmetic: RuleDefinition = {
  id: "react-luau/or-default-after-arithmetic",
  category: "Luau",
  severity: "warning",
  description: "A default after `or` never applies to an arithmetic or concatenation result",

  guidance: {
    explanation:
      "Luau does the calculation before it looks at the default, so a * b or c means (a * b) or c. If a value is nil, the calculation throws an error before the default can be used",
    help: "Put the default next to the value that can be nil, like a * (b or c)",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const node of context.walk()) {
      if (node.type !== "binary_expression" || operatorOf(node) !== "or") continue;

      const left = node.childForFieldName("left");
      const fallback = node.childForFieldName("right");
      if (!left || !fallback) continue;

      const target = operandBeforeOr(left);
      if (!target) continue;

      const { operator, operand } = target;
      const fallbackText = fallback.sourceText.trim();
      const operandText = operand.sourceText.trim();
      const fixed =
        context.source.slice(left.startIndex, operand.startIndex) +
        `(${operandText} or ${fallbackText})` +
        context.source.slice(operand.endIndex, left.endIndex);

      const orToken = node.children.find((child) => child.type === "or");

      diagnostics.push({
        node: node.startPosition.row === node.endPosition.row ? node : (orToken ?? node),
        highlights: [operand],
        message: `or ${fallbackText} never applies because ${operator} runs first`,
        fixPreview: {
          kind: "review",
          before: node.sourceText.trim(),
          after: fixed,
        },
      });
    }

    return diagnostics;
  },
};
