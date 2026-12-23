import {
  localValueBinding,
  reactApiPath,
  resolveLocalFunction,
  resolveLocalValue,
  unwrapExpression,
} from "../ast/local-values";

import { parameterBindingNames, sameNode } from "../ast/walk";
import type { SyntaxNode } from "../syntax";
import type {
  DiagnosticInput,
  FixPreview,
  FunctionInfo,
  RuleContext,
  RuleDefinition,
} from "../types";
import { dependencyExpressions } from "./helpers";
import { operatorOf } from "./or-default-after-arithmetic";

const DERIVING_HOOKS = new Set([
  "React.useEffect",
  "React.useLayoutEffect",
  "React.useMemo",
]);

// Expressions that can replace an identifier anywhere without parentheses
const PRIMARY_EXPRESSIONS = new Set([
  "identifier",
  "function_call",
  "dot_index_expression",
  "bracket_index_expression",
  "parenthesized_expression",
]);

// Parents that keep a read inside the same small expression for the preview
const PREVIEW_PARENTS = new Set([
  "binary_expression",
  "unary_expression",
  "parenthesized_expression",
  "dot_index_expression",
  "bracket_index_expression",
  "arguments",
  "function_call",
]);

const PLAIN_OPERATORS = new Set(["==", "~=", "<", ">", "<=", ">=", "+", "-", "*", "/", "//", "%", "^", "..", "not", "#"]);

interface DerivedValue {
  // useState call id to the name the hook used for that state
  sources: Map<number, string>;
  // The single expression that computes the value, when there is one
  expression: SyntaxNode | null;
  // The hook callback, whose locals the expression may read
  callback: SyntaxNode;
  // False when the callback also does other work, such as returning early
  complete: boolean;
}

function isValueRead(node: SyntaxNode): boolean {
  const parent = node.parent;

  if (node.type !== "identifier" || !parent || parent.type === "variable_list") return false;

  if (
    parent.type === "dot_index_expression" &&
    sameNode(parent.childForFieldName("field"), node)
  )
    return false;

  if (
    parent.type === "method_index_expression" &&
    !sameNode(parent.namedChildren[0], node)
  )
    return false;

  return !(
    parent.type === "field" && sameNode(parent.childForFieldName("name"), node)
  );
}

// The useState call behind a state value (index 0) or setter (index 1)
function stateCallFor(
  context: RuleContext,
  node: SyntaxNode,
  returnIndex: number,
): SyntaxNode | null {
  const resolved = resolveLocalValue(context, node);

  if (
    !resolved ||
    resolved.returnIndex !== returnIndex ||
    reactApiPath(context, resolved.value) !== "React.useState"
  )
    return null;

  return resolved.value;
}

function statesReadIn(
  context: RuleContext,
  node: SyntaxNode,
): Map<number, SyntaxNode> {
  const states = new Map<number, SyntaxNode>();

  for (const child of context.walk(node)) {
    if (!isValueRead(child)) continue;

    const state = stateCallFor(context, child, 0);

    if (state) states.set(state.id, child);
  }

  return states;
}

function statementsOf(callback: SyntaxNode): SyntaxNode[] {
  return (
    callback
      .childForFieldName("body")
      ?.namedChildren.filter((child) => child.type !== "comment") ?? []
  );
}

function onlyExpression(list: SyntaxNode[]): SyntaxNode | null {
  return list.length === 1 ? unwrapExpression(list[0]) : null;
}

// The returned expression of a callback that only declares locals and returns
function returnedExpression(callback: SyntaxNode): SyntaxNode | null {
  const statements = statementsOf(callback);
  const statement = statements.at(-1);

  if (
    statement?.type !== "return_statement" ||
    statements
      .slice(0, -1)
      .some((other) => other.type !== "variable_declaration")
  )
    return null;

  const values = statement.namedChildren.find(
    (child) => child.type === "expression_list",
  );

  return onlyExpression(values?.namedChildren ?? statement.namedChildren);
}

