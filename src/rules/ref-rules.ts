import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { normalizeExpressionText, sameNode } from "../ast/walk";
import { unwrapExpression } from "../ast/local-values";
import { assignmentLeft, assignmentTargetNode, declarationNames, isBindingShadowedBetween } from "./helpers";

function refRootFromTarget(target: string, refs: Set<string>): string | null {
  const match = target.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*current\b/);
  if (!match || !refs.has(match[1])) return null;
  return match[1];
}

function andOperands(condition: SyntaxNode): SyntaxNode[] {
  const value = unwrapExpression(condition);
  if (value.type !== "binary_expression" || !value.children.some((token) => token.type === "and")) return [value];
  return value.namedChildren.flatMap(andOperands);
}

function isNilGuard(condition: SyntaxNode, refName: string): boolean {
  const target = `${refName}.current`;
  const text = condition.text.replace(/\s+/g, "");
  return text === `${target}==nil` || text === `nil==${target}` || text === `not${target}`;
}

// Refs filled together, such as a binding and its setter, share the check of one of them
function fillsGuardedRef(block: SyntaxNode, condition: SyntaxNode): boolean {
  return andOperands(condition).some((operand) => block.namedChildren.some((statement) => {
    const name = statement.type === "assignment_statement"
      ? normalizeExpressionText(assignmentLeft(statement.text)).match(/^([A-Za-z_][A-Za-z0-9_]*)\.current$/)?.[1]
      : undefined;
    return Boolean(name && isNilGuard(operand, name));
  }));
}

function isNilGuardedLazyInit(node: SyntaxNode, refName: string): boolean {
  let current = node.parent;
  let previous = node;
  while (current) {
    // The guard may enclose further branches that pick the initial value
    const condition = current.type === "if_statement" && current.childForFieldName("consequence")?.id === previous.id
      ? current.childForFieldName("condition")
      : null;
    if (condition && andOperands(condition).some((operand) => isNilGuard(operand, refName))) return true;
    if (condition && previous.type === "block" && fillsGuardedRef(previous, condition)) return true;
    if (current.type === "function_definition" || current.type === "function_declaration") return false;
    previous = current;
    current = current.parent;
  }
  return false;
}

function assignmentRight(text: string): string | null {
  const match = text.match(/^(?:.*?)(?:\+=|-=|\*=|\/=|%=|\^=|\.\.=|=)\s*(.+)$/s);
  return match?.[1]?.trim() ?? null;
}

function refDeclaration(owner: FunctionInfo, refName: string, context: RuleContext): SyntaxNode | null {
  if (!owner.body) return null;
  for (const statement of owner.body.namedChildren) {
    if (statement.type !== "variable_declaration") continue;
    const names = declarationNames(statement);
    const index = names.indexOf(refName);
    if (index === -1) continue;
    const assignment = statement.namedChildren.find((child) => child.type === "assignment_statement");
    const expressions = assignment?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
    const expression = expressions[index] ?? expressions[0];
    if (!expression || expression.type !== "function_call") continue;
    if (context.resolveCallPath(context.getCallPath(expression) ?? "") === "React.useRef") return statement;
  }
  return null;
}

function refInitializer(owner: FunctionInfo, refName: string, context: RuleContext): string | null {
  if (!owner.body) return null;
  for (const statement of owner.body.namedChildren) {
    if (statement.type !== "variable_declaration") continue;
    const names = declarationNames(statement);
    const index = names.indexOf(refName);
    if (index === -1) continue;
    const assignment = statement.namedChildren.find((child) => child.type === "assignment_statement");
    const expressions = assignment?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
    const expression = expressions[index] ?? expressions[0];
    if (!expression || expression.type !== "function_call") return null;
    const path = context.resolveCallPath(context.getCallPath(expression) ?? "");
    if (path !== "React.useRef") return null;
    return context.callArguments(expression)[0]?.text.trim() ?? "nil";
  }
  return null;
}

function isTopLevelOwnerStatement(node: SyntaxNode, owner: FunctionInfo): boolean {
  let current = node.parent;
  while (current && !sameNode(current, owner.node)) {
    if (current.type === "if_statement" || current.type === "for_statement" || current.type === "while_statement" || current.type === "repeat_statement") {
      return false;
    }
    if (current.type === "function_definition" || current.type === "function_declaration") return false;
    current = current.parent;
  }
  return Boolean(current);
}


function exactRefCurrentTarget(node: SyntaxNode, refName: string): boolean {
  return normalizeExpressionText(assignmentLeft(node.text)) === `${refName}.current`;
}

function fieldRefCurrentTarget(node: SyntaxNode, refName: string): boolean {
  const target = normalizeExpressionText(assignmentLeft(node.text));
  return target.startsWith(`${refName}.current.`) && /^[\w.]+$/.test(target);
}

function isWriteTarget(node: SyntaxNode, owner: FunctionInfo): boolean {
  let current: SyntaxNode | null = node;
  while (current?.parent && !sameNode(current, owner.node)) {
    if (current.parent.type === "assignment_statement") return sameNode(current.parent.namedChildren[0], current);
    if (current.parent.type === "update_statement") return false;
    current = current.parent;
  }
  return false;
}

