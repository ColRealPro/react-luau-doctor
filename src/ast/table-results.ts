import type { SyntaxNode } from "../syntax";
import type { RuleContext } from "../types";
import {
  activate,
  calledFunctions,
  globalPath,
  resolveValue,
  returnedValues,
  type CodeScope,
  type CodeValue,
} from "./called-code";
import { unwrapExpression } from "./local-values";
import { variableListTargets } from "./walk";

const MAX_CALLS = 12;
const TABLE_BUILDERS = new Set(["table.clone", "table.create", "table.pack"]);

function branches(node: SyntaxNode): SyntaxNode[] | null {
  if (node.type === "if_expression") {
    return node.namedChildren.slice(1).map((child) =>
      child.type === "elseif_clause" ? child.namedChildren[1] : child.type === "else_clause" ? child.namedChildren[0] : child);
  }

  return node.type === "binary_expression" && node.children.some((child) => child.type === "or") ? node.namedChildren : null;
}

function receivesMetatable(value: SyntaxNode, context: RuleContext): boolean {
  const owner = context.nearestFunction(value);

  return context.findCalls().some((call) => {
    const [table, metatable] = context.callArguments(call);
    return context.getCallPath(call) === "setmetatable" && metatable?.type !== "nil" &&
      table && unwrapExpression(table).text === value.text && context.nearestFunction(call) === owner;
  });
}

/** Whether an expression is always a table without a metatable, reading the code of whatever it calls */
export function isPlainTable(expression: SyntaxNode, scope: CodeScope, calls = 0): boolean {
  if (calls > MAX_CALLS) return false;

  const written = unwrapExpression(expression);
  if (written.type === "identifier" && receivesMetatable(written, scope.context)) return false;

  const choices = branches(written);
  if (choices) return choices.every((choice) => isPlainTable(choice, scope, calls));

  const value = resolveValue(written, scope);
  if (!value) return false;
  if (value.node.type === "table_constructor") return true;
  if (branches(value.node)) return isPlainTable(value.node, value.scope, calls + 1);
  if (value.node.type !== "function_call") return false;

  const path = globalPath(value.node.childForFieldName("name"), value.scope);
  if (path && TABLE_BUILDERS.has(path)) return true;

  const functions = calledFunctions(value.node, value.scope);
  return functions.length > 0 && functions.every((fn) => {
    const inner = activate(fn, value.node, value.scope);
    return Boolean(inner) && returnsPlainTable(fn, inner!, calls + 1);
  });
}

/** Whether every value a function returns is a plain table */
export function returnsPlainTable(fn: CodeValue, scope: CodeScope, calls = 0): boolean {
  const returned = returnedValues(fn.node, scope.context);
  return returned.length > 0 && returned.every((node) => node && isPlainTable(node, scope, calls));
}

// Which arguments a value comes from. A table is an argument itself, a pack holds arguments, and an
// entry was read out of an argument
interface Source {
  kind: "table" | "pack" | "entry";
  arguments: Set<number>;
}

// Arguments from this position on are read through `...`
const REST = Number.POSITIVE_INFINITY;

function sourceOf(expression: SyntaxNode | undefined, names: Map<string, Source>, context: RuleContext): Source | null {
  if (!expression) return null;
  const node = unwrapExpression(expression);

  if (node.type === "identifier") return names.get(node.text) ?? null;
  if (node.type === "vararg_expression") return { kind: "table", arguments: new Set([REST]) };

  if (node.type === "table_constructor") {
    const [field] = node.namedChildren;
    return node.namedChildren.length === 1 && field.text.startsWith("...") ? { kind: "pack", arguments: new Set([REST]) } : null;
  }

  if (node.type === "bracket_index_expression") {
    const table = sourceOf(node.namedChildren[0], names, context);
    if (!table || table.kind === "entry") return null;
    return { ...table, kind: table.kind === "pack" ? "table" : "entry" };
  }

  if (node.type === "function_call") {
    const path = context.getCallPath(node);
    if (path === "select") return sourceOf(context.callArguments(node)[1], names, context);
    if (path === "pairs" || path === "ipairs") return sourceOf(context.callArguments(node)[0], names, context);
    return null;
  }

  const sources = branches(node)?.map((choice) => sourceOf(choice, names, context)).filter((source) => source !== null) ?? [];
  if (sources.length === 0 || sources.some((source) => source.kind !== sources[0].kind)) return null;
  return { kind: sources[0].kind, arguments: new Set(sources.flatMap((source) => [...source.arguments])) };
}

