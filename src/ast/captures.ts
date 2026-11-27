import type { SyntaxNode } from "../syntax";
import { declarationNames } from "../rules/helpers";
import { parameterBindingNames, sameNode } from "./walk";

export function parameterNames(functionNode: SyntaxNode): Set<string> {
  return new Set(parameterBindingNames(functionNode.childForFieldName("parameters")));
}

const TYPE_ONLY_NODES = new Set([
  "type_definition",
  "type_annotation",
  "type_parameters",
  "generic_type_list",
  "generic_type",
  "function_type",
  "optional_type",
  "object_type",
  "union_type",
  "intersection_type",
  "tuple_type",
  "singleton_type",
  "variadic_type",
  "variadic_type_pack",
]);

function isTypeOnlyChild(parent: SyntaxNode, child: SyntaxNode): boolean {
  if (TYPE_ONLY_NODES.has(child.type)) return true;
  if (TYPE_ONLY_NODES.has(parent.type)) return true;

  if (parent.type === "parameter") {
    return !sameNode(parent.namedChildren.find((candidate) => candidate.type === "identifier"), child);
  }

  if (parent.type === "cast_expression" || parent.type === "type_cast_expression") {
    return !sameNode(parent.namedChildren[0], child);
  }

  if (parent.type === "function_definition" || parent.type === "function_declaration") {
    const name = parent.childForFieldName("name");
    const parameters = parent.childForFieldName("parameters");
    const body = parent.childForFieldName("body");
    if (sameNode(child, name) || sameNode(child, parameters) || sameNode(child, body)) return false;
    return true;
  }

  if (parent.type === "variable_list" && parent.parent?.parent?.type === "variable_declaration") {
    return true;
  }

  return false;
}

export function* runtimeDescendants(node: SyntaxNode): Iterable<SyntaxNode> {
  yield node;
  for (const child of node.namedChildren) {
    if (isTypeOnlyChild(node, child)) continue;
    yield* runtimeDescendants(child);
  }
}

function directBlockBindingNames(block: SyntaxNode, beforeIndex: number): Set<string> {
  const names = new Set<string>();
  for (const child of block.namedChildren) {
    if (child.startIndex >= beforeIndex) continue;
    if (child.type === "variable_declaration") {
      for (const name of declarationNames(child)) names.add(name);
    } else if (child.type === "function_declaration") {
      const name = child.childForFieldName("name")?.text;
      if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) names.add(name);
    }
  }
  return names;
}

export function loopBindingNames(loop: SyntaxNode): Set<string> {
  const names = new Set<string>();
  const header = loop.text.split(/\bdo\b/s, 1)[0] ?? "";
  const numeric = header.match(/^\s*for\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/s);
  if (numeric) names.add(numeric[1]);
  const generic = header.match(/^\s*for\s+(.+?)\s+in\b/s);
  if (generic) {
    for (const part of generic[1].split(",")) {
      const name = part.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)/)?.[1];
      if (name) names.add(name);
    }
  }
  return names;
}

export function isLocallyBoundOccurrence(identifier: SyntaxNode, callback: SyntaxNode, name: string): boolean {
  if (parameterNames(callback).has(name)) return true;

  let current = identifier.parent;
  while (current && !sameNode(current, callback)) {
    if ((current.type === "function_definition" || current.type === "function_declaration") && parameterNames(current).has(name)) {
      return true;
    }
    if (current.type === "block" && directBlockBindingNames(current, identifier.startIndex).has(name)) return true;
    if (current.type === "for_statement" && loopBindingNames(current).has(name)) return true;
    current = current.parent;
  }
  return false;
}

export function isPropertyName(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === "dot_index_expression") return sameNode(parent.childForFieldName("field"), node);
  if (parent.type === "method_index_expression") return sameNode(parent.childForFieldName("method"), node) || sameNode(parent.namedChildren.at(-1), node);
  // `fieldName = value` uses fieldName as a table key, not as a captured value.
  // Without this, a coincidentally named component local can create a fake dep.
  if (parent.type === "field" && !parent.text.trim().startsWith("[")) {
    return sameNode(parent.childForFieldName("name"), node);
  }
  return false;
}

/** Names a function reads or writes that it does not bind itself */
export function capturedNames(fn: SyntaxNode): Set<string> {
  const names = new Set<string>();

  for (const node of runtimeDescendants(fn)) {
    if (node.type !== "identifier" || isPropertyName(node) || isLocallyBoundOccurrence(node, fn, node.text)) continue;
    names.add(node.text);
  }

  return names;
}
