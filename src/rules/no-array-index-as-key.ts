import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { resolveLocalFunction, unwrapExpression } from "../ast/local-values";
import { sameNode, variableListTargets } from "../ast/walk";
import { fieldName, fieldValue, isHookPath } from "./helpers";
import { collectionKeyKindResolver, isUnshadowedBuiltin } from "./collection-key-kind";
import { filterGuard, listReorderingResolver, loopCollection, readsRenderValues, type ListChange, type Reordering } from "./list-reordering";

// Host instances that keep user-visible state outside their props
const STATEFUL_HOSTS = new Set(["TextBox", "ScrollingFrame", "VideoFrame"]);

// Hooks whose results follow props and context rather than the instance's history
const STATELESS_HOOKS = new Set(["React.useContext", "React.useMemo", "React.useCallback"]);

const CHANGE_WORDS: Record<ListChange, string> = {
  filtered: "filtered",
  sorted: "sorted",
  reordered: "reordered",
  inserted: "inserts",
  removed: "removals",
};

function isCreateElement(context: RuleContext, node: SyntaxNode | null | undefined): boolean {
  return node?.type === "function_call" && context.resolveCallPath(context.getCallPath(node) ?? "") === "React.createElement";
}

function isLiteral(node: SyntaxNode): boolean {
  return ["nil", "true", "false", "string", "number"].includes(node.type);
}

// A child that only renders its props shows the right item wherever it lands, so its key cannot leak state
function mayKeepState(context: RuleContext, element: SyntaxNode, visiting = new Set<number>()): boolean {
  const [type, props, children] = context.callArguments(element);
  if (!type) return true;

  if (type.type !== "string") {
    const component = resolveLocalFunction(context, type);
    if (!component || componentMayKeepState(context, component, visiting)) return true;
  } else if (STATEFUL_HOSTS.has(type.text.slice(1, -1))) {
    return true;
  }

  if (props && !isLiteral(props)) {
    if (props.type !== "table_constructor") return true;

    for (const field of props.namedChildren) {
      const name = field.type === "field" ? field.childForFieldName("name")?.text ?? "" : "";
      const value = fieldValue(field);
      if (name === "ref" || /\bRef\b/.test(name)) return true;
      if (/\bChildren\b/.test(name) && value && childMayKeepState(context, value, visiting)) return true;
    }
  }

  return children ? childMayKeepState(context, children, visiting) : false;
}

function childMayKeepState(context: RuleContext, node: SyntaxNode, visiting: Set<number>): boolean {
  const value = unwrapExpression(node);
  if (isLiteral(value)) return false;
  if (isCreateElement(context, value)) return mayKeepState(context, value, visiting);
  if (value.type !== "table_constructor") return true;

  return value.namedChildren.some((field) => {
    const child = fieldValue(field);
    return child ? childMayKeepState(context, child, visiting) : false;
  });
}

// A component in this file is stateless when it uses no per-instance hooks and renders only stateless elements
function componentMayKeepState(context: RuleContext, component: FunctionInfo, visiting: Set<number>): boolean {
  if (!component.body || visiting.has(component.node.id)) return true;
  visiting.add(component.node.id);

  try {
    for (const call of context.walk(component.body)) {
      if (call.type !== "function_call") continue;

      const path = context.resolveCallPath(context.getCallPath(call) ?? "");
      if (isHookPath(path) && !STATELESS_HOOKS.has(path)) return true;
      if (isCreateElement(context, call) && context.nearestFunction(call) === component && mayKeepState(context, call, visiting)) return true;
    }
    return false;
  } finally {
    visiting.delete(component.node.id);
  }
}

function describeChanges(changes: Reordering[]): string {
  const kinds = new Set(changes.map((entry) => entry.change));
  const words: string[] = [];
  for (const kind of ["filtered", "sorted", "reordered"] as const) if (kinds.has(kind)) words.push(CHANGE_WORDS[kind]);

  const shifts = (["inserted", "removed"] as const).filter((kind) => kinds.has(kind)).map((kind) => CHANGE_WORDS[kind]);
  if (shifts.length > 0) words.push(`shifted by ${shifts.join(" and ")}`);

  return words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0] ?? "reordered";
}