// Maps each value computed from state by useMemo or an effect to the states it
// is computed from. Such values only catch up after React renders, so they miss
// updates still queued for those states
function derivedValues(context: RuleContext): Map<number, DerivedValue> {
  const derived = new Map<number, DerivedValue>();

  const add = (
    valueId: number,
    sources: Map<number, string>,
    expression: SyntaxNode | null,
    callback: SyntaxNode,
    complete: boolean,
  ) => {
    const existing = derived.get(valueId);

    if (!existing) {
      derived.set(valueId, {
        sources: new Map(sources),
        expression,
        callback,
        complete,
      });
      return;
    }

    // A value set from several places has no single expression to inline
    existing.expression = null;
    for (const [id, name] of sources) existing.sources.set(id, name);
  };

  for (const call of context.findCalls()) {
    const path = reactApiPath(context, call);

    if (!path || !DERIVING_HOOKS.has(path)) continue;

    const [callbackArgument, depsArgument] = context.callArguments(call);
    const callback = callbackArgument && unwrapExpression(callbackArgument);
    const deps = depsArgument && unwrapExpression(depsArgument);

    if (
      callback?.type !== "function_definition" ||
      deps?.type !== "table_constructor"
    )
      continue;

    const dependencyStates = new Set<number>();

    for (const expression of dependencyExpressions(deps)) {
      for (const id of statesReadIn(context, expression).keys())
        dependencyStates.add(id);
    }

    // Only states the callback actually reads are sources, so an effect that
    // merely resets other state when a dependency changes is not derivation
    const sources = new Map<number, string>();

    for (const [id, node] of statesReadIn(context, callback)) {
      if (dependencyStates.has(id)) sources.set(id, node.text);
    }

    if (sources.size === 0) continue;

    if (path === "React.useMemo") {
      add(call.id, sources, returnedExpression(callback), callback, true);
      continue;
    }

    const statements = statementsOf(callback);

    for (const node of context.walk(callback)) {
      if (node.type !== "function_call") continue;

      const name = node.childForFieldName("name");
      const target = name && stateCallFor(context, name, 1);

      if (!target || sources.has(target.id)) continue;

      // Only a setter called directly in the callback body has one value to
      // compute elsewhere. Locals that value reads are inlined later
      const direct = statements.some((statement) => sameNode(statement, node));

      add(
        target.id,
        sources,
        direct ? onlyExpression(context.callArguments(node)) : null,
        callback,
        statements.every(
          (statement) =>
            sameNode(statement, node) ||
            statement.type === "variable_declaration",
        ),
      );
    }
  }

  return derived;
}

// `count >= MAX` or `#items`, which only says something about the state. Something
// looked up in the state, such as the selected item, is often meant to be the rendered one
function isPlainResult(expression: SyntaxNode): boolean {
  const node = unwrapExpression(expression);
  const operator = operatorOf(node) ?? "";

  if (node.type === "unary_expression") return PLAIN_OPERATORS.has(operator);
  if (node.type !== "binary_expression") return false;

  return PLAIN_OPERATORS.has(operator) || node.namedChildren.every(isPlainResult);
}

// The states a value calculated during render, such as `local full = count >= MAX`, comes from
function renderedValue(
  context: RuleContext,
  value: SyntaxNode,
  seen = new Set<number>(),
): DerivedValue | null {
  if (seen.has(value.id) || !isPlainResult(value)) return null;
  seen.add(value.id);

  const sources = new Map<number, string>();

  for (const node of context.walk(value)) {
    if (!isValueRead(node)) continue;

    const resolved = resolveLocalValue(context, node);
    if (!resolved || resolved.returnIndex !== 0) continue;

    if (reactApiPath(context, resolved.value) === "React.useState") sources.set(resolved.value.id, node.text);
    else for (const [id, name] of renderedValue(context, resolved.value, seen)?.sources ?? []) sources.set(id, name);
  }

  return sources.size > 0 ? { sources, expression: value, callback: value, complete: true } : null;
}

