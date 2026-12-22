import type { SyntaxNode } from "../syntax";
import { isPropertyName } from "./captures";
import { unwrapExpression } from "./local-values";
import { variableListTargets } from "./walk";

interface Names {
  /** What a name stands for, such as `connections[]` for the item of a loop over `connections` */
  aliases: Map<string, string>;
  /** Names that only hold a position or key */
  indexes: Set<string>;
}

const PATH_TYPES = new Set(["identifier", "dot_index_expression", "bracket_index_expression"]);
const ITERATORS = new Set(["pairs", "ipairs", "next", "table.clone"]);

function isRemoval(node: SyntaxNode): boolean {
  return node.type === "function_call" && node.namedChildren[0]?.text === "table.remove";
}

function argumentsOf(call: SyntaxNode): SyntaxNode[] {
  return call.namedChildren.find((child) => child.type === "arguments")?.namedChildren ?? [];
}

function pathText(node: SyntaxNode | undefined, names: Names): string | null {
  const value = node && unwrapExpression(node);
  return value && (PATH_TYPES.has(value.type) || isRemoval(value)) ? render(value, names).replace(/\s+/g, "") : null;
}

// The table a loop goes over, through `pairs(list)`, `next, list` or `table.clone(list)`
function iterated(expressions: SyntaxNode[]): SyntaxNode | undefined {
  const [first, second] = expressions;
  if (first?.text === "next" && second) return unwrapExpression(second);

  const value = first && unwrapExpression(first);
  if (value?.type !== "function_call" || !ITERATORS.has(value.namedChildren[0]?.text ?? "")) return value;
  return iterated(argumentsOf(value).slice(0, 1));
}

function renderLoop(loop: SyntaxNode, names: Names, omit?: Set<number>): string {
  const body = loop.namedChildren.find((child) => child.type === "block");
  if (!body) return "";

  const numeric = loop.namedChildren.find((child) => child.type === "for_numeric_clause");
  if (numeric) {
    const index = numeric.namedChildren[0]?.text ?? "";
    return render(body, { aliases: without(names.aliases, [index]), indexes: new Set([...names.indexes, index]) }, omit);
  }

  const clause = loop.namedChildren.find((child) => child.type === "for_generic_clause");
  const targets = variableListTargets(clause?.namedChildren.find((child) => child.type === "variable_list")).map((target) => target.text);
  const collection = iterated(clause?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? []);
  const item = targets.at(-1) ?? "";
  const indexes = new Set([...names.indexes, ...targets.slice(0, -1)]);
  const itemIs = (path: string | null) => {
    const aliases = without(names.aliases, targets);
    if (path) aliases.set(item, path);
    return render(body, { aliases, indexes }, omit);
  };

  if (collection?.type === "table_constructor") {
    return collection.namedChildren.map((field) => itemIs(pathText(field.namedChildren.at(-1), names))).join("\n");
  }

  const path = pathText(collection, names);
  return itemIs(path && `${path}[]`);
}

function without(aliases: Map<string, string>, names: string[]): Map<string, string> {
  return new Map([...aliases].filter(([name]) => !names.includes(name)));
}

function render(node: SyntaxNode, names: Names, omit?: Set<number>): string {
  if (omit?.has(node.id)) return "";
  if (node.type === "identifier") return isPropertyName(node) ? node.text : names.aliases.get(node.text) ?? node.text;
  if (node.type === "for_statement") return renderLoop(node, names, omit);
  if (node.type === "cast_expression" && node.namedChildren[0]) return render(node.namedChildren[0], names, omit);

  if (node.type === "parenthesized_expression") {
    const path = pathText(node, names);
    if (path) return path;
  }

  if (isRemoval(node)) {
    const path = pathText(argumentsOf(node)[0], names);
    if (path) return `${path}[]`;
  }

  if (node.type === "bracket_index_expression") {
    const [table, key] = node.namedChildren;
    const isItem = key && (names.indexes.has(key.text) || (key.type === "unary_expression" && key.text.replace(/\s+/g, "") === `#${table?.text}`));
    if (table && isItem) return `${render(table, names, omit)}[]`;
  }

  const scope = node.type === "block" ? { aliases: new Map(names.aliases), indexes: names.indexes } : names;
  let text = "";
  let index = node.startIndex;

  for (const child of node.namedChildren) {
    text += node.text.slice(index - node.startIndex, child.startIndex - node.startIndex) + render(child, scope, omit);
    index = child.endIndex;
    if (child.type === "variable_declaration") addAlias(child, scope);
  }

  return text + node.text.slice(index - node.startIndex);
}

function addAlias(declaration: SyntaxNode, names: Names): void {
  const assignment = declaration.namedChildren.find((child) => child.type === "assignment_statement");
  const targets = variableListTargets(assignment?.namedChildren.find((child) => child.type === "variable_list"));
  const values = assignment?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];

  targets.forEach((target, index) => {
    const path = pathText(values[index], names);
    names.aliases.delete(target.text);
    if (path) names.aliases.set(target.text, path);
  });
}

/**
 * The code of a cleanup function with everything that hides what it releases removed: casts are dropped, locals are
 * replaced by the path they hold, and items of a list are written `list[]` however the loop reaches them
 */
export function cleanupText(node: SyntaxNode, omit: SyntaxNode[] = []): string {
  return render(node, { aliases: new Map(), indexes: new Set() }, new Set(omit.map((omitted) => omitted.id)));
}
