import type { SyntaxNode } from "../syntax";
import type { FunctionInfo, RuleContext, StateBinding } from "../types";
import { localValueBinding, resolveLocalFunction, unwrapExpression } from "../ast/local-values";
import { parameterBindingNames, sameNode, variableListTargets } from "../ast/walk";
import { declarationNames } from "./helpers";
import { isUnshadowedBuiltin } from "./collection-key-kind";

export type ListChange = "filtered" | "sorted" | "reordered" | "inserted" | "removed";

export interface Reordering {
  change: ListChange;
  node: SyntaxNode;
}

const LOOPS = new Set(["for_statement", "while_statement", "repeat_statement"]);
const FUNCTIONS = new Set(["function_definition", "function_declaration"]);

// Helpers that return a reordered copy, matched by the verb that starts their name or the word that ends it
const REORDERING_VERBS = new Map<string, ListChange>([["filter", "filtered"], ["sort", "sorted"], ["shuffle", "reordered"], ["reverse", "reordered"]]);
const REORDERED_WORDS = new Map<string, ListChange>([["filtered", "filtered"], ["sorted", "sorted"], ["shuffled", "reordered"], ["reversed", "reordered"]]);
const REMOVING_CALLS = /^(removeIndex|removeIndices|removeValue|removeValues|splice)$/i;

function nameWords(name: string): string[] {
  return name.split(/_+|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean).map((word) => word.toLowerCase());
}

function reorderingCall(path: string): ListChange | null {
  const segments = path.split(/[.:]/);
  const name = segments.at(-1) ?? "";
  if (segments[0] === "table" || segments.some((segment) => /^(dictionary|dict|set|map)$/i.test(segment))) return null;
  if (REMOVING_CALLS.test(name)) return "removed";

  const words = nameWords(name);
  return REORDERING_VERBS.get(words[0] ?? "") ?? REORDERED_WORDS.get(words.at(-1) ?? "") ?? null;
}

function functionReturns(context: RuleContext, fn: FunctionInfo): Array<{ value: SyntaxNode; statement: SyntaxNode }> {
  if (!fn.body) return [];

  const result = [];
  for (const node of context.walk(fn.body)) {
    if (node.type !== "return_statement" || context.nearestFunction(node) !== fn) continue;

    const value = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
    if (value) result.push({ value, statement: node });
  }

  return result;
}

function inlineFunction(context: RuleContext, expression: SyntaxNode): FunctionInfo | null {
  const node = unwrapExpression(expression);
  return node.type === "function_definition" ? context.model.functionByNode.get(node.id) ?? null : resolveLocalFunction(context, node);
}

function tableCall(context: RuleContext, node: SyntaxNode, name: string): boolean {
  return node.type === "function_call" && context.getCallPath(node) === `table.${name}` && isUnshadowedBuiltin(node, "table");
}

function isLength(node: SyntaxNode | undefined, name: string, suffix: string): boolean {
  return Boolean(node && node.text.replace(/\s+/g, "") === `#${name}${suffix}`);
}

function nearestLoop(node: SyntaxNode): SyntaxNode | null {
  for (let current = node.parent; current; current = current.parent) {
    if (LOOPS.has(current.type)) return current;
    if (FUNCTIONS.has(current.type)) return null;
  }
  return null;
}

// A `continue` earlier in the same loop body lets that loop skip the statement for some items
function skipsBefore(context: RuleContext, loop: SyntaxNode, node: SyntaxNode): SyntaxNode | null {
  const body = loop.namedChildren.find((child) => child.type === "block");
  if (!body) return null;

  for (const candidate of context.walk(body)) {
    if (candidate.startIndex >= node.startIndex) break;
    if (candidate.type === "continue_statement" && sameNode(nearestLoop(candidate), loop)) return candidate;
  }

  return null;
}

/** What makes a statement skip some items of a list it walks, searching from the statement up to the boundary */
export function filterGuard(context: RuleContext, node: SyntaxNode, boundary: SyntaxNode): SyntaxNode | null {
  let guard: SyntaxNode | null = null;

  for (let current = node.parent; current && !sameNode(current, boundary); current = current.parent) {
    if (current.type === "if_statement") guard ??= current;
    if (!LOOPS.has(current.type)) continue;

    guard ??= skipsBefore(context, current, node);
    if (current.type === "for_statement" && loopCollection(context, current)) {
      if (guard) return guard;
      continue;
    }

    // Conditions in a counted loop pick which slots to fill, such as padding, rather than skipping list items
    guard = null;
  }

  return null;
}

interface BindingSite {
  node: SyntaxNode;
  inFunction: boolean;
}

function insideFunction(node: SyntaxNode): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (FUNCTIONS.has(current.type)) return true;
  }
  return false;
}