// `if previous ~= count then` checks whether the state moved on since the render, and
// `items[1].id` is about the item that was on screen
function meansRenderedState(context: RuleContext, node: SyntaxNode, updater: FunctionInfo): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (["dot_index_expression", "bracket_index_expression", "method_index_expression"].includes(parent.type)) return true;

  return (
    parent.type === "binary_expression" &&
    ["==", "~="].includes(operatorOf(parent) ?? "") &&
    parent.namedChildren.some((side) =>
      !sameNode(side, node) &&
      [...context.walk(side)].some((child) => child.type === "identifier" && updater.parameters.includes(child.text)))
  );
}

function declaredNames(root: SyntaxNode, context: RuleContext): Set<string> {
  const names = new Set<string>();

  for (const node of context.walk(root)) {
    if (
      node.type === "function_definition" ||
      node.type === "function_declaration"
    ) {
      for (const name of parameterBindingNames(
        node.childForFieldName("parameters"),
      ))
        names.add(name);
    }

    if (
      node.type === "identifier" &&
      ["variable_list", "for_statement", "function_declaration"].includes(
        node.parent?.type ?? "",
      )
    )
      names.add(node.text);
  }

  return names;
}

function contains(outer: SyntaxNode, inner: SyntaxNode): boolean {
  return (
    inner.startIndex >= outer.startIndex && inner.endIndex <= outer.endIndex
  );
}

// Rewrites the derived value's expression so it reads the updater's previous
// state instead of the rendered state, inlining locals from the hook callback.
// Gives up when anything else could mean something different in the updater
function inlineFromPrevious(
  context: RuleContext,
  value: DerivedValue,
  state: SyntaxNode,
  updater: FunctionInfo,
  previous: string,
): string | null {
  const shadowed = new Set([
    ...updater.parameters,
    ...declaredNames(updater.node, context),
  ]);
  const callbackNames = declaredNames(value.callback, context);
  let readsState = false;

  const render = (expression: SyntaxNode, seen: Set<number>): string | null => {
    const replacements: Array<{ node: SyntaxNode; text: string }> = [];

    for (const node of context.walk(expression)) {
      if (
        node.type === "function_definition" ||
        node.type === "vararg_expression"
      )
        return null;

      if (!isValueRead(node)) continue;

      if (stateCallFor(context, node, 0)?.id === state.id) {
        readsState = true;
        replacements.push({ node, text: previous });
        continue;
      }

      const binding = localValueBinding(context, node);

      if (binding && contains(value.callback, binding.value)) {
        const local = unwrapExpression(binding.value);

        if (binding.returnIndex !== 0 || seen.has(local.id)) return null;

        const text = render(local, new Set([...seen, local.id]));

        if (text === null) return null;

        replacements.push({
          node,
          text: needsParentheses(node, local) ? `(${text})` : text,
        });
        continue;
      }

      if (
        shadowed.has(node.text) ||
        (binding && binding.value.startIndex >= updater.node.startIndex) ||
        (binding === null && callbackNames.has(node.text))
      )
        return null;
    }

    let text = expression.sourceText;

    for (const { node, text: replacement } of replacements.reverse()) {
      const start = node.startIndex - expression.startIndex;
      const end = node.endIndex - expression.startIndex;

      text = `${text.slice(0, start)}${replacement}${text.slice(end)}`;
    }

    return text;
  };

  const text = value.expression && render(value.expression, new Set());

  return readsState ? text : null;
}

function hasOperator(node: SyntaxNode, operators: string[]): boolean {
  return node.children.some((child) => operators.includes(child.type));
}

// Whether the inlined expression needs parentheses where the value was read
function needsParentheses(read: SyntaxNode, expression: SyntaxNode): boolean {
  const parent = read.parent;

  if (!parent || PRIMARY_EXPRESSIONS.has(expression.type)) return false;

  if (parent.type === "binary_expression") {
    return (
      expression.type === "binary_expression" ||
      (expression.type === "unary_expression" && hasOperator(parent, ["^"]))
    );
  }

  if (parent.type === "unary_expression")
    return expression.type === "binary_expression";

  // The read is the prefix of an index, method or call
  return (
    ([
      "dot_index_expression",
      "bracket_index_expression",
      "method_index_expression",
    ].includes(parent.type) &&
      sameNode(parent.namedChildren[0], read)) ||
    (parent.type === "function_call" &&
      sameNode(parent.childForFieldName("name"), read))
  );
}