function argumentSources(fn: SyntaxNode, parameters: string[], context: RuleContext): Map<string, Source> {
  const names = new Map<string, Source>(parameters.map((name, index) => [name, { kind: "table", arguments: new Set([index]) }]));

  const bind = (targets: SyntaxNode[], sources: Array<Source | null>): void => {
    targets.forEach((target, index) => {
      const source = sources[index];
      if (source) names.set(target.text, source);
      else names.delete(target.text);
    });
  };

  for (const node of context.walk(fn)) {
    if (context.nearestFunction(node)?.node.id !== fn.id) continue;

    const targets = variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"));
    const values = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];

    if (node.type === "assignment_statement") {
      const locals = targets.every((target) => target.type === "identifier");
      if (locals) bind(targets, targets.map((_, index) => sourceOf(values[index], names, context)));
    } else if (node.type === "for_generic_clause") {
      const source = sourceOf(values[0], names, context);
      const entry: Source | null = source && source.kind !== "entry"
        ? { ...source, kind: source.kind === "pack" ? "table" : "entry" }
        : null;
      bind(targets, [null, entry]);
    }
  }

  return names;
}

// The arguments whose fields end up in a table the function returns
function copiedInto(returned: SyntaxNode, fn: CodeValue, parameters: string[], calls: number): Set<number> {
  const { context } = fn.scope;
  const names = argumentSources(fn.node, parameters, context);
  const table = unwrapExpression(returned);
  const copied = new Set<number>();

  const built = resolveValue(table, fn.scope);
  if (built?.node.type === "function_call" && built.scope.context === context) {
    const taken = copiedArguments(built.node, built.scope, calls + 1);
    context.callArguments(built.node).forEach((argument, index) => {
      const source = taken?.(index) ? sourceOf(argument, names, context) : null;
      if (source?.kind === "table") source.arguments.forEach((position) => copied.add(position));
    });
  }

  if (table.type !== "identifier") return copied;

  const parameter = parameters.indexOf(table.text);
  if (parameter >= 0) copied.add(parameter);

  for (const node of context.walk(fn.node)) {
    if (node.type !== "assignment_statement" || context.nearestFunction(node)?.node.id !== fn.node.id) continue;

    const targets = variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"));
    const values = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];

    targets.forEach((target, index) => {
      const written = target.type === "bracket_index_expression" ? target.namedChildren[0] : null;
      if (!written || unwrapExpression(written).text !== table.text) return;

      const source = sourceOf(values[index], names, context);
      if (source?.kind === "entry") source.arguments.forEach((position) => copied.add(position));
    });
  }

  return copied;
}

/**
 * Tells which arguments of a call have their fields copied as they are into the table it returns, or null
 * when the code it runs doesn't show that
 */
export function copiedArguments(call: SyntaxNode, scope: CodeScope, calls = 0): ((position: number) => boolean) | null {
  if (calls > MAX_CALLS) return null;
  if (globalPath(call.childForFieldName("name"), scope) === "table.clone") return (position) => position === 0;

  const functions = calledFunctions(call, scope);
  if (functions.length === 0) return null;

  const copies = functions.map((fn) => {
    const parameters = activate(fn, call, scope)?.activations[0].fn.parameters.filter((name) => name !== "...");
    const copied = parameters
      ? returnedValues(fn.node, fn.scope.context).flatMap((node) => (node ? [...copiedInto(node, fn, parameters, calls)] : []))
      : [];
    return { copied: new Set(copied), rest: parameters?.length ?? 0 };
  });

  if (copies.some(({ copied }) => copied.size === 0)) return null;
  return (position) => copies.every(({ copied, rest }) => copied.has(position) || (copied.has(REST) && position >= rest));
}
