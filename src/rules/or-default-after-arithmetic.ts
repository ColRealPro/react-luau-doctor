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

function canBeNil(operand: SyntaxNode): boolean {
  return ["dot_index_expression", "bracket_index_expression", "identifier"].includes(operand.type);
}

export const orDefaultAfterArithmetic: RuleDefinition = {
  id: "react-luau/or-default-after-arithmetic",
  category: "Correctness",
  severity: "warning",
  description: "A default after `or` never applies to an arithmetic or concatenation result",

  guidance: {
    explanation:
      "Arithmetic and .. bind tighter than or, so `scale * props.size or 1` reads as `(scale * props.size) or 1`. The result is never nil, so the default never applies, and a nil operand errors instead",
    help: "Wrap the operand that can be missing, like `scale * (props.size or 1)`",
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
      const reason = canBeNil(operand)
        ? `${operator} runs first, so a nil ${operandText} errors instead of falling back`
        : `${operator} runs first and its result is never nil`;

      const fixed =
        context.source.slice(left.startIndex, operand.startIndex) +
        `(${operandText} or ${fallbackText})` +
        context.source.slice(operand.endIndex, left.endIndex);

      const orToken = node.children.find((child) => child.type === "or");

      diagnostics.push({
        node: node.startPosition.row === node.endPosition.row ? node : (orToken ?? node),
        highlights: [operand],
        message: `or ${fallbackText} never applies because ${reason}`,
        fixPreview: {
          kind: "review",
          before: node.sourceText.trim(),
          after: fixed,
          note: `Keep the default on ${operandText} so it applies before ${operator}`,
        },
      });
    }

    return diagnostics;
  },
};
