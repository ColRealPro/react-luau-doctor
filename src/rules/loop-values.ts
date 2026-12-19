import { parameterNames } from "../ast/captures";
import { localValueBinding, unwrapExpression } from "../ast/local-values";
import { variableListTargets } from "../ast/walk";
import type { SyntaxNode } from "../syntax";
import type { RuleContext } from "../types";

export interface LoopValue {
  loop: SyntaxNode;
  /** The table the loop walks, without a pairs or ipairs wrapper */
  iterated: SyntaxNode;
}

function genericClause(loop: SyntaxNode): SyntaxNode | null {
  return loop.namedChildren.find((child) => child.type === "for_generic_clause") ?? null;
}

/** Unwraps `pairs(t)` and `ipairs(t)` to `t` */
export function iteratedTable(context: RuleContext, expression: SyntaxNode): SyntaxNode {
  const node = unwrapExpression(expression);

  if (node.type !== "function_call") return node;

  const path = context.getCallPath(node);
  const argument = context.callArguments(node)[0];

  return (path === "pairs" || path === "ipairs") && argument ? unwrapExpression(argument) : node;
}

function isReassignedBefore(context: RuleContext, identifier: SyntaxNode, loop: SyntaxNode): boolean {
  const body = loop.namedChildren.find((child) => child.type === "block");

  if (!body) return false;

  for (const node of context.walk(body)) {
    if (node.startIndex >= identifier.startIndex) break;
    if (node.type !== "assignment_statement" || node.parent?.type === "variable_declaration") continue;

    const targets = variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"));
    if (targets.some((target) => target.type === "identifier" && target.text === identifier.text)) return true;
  }

  return false;
}

/** The loop that binds `identifier` as the value of a generic `for`, if it is still that value here */
export function loopValueOf(context: RuleContext, identifier: SyntaxNode): LoopValue | null {
  if (identifier.type !== "identifier" || localValueBinding(context, identifier) !== null) return null;

  const name = identifier.text;

  for (let current = identifier.parent; current; current = current.parent) {
    if (
      (current.type === "function_definition" || current.type === "function_declaration") &&
      parameterNames(current).has(name)
    )
      return null;

    if (current.type !== "for_statement") continue;

    const clause = genericClause(current);

    if (!clause) {
      if (current.namedChildren[0]?.namedChildren[0]?.text === name) return null;
      continue;
    }

    const names = variableListTargets(clause.namedChildren.find((child) => child.type === "variable_list"));
    const index = names.findIndex((target) => target.text === name);

    if (index < 0) continue;

    const iterated = clause.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
    const body = current.namedChildren.find((child) => child.type === "block");

    if (!body || identifier.startIndex < body.startIndex || identifier.endIndex > body.endIndex) continue;
    if (index !== 1 || !iterated || isReassignedBefore(context, identifier, current)) return null;

    return { loop: current, iterated: iteratedTable(context, iterated) };
  }

  return null;
}