function isLazyInitGuard(node: SyntaxNode, refName: string): boolean {
  const comparison = node.parent;
  if (!comparison || !isNilGuard(comparison, refName)) return false;

  let condition = comparison;
  while (condition.parent && condition.parent.type !== "if_statement") {
    if (condition.parent.type !== "binary_expression" && condition.parent.type !== "parenthesized_expression") return false;
    condition = condition.parent;
  }
  const consequence = condition.parent?.childForFieldName("consequence");
  return Boolean(consequence?.namedChildren.some((child) =>
    child.type === "assignment_statement" && exactRefCurrentTarget(child, refName)));
}

function hasDirectRenderRead(owner: FunctionInfo, refName: string, context: RuleContext): boolean {
  if (!owner.body) return false;
  const target = `${refName}.current`;

  for (const candidate of context.walk(owner.body)) {
    if (candidate.type !== "dot_index_expression" || normalizeExpressionText(candidate.text) !== target) continue;
    if (!context.isDirectlyExecutedInFunction(candidate, owner)) continue;
    if (!isWriteTarget(candidate, owner) && !isLazyInitGuard(candidate, refName)) return true;
  }

  return false;
}

// An unconditional write with nothing in render reading the ref back is the standard
// latest-value mirror read later by effects and handlers
function isPlainLatestValueMirror(node: SyntaxNode, owner: FunctionInfo, refName: string, context: RuleContext): boolean {
  return node.type === "assignment_statement" &&
    (exactRefCurrentTarget(node, refName) || fieldRefCurrentTarget(node, refName)) &&
    isTopLevelOwnerStatement(node, owner) &&
    !hasDirectRenderRead(owner, refName, context);
}

function isLatestValueMirror(node: SyntaxNode, owner: FunctionInfo, refName: string, context: RuleContext): boolean {
  if (node.type !== "assignment_statement" || !exactRefCurrentTarget(node, refName)) return false;
  const right = assignmentRight(node.text);
  if (!right) return false;

  const initializer = refInitializer(owner, refName, context);
  if (initializer !== null && normalizeExpressionText(right) === normalizeExpressionText(initializer)) return true;

  // A direct top-level `ref.current = renderValue` is the common use-latest
  // mirror pattern even when the ref used a neutral initial value such as false.
  // Nested writes remain warnings because they are usually imperative render work
  if (isTopLevelOwnerStatement(node, owner)) {
    return /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(normalizeExpressionText(right));
  }

  // A render-computed ref that is only written during render and read later by
  // effects/events is another use-latest mirror shape. The conditional/looped
  // write can still observe a pre-commit render, so keep it visible as a
  // suggestion rather than treating it as fully safe
  return !hasDirectRenderRead(owner, refName, context);
}

const TABLE_MUTATORS = new Set(["table.insert", "table.remove", "table.clear", "table.sort"]);

function mutatedRefTarget(node: SyntaxNode, context: RuleContext): SyntaxNode | null {
  if (node.type === "assignment_statement" || node.type === "update_statement") return assignmentTargetNode(node);
  if (node.type !== "function_call" || !TABLE_MUTATORS.has(context.getCallPath(node) ?? "")) return null;
  return context.callArguments(node)[0] ?? null;
}

/** Whether render writes ref.current itself, so a dependency on it is compared with a value this render knows */
export function rendersWriteRef(owner: FunctionInfo, refName: string, context: RuleContext): boolean {
  if (!owner.body) return false;
  for (const node of context.walk(owner.body)) {
    if (node.type !== "assignment_statement" && node.type !== "update_statement") continue;
    if (exactRefCurrentTarget(node, refName) && context.isDirectlyExecutedInFunction(node, owner)) return true;
  }
  return false;
}

export const noRefCurrentInRender: RuleDefinition = {
  id: "react-luau/no-ref-current-in-render",
  category: "Render",
  severity: "warning",
  description: "Avoid mutating ref.current during render except for predictable initialization or deliberate latest-value mirrors",

  guidance: {
    explanation: "React can start a render and then throw it away without showing it. The ref keeps the change anyway, so it no longer matches what is on screen",
    help: "Change the ref in an event handler or an effect",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const node of context.walk()) {
      const targetNode = mutatedRefTarget(node, context);
      if (!targetNode) continue;
      const owner = context.nearestFunction(node);
      if (!owner || (!owner.isComponent && !owner.isHook)) continue;
      if (!context.isDirectlyExecutedInFunction(node, owner)) continue;
      const refs = context.model.refVariablesByFunction.get(owner.node.id) ?? new Set<string>();
      const refName = refRootFromTarget(targetNode.text, refs);
      if (!refName || isNilGuardedLazyInit(node, refName)) continue;
      const declaration = refDeclaration(owner, refName, context);
      if (isBindingShadowedBetween(node, owner, refName, declaration)) continue;
      if (isPlainLatestValueMirror(node, owner, refName, context)) continue;

      const latestValueMirror = isLatestValueMirror(node, owner, refName, context);
      const readBack = latestValueMirror && hasDirectRenderRead(owner, refName, context);
      diagnostics.push({
        node: targetNode,
        severity: latestValueMirror ? "suggestion" : "warning",
        message: readBack
          ? `${refName}.current is written and read during render`
          : latestValueMirror
          ? `${refName}.current is set to the latest value during render`
          : `${refName}.current is changed during ${owner.isHook ? "hook" : "component"} render`,
        help: readBack
          ? "Keep the previous value in state, or set the ref in an effect"
          : latestValueMirror
          ? "Set the ref in an effect"
          : "Change the ref in an event handler or an effect",
      });
    }

    return diagnostics;
  },
};
