import { isService } from "../ast/called-code";
import { reactApiPath, resolveLocalFunction, resolveLocalValue } from "../ast/local-values";
import { normalizeExpressionText, sameNode } from "../ast/walk";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { isEffectPath, isNestedInsideFunction } from "./helpers";
import { operatorOf } from "./or-default-after-arithmetic";

const BEGIN = "Enum.UserInputState.Begin";

interface ActionBinding {
  call: SyntaxNode;
  name: SyntaxNode;
  actionName: SyntaxNode | undefined;
  handler: FunctionInfo;
}

function inComponentOrHook(context: RuleContext, node: SyntaxNode): boolean {
  for (let fn = context.nearestFunction(node); fn; fn = context.nearestFunction(fn.node)) {
    if (fn.isComponent || fn.isHook) return true;
  }
  return false;
}

// Also sees through `local onAction = React.useCallback(function() ... end, deps)`
function handlerFunction(context: RuleContext, argument: SyntaxNode): FunctionInfo | null {
  const value = resolveLocalValue(context, argument);
  const memoized = value?.returnIndex === 0 && value.value.type === "function_call" && reactApiPath(context, value.value) === "React.useCallback"
    ? context.callArguments(value.value)[0]
    : null;
  return resolveLocalFunction(context, memoized ?? argument);
}

function actionBindings(context: RuleContext): ActionBinding[] {
  const bindings: ActionBinding[] = [];

  for (const call of context.findCalls()) {
    const name = call.childForFieldName("name");
    if (name?.type !== "method_index_expression") continue;

    const method = name.namedChildren.at(-1)?.text;
    const receiver = name.namedChildren[0];
    if ((method !== "BindAction" && method !== "BindActionAtPriority") || !receiver) continue;
    if (!isService(receiver, "ContextActionService", context) || !inComponentOrHook(context, call)) continue;

    const [actionName, handlerArgument] = context.callArguments(call);
    const handler = handlerArgument && handlerFunction(context, handlerArgument);
    if (!handler?.body) continue;

    bindings.push({ call, name, actionName, handler });
  }

  return bindings;
}

function directDescendants(context: RuleContext, root: SyntaxNode, boundary: SyntaxNode): SyntaxNode[] {
  return [...context.walk(root)].filter((node) => !isNestedInsideFunction(node, boundary));
}

function returnsValue(context: RuleContext, handler: FunctionInfo): boolean {
  return directDescendants(context, handler.body!, handler.node).some((node) => {
    if (node.type !== "return_statement") return false;

    const values = node.namedChildren[0]?.namedChildren ?? [];
    return values.length > 0 && !(values.length === 1 && values[0].type === "nil");
  });
}

export const casHandlerReturn: RuleDefinition = {
  id: "react-luau/cas-handler-return",
  category: "Roblox",
  severity: "suggestion",
  description: "A ContextActionService handler that returns nothing sinks the input",

  guidance: {
    explanation:
      "Roblox treats a handler that returns nothing as if it returned Sink, which uses up the input. Other actions waiting for the same input, including the default controls, never receive it",
    help: "Return Enum.ContextActionResult.Pass to let other actions use the input, or Sink if you want to block it",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const { name, handler } of actionBindings(context)) {
      if (returnsValue(context, handler)) continue;

      diagnostics.push({
        node: name,
        message: "This action handler returns nothing",
      });
    }

    return diagnostics;
  },
};

function effectCallback(context: RuleContext, call: SyntaxNode): FunctionInfo | null {
  const callback = context.nearestFunction(call);
  const args = callback?.node.parent;
  const effect = args?.parent;
  if (!callback || args?.type !== "arguments" || effect?.type !== "function_call") return null;
  if (!isEffectPath(context.resolveCallPath(context.getCallPath(effect) ?? ""))) return null;

  return sameNode(context.callArguments(effect)[0], callback.node) ? callback : null;
}