// Where a referenced name is bound: a parameter's function, a loop, or a declaring statement
function bindingSite(node: SyntaxNode): BindingSite | null {
  const name = node.text;

  for (let current = node.parent; current; current = current.parent) {
    if (FUNCTIONS.has(current.type) && parameterBindingNames(current.childForFieldName("parameters")).includes(name)) {
      return { node: current, inFunction: true };
    }

    if (current.type === "for_statement") {
      const numeric = current.namedChildren.find((child) => child.type === "for_numeric_clause");
      const generic = current.namedChildren.find((child) => child.type === "for_generic_clause");
      const names = numeric
        ? [numeric.namedChildren[0]?.text]
        : variableListTargets(generic?.namedChildren.find((child) => child.type === "variable_list")).map((target) => target.text);
      if (names.includes(name)) return { node: current, inFunction: insideFunction(current) };
    }

    if (current.type === "block" || current.type === "chunk") {
      const declaration = current.namedChildren.filter((statement) => statement.startIndex < node.startIndex && (
        declarationNames(statement).includes(name) ||
        (statement.type === "function_declaration" && statement.childForFieldName("name")?.text === name)
      )).at(-1);
      if (declaration) return { node: declaration, inFunction: insideFunction(declaration) };
    }
  }

  return null;
}

// Random values differ on every call, so code that reads them never repeats the same order
function isRandomSource(node: SyntaxNode): boolean {
  if (node.text === "Random") return !bindingSite(node);
  const parent = node.parent;
  return node.text === "math" && parent?.type === "dot_index_expression" && parent.namedChildren[1]?.text === "random" && !bindingSite(node);
}

function isValueReference(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (node.type !== "identifier" || !parent) return false;
  if ((parent.type === "dot_index_expression" || parent.type === "method_index_expression") && !sameNode(parent.namedChildren[0], node)) return false;
  if (parent.type === "field" && sameNode(parent.childForFieldName("name"), node) && !parent.text.trimStart().startsWith("[")) return false;
  return !parent.type.endsWith("_type") && parent.type !== "type_definition";
}

/** Whether code reads a function's values bound before `since`, which can differ between renders */
export function readsRenderValues(context: RuleContext, nodes: SyntaxNode[], since: number): boolean {
  return nodes.some((root) => [...context.walk(root)].some((node) => {
    if (!isValueReference(node)) return false;
    if (isRandomSource(node)) return true;
    const site = bindingSite(node);
    return Boolean(site && site.node.startIndex < since && site.inFunction);
  }));
}

function statementOf(value: SyntaxNode): SyntaxNode | null {
  let current: SyntaxNode | null = value;
  while (current && current.type !== "assignment_statement") current = current.parent;
  return current?.parent?.type === "variable_declaration" ? current.parent : current;
}

function topStatement(node: SyntaxNode, block: SyntaxNode): SyntaxNode {
  let current = node;
  while (current.parent && !sameNode(current.parent, block)) current = current.parent;
  return current;
}

