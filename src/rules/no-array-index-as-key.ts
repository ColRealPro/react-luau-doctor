import type { SyntaxNode } from "../syntax";
import type { RuleContext, RuleDefinition } from "../types";
import { resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { sameNode, variableListTargets } from "../ast/walk";
import { assignmentLeft, fieldName, fieldValue } from "./helpers";
import { collectionKeyKindResolver, isUnshadowedBuiltin, type CollectionKeyKind } from "./collection-key-kind";

// A counted loop only builds fixed slots, so its index is the identity unless it walks a collection's positions
function followsCollection(context: RuleContext, loop: SyntaxNode, clause: SyntaxNode, index: string): boolean {
  const bounds = clause.namedChildren.slice(1);
  if (bounds.some((bound) => [...context.walk(bound)].some((node) => node.type === "unary_expression" && node.text.trimStart().startsWith("#")))) return true;

  const body = loop.namedChildren.find((child) => child.type === "block");
  if (!body) return false;

  return [...context.walk(body)].some((node) =>
    node.type === "bracket_index_expression" &&
    node.namedChildren[1]?.type === "identifier" &&
    node.namedChildren[1].text === index &&
    node.parent?.type !== "variable_list"
  );
}

const READ_ONLY_COLLECTION_CALLS = new Set(["pairs", "ipairs", "next", "unpack", "table.find", "table.concat", "table.clone", "table.unpack"]);

function onlyReadsCollection(context: RuleContext, occurrence: SyntaxNode): boolean {
  const parent = occurrence.parent;
  if (!parent) return false;

  switch (parent.type) {
    case "variable_list":
      return parent.parent?.parent?.type === "variable_declaration";
    case "dot_index_expression":
      if (!sameNode(parent.namedChildren[0], occurrence)) return true;
      return parent.parent?.type !== "variable_list";
    case "bracket_index_expression":
      return parent.parent?.type !== "variable_list";
    case "unary_expression":
      return true;
    case "field":
      return sameNode(parent.childForFieldName("name"), occurrence);
    case "expression_list":
      return parent.parent?.type === "for_generic_clause";
    case "arguments": {
      const call = parent.parent;
      return Boolean(call && READ_ONLY_COLLECTION_CALLS.has(context.getCallPath(call) ?? ""));
    }
    default:
      return false;
  }
}

function holdsOnlyLiterals(table: SyntaxNode): boolean {
  return table.namedChildren.every((field) => {
    const value = field.type === "field" ? fieldValue(field) : null;
    if (!value) return false;
    if (value.type === "table_constructor") return holdsOnlyLiterals(value);
    return ["string", "number", "true", "false"].includes(value.type);
  });
}

// Render values can leave gaps or change which item sits in a slot, so only constants count
function isConstantTable(context: RuleContext, expression: SyntaxNode): boolean {
  let node = unwrapExpression(expression);

  if (node.type === "function_call" && context.getCallPath(node) === "table.freeze") {
    const frozen = context.callArguments(node)[0];
    if (!frozen) return false;
    node = unwrapExpression(frozen);
  }

  return node.type === "table_constructor" && (!context.nearestFunction(node) || holdsOnlyLiterals(node));
}

// Nothing can move an item in a constant table that is only ever read, so its positions are stable
function isFixedCollection(context: RuleContext, expression: SyntaxNode): boolean {
  const node = unwrapExpression(expression);
  if (isConstantTable(context, node)) return true;
  if (node.type !== "identifier") return false;

  const binding = resolveLocalValue(context, node);
  if (!binding || !isConstantTable(context, binding.value)) return false;

  return [...context.walk()].every((candidate) =>
    candidate.type !== "identifier" || candidate.text !== node.text || onlyReadsCollection(context, candidate)
  );
}

function loopIdentity(
  context: RuleContext,
  loop: SyntaxNode,
  kindFor: (expression: SyntaxNode, site: SyntaxNode) => CollectionKeyKind,
): { index: string; kind: CollectionKeyKind } | null {
  const numeric = loop.namedChildren.find((child) => child.type === "for_numeric_clause");
  if (numeric) {
    const index = numeric.namedChildren[0]?.text;
    if (!index || !followsCollection(context, loop, numeric, index)) return null;
    const length = numeric.namedChildren.slice(1).flatMap((bound) => [...context.walk(bound)])
      .find((node) => node.type === "unary_expression" && node.text.trimStart().startsWith("#"));
    const measured = length?.namedChildren[0];
    return measured && isFixedCollection(context, measured) ? null : { index, kind: "array" };
  }
  const clause = loop.namedChildren.find((child) => child.type === "for_generic_clause");
  const variableList = clause?.namedChildren.find((child) => child.type === "variable_list");
  const variables = variableListTargets(variableList);
  if (variables.length < 2) return null;
  const annotation = variableList?.namedChildren[1];
  if (annotation && !sameNode(annotation, variables[1]) && annotation.text.trim() === "string") return null;
  let collection = clause?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
  if (!collection) return null;
  if (collection.type === "function_call") {
    const path = context.getCallPath(collection);
    if (path === "ipairs" && isUnshadowedBuiltin(collection, "ipairs")) {
      const source = context.callArguments(collection)[0];
      return source && isFixedCollection(context, source) ? null : { index: variables[0].text, kind: "array" };
    }
    if (path === "pairs" && isUnshadowedBuiltin(collection, "pairs")) collection = context.callArguments(collection)[0];
  }
  if (!collection || isFixedCollection(context, collection)) return null;
  return { index: variables[0].text, kind: kindFor(collection, loop) };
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

function createElementCallsInLoop(context: RuleContext, loop: SyntaxNode): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  for (const node of context.walk(loop)) {
    if (node.type !== "function_call") continue;
    const path = context.resolveCallPath(context.getCallPath(node) ?? "");
    if (path === "React.createElement") result.push(node);
  }
  return result;
}

export const noArrayIndexAsKey: RuleDefinition = {
  id: "react-luau/no-array-index-as-key",
  category: "Correctness",
  severity: "suggestion",
  description: "Review dynamic React children that use their current array position as identity.",
  run(context) {
    const diagnostics = [];
    let resolveKind: ReturnType<typeof collectionKeyKindResolver> | undefined;
    const kindFor = (expression: SyntaxNode, site: SyntaxNode): CollectionKeyKind =>
      (resolveKind ??= collectionKeyKindResolver(context))(expression, site);

    for (const node of context.walk()) {
      if (node.type !== "for_statement") continue;
      const identity = loopIdentity(context, node, kindFor);
      if (!identity || identity.kind === "dictionary") continue;
      const { index, kind } = identity;
      const escaped = index.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const keyProp = new RegExp(`\\bkey\\s*=\\s*${escaped}\\b`);
      const indexedTarget = new RegExp(`\\[\\s*${escaped}\\s*\\]\\s*$`);

      const highlights: SyntaxNode[] = [];
      for (const call of createElementCallsInLoop(context, node)) {
        const props = context.callArguments(call)[1];
        if (props?.type === "table_constructor" && keyProp.test(props.text)) {
          const keyField = props.namedChildren.find((field) =>
            field.type === "field" && fieldName(field) === "key" && fieldValue(field)?.text.trim() === index
          );
          highlights.push(fieldValue(keyField ?? props) ?? keyField ?? props);
        }

        const assignment = assignmentAncestor(call, node);
        const targetTable = assignment?.namedChildren.find((child) => child.type === "variable_list")?.namedChildren[0]?.namedChildren[0];
        if (
          assignment &&
          indexedTarget.test(assignmentLeft(assignment.text)) &&
          assignsElementDirectly(call, assignment) &&
          !(targetTable && kindFor(targetTable, assignment) === "dictionary")
        ) {
          const indexNode = [...context.walk(assignment)].find((candidate) =>
            candidate.type === "identifier" && candidate.text === index && candidate.startIndex < call.startIndex
          );
          highlights.push(indexNode ?? assignment);
        }
      }

      if (highlights.length === 0) continue;
      diagnostics.push({
        node: highlights[0],
        highlights,
        message: kind === "array"
          ? `Loop index ${index} is used as React child identity.`
          : `Loop key ${index} may be an array position used as React child identity.`,
        ...(kind === "unknown" ? {
          explanation: "This collection's key type could not be established. Luau generic iteration can yield either array positions or dictionary keys.",
          caveat: "A stable dictionary key is valid child identity. Review this only if the loop key represents the item's current position.",
        } : {}),
        help: "Use a stable item key when children can be inserted, removed, reordered, or kept alive for exit animation.",
      });
    }

    return diagnostics;
  },
};
