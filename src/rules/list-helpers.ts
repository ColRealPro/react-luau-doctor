import type { SyntaxNode } from "../syntax";
import type { RuleContext } from "../types";
import { calledFunctions, globalPath, returnedValues, type CodeScope, type CodeValue } from "../ast/called-code";
import { localValueBinding, unwrapExpression } from "../ast/local-values";
import { normalizeExpressionText, variableListTargets } from "../ast/walk";
import { filterGuard, isRandomSource, type ListChange } from "./list-reordering";

const MAX_HELPERS = 6;

export interface HelperChange {
  change: ListChange;
  /** The helper picks a different order every time, even for the same list */
  random: boolean;
}

interface Loop {
  /** Names that hold the position or key the loop is on */
  positions: Set<string>;
  backwards: boolean;
}

function enclosingLoop(node: SyntaxNode, boundary: SyntaxNode): Loop | null {
  for (let current = node.parent; current && current.id !== boundary.id; current = current.parent) {
    if (current.type !== "for_statement") continue;

    const numeric = current.namedChildren.find((child) => child.type === "for_numeric_clause");
    if (numeric) {
      const [name, , , step] = numeric.namedChildren;
      return { positions: new Set([name.text]), backwards: step?.text.trimStart().startsWith("-") ?? false };
    }

    const generic = current.namedChildren.find((child) => child.type === "for_generic_clause");
    const [key] = variableListTargets(generic?.namedChildren.find((child) => child.type === "variable_list"));
    return { positions: new Set(key ? [key.text] : []), backwards: false };
  }

  return null;
}

function valueOf(node: SyntaxNode, context: RuleContext): SyntaxNode {
  const value = unwrapExpression(node);
  const binding = localValueBinding(context, value);
  return binding && binding.returnIndex === 0 ? unwrapExpression(binding.value) : value;
}

function isIndexOf(node: SyntaxNode | undefined, table: string): boolean {
  return node?.type === "bracket_index_expression" && node.namedChildren[0]?.text === table;
}

// How one statement fills or changes the list a helper returns, or null when items keep their place
function statementChange(node: SyntaxNode, list: string, fn: CodeValue): ListChange | null {
  const { context } = fn.scope;

  if (node.type === "function_call") {
    const [target, position, item] = context.callArguments(node);
    if (!target || unwrapExpression(target).text !== list) return null;

    const path = globalPath(node.childForFieldName("name"), fn.scope);
    if (path === "table.sort") return "sorted";
    if (path === "table.remove") return position && normalizeExpressionText(position.text) !== `#${list}` ? "removed" : null;
    if (path !== "table.insert") return null;
    if (item && normalizeExpressionText(position.text) !== `#${list}+1`) return "inserted";
    if (filterGuard(context, node, fn.node)) return "filtered";
    return enclosingLoop(node, fn.node)?.backwards ? "reordered" : null;
  }

  if (node.type !== "assignment_statement") return null;

  const targets = variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"));
  const values = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
  if (targets.length === 2 && targets.every((target) => isIndexOf(target, list)) && values.every((value) => isIndexOf(value, list))) return "reordered";

  const [target] = targets;
  if (targets.length !== 1 || !isIndexOf(target, list) || !values[0]) return null;

  const written = target.namedChildren[1]?.text ?? "";
  const loop = enclosingLoop(node, fn.node);
  const keepsPosition = loop?.positions.has(written) ?? false;

  // Skipping an item only moves the ones after it when they are written to the next free position
  if (!keepsPosition && loop && filterGuard(context, node, fn.node)) return "filtered";
  if (loop?.backwards && !keepsPosition) return "reordered";

  const value = valueOf(values[0], context);
  const read = value.type === "bracket_index_expression" ? value.namedChildren[1] : null;
  return keepsPosition && read && ["binary_expression", "function_call"].includes(valueOf(read, context).type) ? "reordered" : null;
}

function functionChange(fn: CodeValue, helpers: number): ListChange | null {
  const { context } = fn.scope;

  for (const returned of returnedValues(fn.node, context)) {
    if (!returned) continue;

    const value = unwrapExpression(returned);
    if (value.type === "function_call") {
      const change = listHelperChange(value, fn.scope, helpers + 1);
      if (change) return change.change;
    }
    if (value.type !== "identifier") continue;

    for (const node of context.walk(fn.node)) {
      const change = context.nearestFunction(node)?.node.id === fn.node.id ? statementChange(node, value.text, fn) : null;
      if (change) return change;
    }

    const built = valueOf(value, context);
    const change = built.type === "function_call" ? listHelperChange(built, fn.scope, helpers + 1) : null;
    if (change) return change.change;
  }

  return null;
}

/** How the code a call runs moves items to new positions in the list it returns, or null when it doesn't show that */
export function listHelperChange(call: SyntaxNode, scope: CodeScope, helpers = 0): HelperChange | null {
  if (helpers > MAX_HELPERS) return null;

  const functions = calledFunctions(call, scope);
  const changes = functions.map((fn) => functionChange(fn, helpers));
  if (!changes[0] || changes.some((change) => !change)) return null;

  const random = functions.some((fn) => [...fn.scope.context.walk(fn.node)].some((node) => node.type === "identifier" && isRandomSource(node)));
  return { change: changes[0], random };
}
