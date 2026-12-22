import { reactApiPath, resolveLocalFunction, resolveLocalValue } from "../ast/local-values";
import { normalizeExpressionText, sameNode } from "../ast/walk";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { isEffectPath, isNestedInsideFunction } from "./helpers";
import { operatorOf } from "./or-default-after-arithmetic";

const SERVICE = /^game:GetService\(["']ContextActionService["']\)$/;
const BEGIN = "Enum.UserInputState.Begin";

interface ActionBinding {
  call: SyntaxNode;
  name: SyntaxNode;
  actionName: SyntaxNode | undefined;
  handler: FunctionInfo;
}

function isContextActionService(context: RuleContext, receiver: SyntaxNode): boolean {
  if (SERVICE.test(normalizeExpressionText(receiver.text))) return true;
  if (receiver.type === "dot_index_expression") return receiver.childForFieldName("field")?.text === "ContextActionService";
  if (receiver.type !== "identifier") return false;

  const resolved = resolveLocalValue(context, receiver);
  if (resolved) return resolved.returnIndex === 0 && SERVICE.test(normalizeExpressionText(resolved.value.text));

  // Services required from a shared module keep the service's name
  return receiver.text === "ContextActionService";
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
    if (!isContextActionService(context, receiver) || !inComponentOrHook(context, call)) continue;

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
      "ContextActionService treats any return value other than Enum.ContextActionResult.Pass as Sink, including nil. A handler that returns nothing stops other bound actions and the default controls from seeing the input",
    help: "Return Enum.ContextActionResult.Pass to let other bindings handle the input too, or return Sink to make blocking it explicit",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const { name, handler } of actionBindings(context)) {
      if (returnsValue(context, handler)) continue;

      diagnostics.push({
        node: name,
        message: "This action handler returns nothing, so it sinks the input and other bindings and default controls never see it",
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
      "When UnbindAction removes an action while its input is held, ContextActionService calls the handler once more with Enum.UserInputState.Cancel. A handler that treats every state other than Begin as a release runs its release action on unmount without a real release",
    help: "Run release actions only for Enum.UserInputState.End, or return early on Cancel",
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
          message: `The effect cleanup unbinds this action, which calls the handler with Cancel while the input is held, and this branch then runs ${context.getCallPath(release)} as if it were released`,
        });
      }
    }

    return diagnostics;
  },
};