// The condition that decides whether an item is skipped
function guardCondition(guard: SyntaxNode): SyntaxNode {
  for (let current: SyntaxNode | null = guard; current; current = current.parent) {
    if (current.type === "if_statement") return current.namedChildren[0] ?? current;
  }
  return guard;
}

function highlightFor(change: Reordering): SyntaxNode {
  return change.node.type === "if_statement" || change.node.type === "continue_statement" ? guardCondition(change.node) : change.node;
}

function assignmentAncestor(call: SyntaxNode, loop: SyntaxNode): SyntaxNode | null {
  let current = call.parent;
  while (current && current.startIndex >= loop.startIndex && current.endIndex <= loop.endIndex) {
    if (current.type === "assignment_statement") return current;
    if (current.type === "function_definition" || current.type === "function_declaration") return null;
    current = current.parent;
  }
  return null;
}

// An element inside a table constructor is a field of that row, not the child stored at this index
function assignsElementDirectly(call: SyntaxNode, assignment: SyntaxNode): boolean {
  for (let current = call.parent; current && current.id !== assignment.id; current = current.parent) {
    if (current.type === "table_constructor") return false;
  }
  return true;
}

// The index alone, or with only constants around it, as in `row{i}`, "slot" .. i or tostring(i)
function isPositionKey(expression: SyntaxNode | null | undefined, index: string, context: RuleContext): boolean {
  if (!expression) return false;
  const node = unwrapExpression(expression);
  if (node.type === "identifier") return node.text === index;

  if (node.type === "string") {
    const parts = node.namedChildren.filter((child) => child.type === "interpolation");
    return parts.length > 0 && parts.every((part) => isPositionKey(part.namedChildren[0], index, context));
  }

  if (node.type === "binary_expression") {
    const isConstant = (side: SyntaxNode) => side.type === "number" || (side.type === "string" && side.namedChildren.every((child) => child.type !== "interpolation"));
    const sides = node.namedChildren.map(unwrapExpression);
    return node.children.some((child) => ["..", "+", "-"].includes(child.type)) &&
      sides.some((side) => !isConstant(side)) && sides.every((side) => isConstant(side) || isPositionKey(side, index, context));
  }

  if (node.type !== "function_call" || context.getCallPath(node) !== "tostring" || !isUnshadowedBuiltin(node, "tostring")) return false;
  return isPositionKey(context.callArguments(node)[0], index, context);
}

function loopIndex(loop: SyntaxNode): { name: string; annotation: SyntaxNode | null } | null {
  const numeric = loop.namedChildren.find((child) => child.type === "for_numeric_clause");
  if (numeric) return numeric.namedChildren[0] ? { name: numeric.namedChildren[0].text, annotation: null } : null;

  const variables = loop.namedChildren.find((child) => child.type === "for_generic_clause")
    ?.namedChildren.find((child) => child.type === "variable_list");
  const [index] = variableListTargets(variables);
  const annotation = variables?.namedChildren[1];
  return index ? { name: index.text, annotation: annotation && !sameNode(annotation, variableListTargets(variables)[1]) ? annotation : null } : null;
}

// An explicit key prop takes precedence over the element's position in the children table
function explicitKey(context: RuleContext, call: SyntaxNode): SyntaxNode | undefined {
  const props = context.callArguments(call)[1];
  return props?.type === "table_constructor" ? props.namedChildren.find((field) => fieldName(field) === "key") : undefined;
}

// Appending an element gives it the next position in the children table as its key
function appendedElement(context: RuleContext, call: SyntaxNode): SyntaxNode | null {
  const parent = call.parent;

  if (parent?.type === "arguments") {
    const insert = parent.parent;
    const args = insert ? context.callArguments(insert) : [];
    const appends = insert && context.getCallPath(insert) === "table.insert" && isUnshadowedBuiltin(insert, "table");
    return appends && args.length === 2 && sameNode(args[1], call) ? insert : null;
  }

  const assignment = parent?.type === "expression_list" ? parent.parent : null;
  if (assignment?.type !== "assignment_statement" || assignment.parent?.type === "variable_declaration") return null;

  const target = assignment.namedChildren.find((child) => child.type === "variable_list")?.namedChildren[0];
  const table = target?.type === "bracket_index_expression" ? target.namedChildren[0]?.text : null;
  return table && target?.namedChildren[1]?.text.replace(/\s+/g, "") === `#${table}+1` ? assignment : null;
}