/** Finds code that moves items to new positions in a list before it is read at `site` */
export function listReorderingResolver(context: RuleContext): (expression: SyntaxNode, site: SyntaxNode) => Reordering[] {
  const states = new Map<number, Reordering[]>();

  // Changes made to a local table between its declaration and the site that reads it
  function localChanges(name: string, value: SyntaxNode, statement: SyntaxNode, site: SyntaxNode, seen: Set<number>): Reordering[] {
    const block = statement.parent;
    if (!block) return [];

    const owner = context.nearestFunction(statement);
    const own: Reordering[] = [];
    const upstream: Reordering[] = [];
    const touched = new Set<SyntaxNode>([statement]);

    const isThisTable = (node: SyntaxNode | undefined): boolean =>
      node?.type === "identifier" && node.text === name && localValueBinding(context, node)?.value.id === value.id;

    const append = (node: SyntaxNode): void => {
      const guard = filterGuard(context, node, block);
      if (guard) own.push({ change: "filtered", node: guard });

      // Appending while walking another list keeps that list's order
      for (let current = node.parent; current && !sameNode(current, block); current = current.parent) {
        const source = current.type === "for_statement" ? loopCollection(context, current) : null;
        if (source) upstream.push(...resolve(source, current, seen));
      }
    };

    for (const node of context.walk(block)) {
      if (node.startIndex <= statement.endIndex) continue;
      if (node.startIndex >= site.startIndex) break;
      if (context.nearestFunction(node) !== owner) continue;

      if (node.type === "function_call") {
        const [target, position, item] = context.callArguments(node);
        if (!isThisTable(target)) continue;

        if (tableCall(context, node, "sort")) own.push({ change: "sorted", node });
        else if (tableCall(context, node, "insert")) {
          if (!item || isLength(position, name, "+1")) append(node);
          else own.push({ change: "inserted", node });
        } else if (tableCall(context, node, "remove")) {
          if (position && !isLength(position, name, "")) own.push({ change: "removed", node });
        } else continue;

        touched.add(topStatement(node, block));
      } else if (node.type === "assignment_statement" && node.parent?.type !== "variable_declaration") {
        const target = node.namedChildren.find((child) => child.type === "variable_list")?.namedChildren[0];
        if (target?.type !== "bracket_index_expression" || !isThisTable(target.namedChildren[0])) continue;

        if (isLength(target.namedChildren[1], name, "+1")) append(node);
        touched.add(topStatement(node, block));
      }
    }

    // A list rebuilt the same way from constants on every render keeps its order
    if (own.length > 0 && !readsRenderValues(context, [...touched], statement.startIndex)) return upstream;

    return [...own, ...upstream];
  }

  function stateChanges(binding: StateBinding, seen: Set<number>): Reordering[] {
    const cached = states.get(binding.call.id);
    if (cached) return cached;
    states.set(binding.call.id, []);

    const result: Reordering[] = [];

    for (const node of binding.owner ? context.walk(binding.owner.node) : []) {
      if (node.type !== "function_call" || node.childForFieldName("name")?.text !== binding.setterName) continue;

      const next = context.callArguments(node)[0];
      if (!next) continue;

      const updater = unwrapExpression(next).type === "function_definition" ? inlineFunction(context, next) : null;
      if (updater) {
        for (const { value, statement } of functionReturns(context, updater)) result.push(...resolve(value, statement, seen));
      } else {
        result.push(...resolve(next, node, seen));
      }
    }

    states.set(binding.call.id, result);
    return result;
  }

  function callChanges(node: SyntaxNode, seen: Set<number>): Reordering[] {
    const path = context.getCallPath(node) ?? "";
    const args = context.callArguments(node);

    if (path === "table.clone" && isUnshadowedBuiltin(node, "table")) return args[0] ? resolve(args[0], node, seen) : [];

    if (context.resolveCallPath(path) === "React.useMemo") {
      const fn = args[0] && inlineFunction(context, args[0]);
      return fn ? functionReturns(context, fn).flatMap(({ value, statement }) => resolve(value, statement, seen)) : [];
    }

    const change = reorderingCall(path);
    if (change) {
      const upstream = args[0] ? resolve(args[0], node, seen) : [];
      // Reordering constants the same way on every render gives the same order, but a shuffle never does
      const varies = /shuffle/i.test(path) || readsRenderValues(context, args, node.startIndex);
      return varies ? [{ change, node }, ...upstream] : upstream;
    }

    const name = node.childForFieldName("name");
    const fn = name && resolveLocalFunction(context, name);
    if (!fn || fn.isComponent) return [];

    // A module helper given only constants returns the same order on every render, unless it reads randomness
    const random = [...context.walk(fn.node)].some((candidate) => candidate.type === "identifier" && isRandomSource(candidate));
    if (!insideFunction(fn.node) && !random && !readsRenderValues(context, args, node.startIndex)) return [];

    return functionReturns(context, fn).flatMap(({ value, statement }) => resolve(value, statement, seen));
  }

  function resolve(expression: SyntaxNode, site: SyntaxNode, seen = new Set<number>()): Reordering[] {
    const node = unwrapExpression(expression);
    if (seen.has(node.id)) return [];
    seen.add(node.id);

    if (node.type === "function_call") return callChanges(node, seen);
    if (node.type !== "identifier") return [];

    const binding = localValueBinding(context, node);
    if (!binding || binding.returnIndex !== 0) return [];

    const value = unwrapExpression(binding.value);
    const state = context.model.stateBindings.find((entry) => sameNode(entry.call, value) && entry.valueName === node.text);
    if (state) return stateChanges(state, seen);

    const statement = statementOf(binding.value);
    if (!statement) return [];

    return [...resolve(binding.value, statement, seen), ...localChanges(node.text, binding.value, statement, site, seen)];
  }

  return (expression, site) => {
    const unique = new Map<string, Reordering>();
    for (const entry of resolve(expression, site)) unique.set(`${entry.change}:${entry.node.id}`, entry);
    return [...unique.values()].sort((left, right) => left.node.startIndex - right.node.startIndex);
  };
}

/** The list whose positions a loop walks, if it walks one */
export function loopCollection(context: RuleContext, loop: SyntaxNode): SyntaxNode | null {
  const measured = (node: SyntaxNode | null | undefined): SyntaxNode | null => {
    const value = node && unwrapExpression(node);
    return value?.type === "unary_expression" && value.text.trimStart().startsWith("#") ? value.namedChildren[0] ?? null : null;
  };

  const numeric = loop.namedChildren.find((child) => child.type === "for_numeric_clause");
  if (numeric) {
    for (const bound of numeric.namedChildren.slice(1)) {
      for (const node of context.walk(bound)) {
        const length = measured(node) ?? (node.type === "identifier" ? measured(localValueBinding(context, node)?.value) : null);
        if (length) return length;
      }
    }
    return null;
  }

  const clause = loop.namedChildren.find((child) => child.type === "for_generic_clause");
  const collection = clause?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
  if (!collection) return null;

  if (collection.type === "function_call") {
    const path = context.getCallPath(collection);
    if ((path === "ipairs" || path === "pairs") && isUnshadowedBuiltin(collection, path)) return context.callArguments(collection)[0] ?? null;
  }

  return collection;
}