function unbindsInCleanup(context: RuleContext, effect: FunctionInfo, actionName: SyntaxNode | undefined): boolean {
  if (!actionName) return false;

  const name = normalizeExpressionText(actionName.text);

  for (const node of directDescendants(context, effect.body!, effect.node)) {
    if (node.type !== "return_statement") continue;

    const returned = node.namedChildren[0]?.namedChildren[0] ?? node.namedChildren[0];
    const cleanup = returned && resolveLocalFunction(context, returned);
    if (!cleanup?.body) continue;

    for (const call of context.walk(cleanup.body)) {
      if (call.type !== "function_call") continue;

      const path = context.getCallPath(call) ?? "";
      if (path.endsWith(":UnbindAllActions")) return true;
      if (path.endsWith(":UnbindAction") && normalizeExpressionText(context.callArguments(call)[0]?.text ?? "") === name) return true;
    }
  }

  return false;
}

// Matches `state == Begin` and `state ~= Begin`, either way round
function beginComparison(condition: SyntaxNode, state: string): "==" | "~=" | null {
  if (condition.type !== "binary_expression") return null;

  const operator = operatorOf(condition);
  if (operator !== "==" && operator !== "~=") return null;

  const sides = [condition.childForFieldName("left"), condition.childForFieldName("right")].map((side) =>
    normalizeExpressionText(side?.text ?? ""),
  );

  return sides.includes(state) && sides.includes(BEGIN) ? operator : null;
}

// The branch that runs for every state other than Begin, Cancel included
function releaseBranch(statement: SyntaxNode, state: string): SyntaxNode | null {
  const condition = statement.childForFieldName("condition");
  const comparison = condition && beginComparison(condition, state);
  if (!comparison) return null;

  const clauses = statement.namedChildren.filter((child) => child.type === "elseif_statement" || child.type === "else_statement");
  if (comparison === "~=") return clauses.length === 0 ? statement.childForFieldName("consequence") : null;

  return clauses.length === 1 && clauses[0].type === "else_statement" ? (clauses[0].namedChildren.find((child) => child.type === "block") ?? null) : null;
}

function releaseCall(context: RuleContext, branch: SyntaxNode, handler: FunctionInfo): SyntaxNode | null {
  return directDescendants(context, branch, handler.node).find((node) => {
    if (node.type !== "function_call") return false;

    const path = context.getCallPath(node) ?? "";
    return !context.model.stateSetters.has(path) && !context.model.bindingSetters.has(path) && !["print", "warn"].includes(path);
  }) ?? null;
}

export const casHandlerCancel: RuleDefinition = {
  id: "react-luau/cas-handler-cancel",
  category: "Roblox",
  severity: "suggestion",
  description: "An action handler treats Cancel as a release, so unbinding it in cleanup runs the release action",

  guidance: {
    explanation:
      "If the action is unbound while the key is held, Roblox calls the handler once more with the Cancel state. The else branch treats that as a release, so the release code runs even though the player never let go",
    help: "Check for Enum.UserInputState.End. If something has to stop when the action is unbound, handle Cancel separately",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const { call, actionName, handler } of actionBindings(context)) {
      const state = handler.parameters[1];
      if (!state || /UserInputState\.Cancel\b/.test(handler.body!.text)) continue;

      const effect = effectCallback(context, call);
      if (!effect || !unbindsInCleanup(context, effect, actionName)) continue;

      for (const statement of directDescendants(context, handler.body!, handler.node)) {
        if (statement.type !== "if_statement") continue;

        const branch = releaseBranch(statement, state);
        if (!branch || /UserInputState\.End\b/.test(branch.text)) continue;

        const release = releaseCall(context, branch, handler);
        if (!release) continue;

        diagnostics.push({
          node: statement.childForFieldName("condition")!,
          highlights: [release],
          message: `Unbinding this action mid-press runs ${context.getCallPath(release)}`,
        });
      }
    }

    return diagnostics;
  },
};
