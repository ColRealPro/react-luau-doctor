import { isPropertyName } from "../ast/captures";
import { calledFunctions, moduleScope } from "../ast/called-code";
import { localValueBinding, unwrapExpression } from "../ast/local-values";
import { nodeKey, sameNode } from "../ast/walk";
import { resolveModuleReference } from "../module-resolution";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { declarationNames, functionInfoForNode, identifierNode, isBindingShadowedBetween, isHookPath } from "./helpers";
import { snapshotHookCall, type SnapshotHookCall } from "./no-snapshot-overwriting-edits";

// Past a few fields a component likely depends on most of the store, and selecting each one stops paying off
const MAX_FIELDS = 3;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NIL_CHECKS = new Set(["==", "~="]);

function listText(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function hasOperator(node: SyntaxNode, operators: Set<string>): boolean {
  return node.children.some((child) => operators.has(child.type));
}

// `useStore()` or `useStore() or {}`
function hookCallIn(value: SyntaxNode): SyntaxNode | null {
  const node = unwrapExpression(value);

  if (node.type === "binary_expression" && hasOperator(node, new Set(["or"]))) {
    const left = node.childForFieldName("left");
    return left ? hookCallIn(left) : null;
  }

  return node.type === "function_call" ? node : null;
}

function isAssignmentTarget(node: SyntaxNode): boolean {
  return node.parent?.type === "variable_list" && node.parent.parent?.type !== "variable_declaration";
}

// `if state`, `state and state.Field`, `not state` and `state == nil` only check that the store loaded
function isExistenceCheck(node: SyntaxNode): boolean {
  let current = node;
  while (current.parent?.type === "parenthesized_expression") current = current.parent;

  const parent = current.parent;
  if (!parent) return false;

  if (parent.type === "if_statement" || parent.type === "elseif_statement" || parent.type === "if_expression")
    return sameNode(parent.childForFieldName("condition"), current);

  if (parent.type === "unary_expression") return hasOperator(parent, new Set(["not"]));
  if (parent.type !== "binary_expression") return false;

  const left = parent.childForFieldName("left");
  const right = parent.childForFieldName("right");

  if (hasOperator(parent, new Set(["and"]))) return sameNode(left, current);
  if (hasOperator(parent, NIL_CHECKS)) return (sameNode(left, current) ? right : left)?.type === "nil";

  return false;
}

// The static fields read from the snapshot, or null when it is used as a whole
function readFields(context: RuleContext, owner: FunctionInfo, name: string, declaration: SyntaxNode): string[] | null {
  const fields = new Set<string>();

  for (const node of context.walk(owner.body!)) {
    if (node.type !== "identifier" || node.text !== name || isPropertyName(node)) continue;
    if (node.startIndex < declaration.endIndex || isBindingShadowedBetween(node, owner, name, declaration)) continue;

    const parent = node.parent;
    const isTable = parent && sameNode(parent.namedChildren[0], node);

    if (parent?.type === "dot_index_expression" && isTable) {
      if (isAssignmentTarget(parent)) return null;
      fields.add(parent.childForFieldName("field")!.text);
      continue;
    }

    if (parent?.type === "bracket_index_expression" && isTable) {
      const key = parent.childForFieldName("field")?.text.slice(1, -1) ?? "";
      if (parent.childForFieldName("field")?.type !== "string" || !IDENTIFIER.test(key) || isAssignmentTarget(parent)) return null;
      fields.add(key);
      continue;
    }

    if (isExistenceCheck(node)) continue;

    return null;
  }

  return [...fields];
}

// A hook beside the snapshot hook that takes a selector, such as useStoreSelector next to useStore
function selectorSibling(context: RuleContext, snapshot: SnapshotHookCall): string | null {
  if (!snapshot.module) return null;

  const candidate = `${snapshot.module}selector`;
  if (resolveModuleReference(candidate, context.project.reactHookModules) === null) return null;

  return resolveModuleReference(candidate, context.project.bindingCandidateHooks)?.name ?? `${snapshot.hook}Selector`;
}

function returnsOwnArgument(context: RuleContext, selector: SyntaxNode): boolean {
  const fn = functionInfoForNode(context, selector);
  const statements = fn?.body?.namedChildren ?? [];
  const parameter = fn?.parameters[0];

  if (!parameter || statements.length !== 1 || statements[0].type !== "return_statement") return false;

  const values = statements[0].namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
  return values.length === 1 && unwrapExpression(values[0]).type === "identifier" && unwrapExpression(values[0]).text === parameter;
}

// Whether the hook keeps what an argument returns in state, which makes that argument a selector
function readsThroughArgument(context: RuleContext, call: SyntaxNode, position: number): boolean {
  return calledFunctions(call, moduleScope(context)).some((hook) => {
    const inner = hook.scope.context;
    const fn = inner.model.functionByNode.get(nodeKey(hook.node));
    const selector = fn?.parameters[position];
    if (!selector) return false;

    const setters = new Set(inner.model.stateBindings.filter((binding) => binding.owner === fn).map((binding) => binding.setterName));
    return [...inner.walk(fn.node)].some((node) =>
      node.type === "function_call" && setters.has(inner.getCallPath(node) ?? "") &&
      inner.callArguments(node).some((next) => {
        const value = localValueBinding(inner, unwrapExpression(next))?.value ?? unwrapExpression(next);
        return value.type === "function_call" && inner.getCallPath(value) === selector;
      }));
  });
}

export const preferStoreSelector: RuleDefinition = {
  id: "react-luau/prefer-store-selector",
  category: "Performance",
  severity: "warning",
  description: "Components that read a few store fields should select them instead of subscribing to the whole store",

  guidance: {
    explanation:
      "A hook that returns a fresh copy of its whole store rerenders the component on every store change, even when the fields it reads stay the same",
    help: "Select the fields the component reads with a hook that only updates when the selected value changes",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      const path = context.getCallPath(call) ?? "";
      const owner = context.nearestFunction(call);

      if (!owner?.body || !(owner.isComponent || owner.isHook)) continue;

      if (!isHookPath(path) || context.resolveCallPath(path).startsWith("React.")) continue;

      const args = context.callArguments(call);
      const position = args.findIndex((argument) => argument.type === "function_definition" && returnsOwnArgument(context, argument));

      if (position >= 0 && readsThroughArgument(context, call, position)) {
        diagnostics.push({
          node: args[position].namedChildren.find((child) => child.type === "parameters") ?? call,
          message: `This selector returns the whole state, so ${path}() updates on every store change`,
          summary: "Select only the fields this component reads",
          help: "Return the field the component needs from the selector, and call the hook once per field if it needs several",
        });
        continue;
      }

      let expression: SyntaxNode = call;
      while (expression.parent && ["binary_expression", "parenthesized_expression", "cast_expression"].includes(expression.parent.type))
        expression = expression.parent;
      const declaration = expression.parent?.parent?.parent;
      if (declaration?.type !== "variable_declaration" || context.nearestFunction(declaration) !== owner) continue;

      const names = declarationNames(declaration);
      const values = declaration.namedChildren[0]?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
      if (names.length !== 1 || values.length !== 1 || !sameNode(hookCallIn(values[0]), call)) continue;

      const name = names[0];
      const fields = readFields(context, owner, name, declaration);
      if (!fields || fields.length === 0 || fields.length > MAX_FIELDS) continue;

      const snapshot = snapshotHookCall(context, call);
      if (!snapshot) continue;

      const sibling = selectorSibling(context, snapshot);
      const fieldText = listText(fields.map((field) => `${name}.${field}`));
      const kind = owner.isComponent ? "component" : "hook";

      diagnostics.push({
        node: identifierNode(declaration, name) ?? declaration,
        message: `This ${kind} only reads ${fieldText} but rerenders on every ${snapshot.hook}() store change`,
        summary: `Select ${fieldText} instead of the whole store`,
        explanation: `${snapshot.hook}() returns a new copy of its store whenever any part of it changes, so this ${kind} rerenders even when ${fieldText} ${fields.length === 1 ? "stays" : "stay"} the same`,
        help: sibling
          ? `Read ${fields.length === 1 ? "it" : "each field"} through a selector, for example with ${sibling}, so it only updates when the selected value changes`
          : `Read ${fields.length === 1 ? "it" : "each field"} with a hook that takes a selector and only updates when the selected value changes`,
      });
    }

    return diagnostics;
  },
};