function walksByPosition(context: RuleContext, loop: SyntaxNode): boolean {
  if (loop.namedChildren.some((child) => child.type === "for_numeric_clause")) return true;

  const collection = loop.namedChildren.find((child) => child.type === "for_generic_clause")
    ?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
  return collection?.type === "function_call" && context.getCallPath(collection) === "ipairs" && isUnshadowedBuiltin(collection, "ipairs");
}

function enclosingLoop(node: SyntaxNode): SyntaxNode | null {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "for_statement") return current;
    if (current.type === "function_definition" || current.type === "function_declaration") return null;
  }
  return null;
}

const explanation = "React uses the key to remember which child is which. When items move, the same index belongs to a different item, so state, typed text and animations end up on the wrong item";
const help = "Use an id from the item as the key, and set LayoutOrder to control the order";

export const noArrayIndexAsKey: RuleDefinition = {
  id: "react-luau/no-array-index-as-key",
  category: "Components",
  severity: "warning",
  description: "Catch children keyed by position in a list that gets filtered, sorted, or shifted",
  guidance: { explanation, help },
  run(context) {
    const diagnostics: DiagnosticInput[] = [];
    let resolveKind: ReturnType<typeof collectionKeyKindResolver> | undefined;
    let resolveChanges: ReturnType<typeof listReorderingResolver> | undefined;
    const changesFor = (expression: SyntaxNode, site: SyntaxNode) => (resolveChanges ??= listReorderingResolver(context))(expression, site);
    const kindFor = (expression: SyntaxNode, site: SyntaxNode) => (resolveKind ??= collectionKeyKindResolver(context))(expression, site);

    const report = (keys: SyntaxNode[], changes: Reordering[], message: string): void => {
      diagnostics.push({
        node: keys[0],
        highlights: [...keys, ...changes.map(highlightFor)],
        message,
        explanation,
        help,
        editorRanges: changes.map((change) => ({ node: highlightFor(change), summary: `The list is ${describeChanges([change])} here, which moves items to new positions` })),
      });
    };

    const elements = context.findCalls().filter((call) => isCreateElement(context, call));

    for (const loop of context.walk()) {
      if (loop.type !== "for_statement") continue;

      const index = loopIndex(loop);
      const collection = loopCollection(context, loop);
      if (!index || !collection || index.annotation?.text.trim() === "string") continue;

      if (!walksByPosition(context, loop) && kindFor(collection, loop) === "dictionary") continue;

      const keys: SyntaxNode[] = [];

      for (const call of elements) {
        if (call.startIndex < loop.startIndex || call.endIndex > loop.endIndex || !mayKeepState(context, call)) continue;

        const keyField = explicitKey(context, call);
        if (keyField && isPositionKey(fieldValue(keyField), index.name, context)) keys.push(fieldValue(keyField) ?? keyField);

        const assignment = keyField ? null : assignmentAncestor(call, loop);
        const target = assignment?.namedChildren.find((child) => child.type === "variable_list")?.namedChildren[0];
        if (
          assignment && target &&
          target.type === "bracket_index_expression" && isPositionKey(target.namedChildren[1], index.name, context) &&
          assignsElementDirectly(call, assignment)
        ) {
          keys.push(target.namedChildren[1] ?? assignment);
        }
      }

      if (keys.length === 0) continue;

      const changes = changesFor(collection, loop);
      if (changes.length === 0) continue;

      report(keys, changes, `Loop index ${index.name} is the child key in a list that gets ${describeChanges(changes)}`);
    }

    for (const call of elements) {
      const append = appendedElement(context, call);
      const loop = append && enclosingLoop(append);
      if (!append || !loop || explicitKey(context, call) || !mayKeepState(context, call)) continue;

      const collection = loopCollection(context, loop);
      const changes = collection ? changesFor(collection, loop) : [];

      // Skipping some items shifts every later child, unless the loop only reads constants
      const guard = loop.parent && filterGuard(context, append, loop.parent);
      if (guard && readsRenderValues(context, [guardCondition(guard), ...(collection ? [collection] : [])], loop.startIndex)) changes.unshift({ change: "filtered", node: guard });

      if (changes.length === 0) continue;

      report([call], changes, `Children are keyed by insertion order in a list that gets ${describeChanges(changes)}`);
    }

    return diagnostics;
  },
};