// Stops the preview at `and`/`or` so it shows only the condition that changes
function isLogicalExpression(node: SyntaxNode): boolean {
  return node.type === "binary_expression" && hasOperator(node, ["and", "or"]);
}

function fixPreview(
  read: SyntaxNode,
  replacement: string,
  note: string | undefined,
): FixPreview {
  let container = read;

  while (
    container.parent &&
    PREVIEW_PARENTS.has(container.parent.type) &&
    !isLogicalExpression(container.parent)
  )
    container = container.parent;

  const start = read.startIndex - container.startIndex;
  const end = read.endIndex - container.startIndex;
  const before = container.sourceText;

  return {
    kind: note ? "review" : "exact",
    before,
    after: `${before.slice(0, start)}${replacement}${before.slice(end)}`,
    ...(note ? { note } : {}),
  };
}

export const noDerivedStateInUpdater: RuleDefinition = {
  id: "react-luau/no-derived-state-in-updater",
  category: "State",
  severity: "warning",

  description:
    "State updaters should not read values computed from the state they update",

  guidance: {
    explanation: "React can run several updaters before the next render. Each one receives the newest state, but a value calculated during render still has its old result, so it ignores the updates before it",

    help: "Calculate the value from the updater's own argument",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];
    const derived = derivedValues(context);

    for (const call of context.findCalls()) {
      const name = call.childForFieldName("name");
      const state = name && stateCallFor(context, name, 1);
      const argument = state && context.callArguments(call)[0];
      const updater = argument && resolveLocalFunction(context, argument);

      if (!state || !updater?.body) continue;

      const reads = new Map<number, SyntaxNode[]>();

      for (const node of context.walk(updater.body)) {
        if (!isValueRead(node)) continue;

        const resolved = resolveLocalValue(context, node);

        if (!resolved || resolved.returnIndex !== 0) continue;

        const valueId = resolved.value.id;
        if (valueId === state.id && meansRenderedState(context, node, updater)) continue;
        if (!derived.has(valueId) && !contains(updater.node, resolved.value)) {
          const rendered = valueId === state.id
            ? { sources: new Map([[state.id, node.text]]), expression: node, callback: node, complete: true }
            : renderedValue(context, resolved.value);
          if (rendered) derived.set(valueId, rendered);
        }
        if (!derived.get(valueId)?.sources.has(state.id)) continue;

        const existing = reads.get(resolved.value.id);

        if (existing) existing.push(node);
        else reads.set(resolved.value.id, [node]);
      }

      const previous = updater.parameters[0];
      const setter = name.text;

      for (const [valueId, [node, ...others]] of reads) {
        const value = derived.get(valueId)!;
        const source = value.sources.get(state.id)!;
        const read = node.text;

        const inlined =
          previous && value.expression
            ? inlineFromPrevious(context, value, state, updater, previous)
            : null;

        const replacement =
          inlined &&
          value.expression &&
          needsParentheses(node, value.expression)
            ? `(${inlined})`
            : inlined;

        const notes = [
          !value.complete &&
            `The code that computes ${read} also does other work, such as returning early, so check this still covers those cases`,
          others.length > 0 &&
            `Replace the other reads of ${read} in this updater the same way`,
        ].filter((note): note is string => typeof note === "string");

        diagnostics.push({
          node,
          message: `${read} is out of date inside this updater`,
          explanation: `React can run several ${setter} updates before the next render. Each one receives the newest ${source}, but ${valueId === state.id ? `the ${read} read here is still the one` : `${read} was calculated`} ${valueId === state.id ? "from" : "during"} the last render, so it ignores the updates before it`,
          help: replacement
            ? valueId === state.id
              ? `Use ${previous} instead`
              : `Calculate it from ${previous}: ${inlined}`
            : previous
              ? `Calculate it from ${previous} inside the updater`
              : `Give the updater an argument and calculate ${read} from it`,
          ...(replacement
            ? {
                fixPreview: fixPreview(
                  node,
                  replacement,
                  notes.length > 0 ? notes.join(". ") : undefined,
                ),
              }
            : {}),
        });
      }
    }

    return diagnostics;
  },
};
