import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { finalCallMember } from "../roblox-semantics";
import { CONNECTION_RETURNING_METHODS, requiredClass } from "./effect-needs-cleanup";
import { callNameNode, functionInfoForNode } from "./helpers";

interface IgnoringCallee {
  name: string;
  indexes: number[];
  hook: boolean;
}

// Callees that call a function argument and drop what it returns
function ignoringCallee(call: SyntaxNode, context: RuleContext): IgnoringCallee | null {
  const rawPath = context.getCallPath(call) ?? "";
  const path = context.resolveCallPath(rawPath);

  if (path === "task.spawn" || path === "task.defer") return { name: path, indexes: [0], hook: false };
  if (path === "task.delay") return { name: path, indexes: [1], hook: false };
  if (/:(?:Connect|Once)$/.test(rawPath)) return { name: rawPath, indexes: [0], hook: false };

  const callee = call.namedChildren[0];
  if (callee?.type !== "identifier") return null;
  const required = resolveLocalValue(context, callee)?.value;
  if (required?.type !== "function_call" || context.getCallPath(required) !== "require") return null;

  const indexes = requiredClass(required, context)?.ignoredCallbackReturns ?? [];
  return indexes.length > 0 ? { name: callee.text, indexes, hook: true } : null;
}

function isConnectionCall(node: SyntaxNode | undefined, context: RuleContext): boolean {
  if (node?.type !== "function_call") return false;
  const rawPath = context.getCallPath(node) ?? "";
  return /:Connect$/.test(rawPath) || CONNECTION_RETURNING_METHODS.has(finalCallMember(rawPath));
}

function returnedCleanup(value: SyntaxNode, context: RuleContext): "cleanup function" | "connection" | null {
  const expression = unwrapExpression(value);
  const resolved = expression.type === "identifier" ? resolveLocalValue(context, expression) : null;
  const target = resolved && resolved.returnIndex === 0 ? unwrapExpression(resolved.value) : expression;

  if (target.type === "function_definition" || target.type === "function_declaration") return "cleanup function";
  return isConnectionCall(target, context) ? "connection" : null;
}

function insideComponentOrHook(call: SyntaxNode, context: RuleContext): boolean {
  for (let fn = context.nearestFunction(call); fn; fn = context.nearestFunction(fn.node)) {
    if (fn.isComponent || fn.isHook) return true;
  }
  return false;
}

function callbackArgument(arg: SyntaxNode | undefined, context: RuleContext): FunctionInfo | null {
  if (!arg) return null;
  const expression = unwrapExpression(arg);
  if (expression.type === "function_definition") return functionInfoForNode(context, expression);
  if (expression.type !== "identifier") return null;
  const resolved = resolveLocalValue(context, expression);
  return resolved && resolved.returnIndex === 0 ? functionInfoForNode(context, resolved.value) : null;
}

export const noDiscardedCleanup: RuleDefinition = {
  id: "react-luau/no-discarded-cleanup",
  category: "Effects",
  severity: "warning",
  description: "A callback returns cleanup to a caller that ignores what its callback returns",

  guidance: {
    explanation: "The cleanup is returned to code that throws it away, so nothing ever calls it and what it should stop keeps running",
    help: "Keep the connection, thread or Instance where the effect's cleanup can reach it",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      const callee = ignoringCallee(call, context);
      if (!callee || !insideComponentOrHook(call, context)) continue;
      const args = context.callArguments(call);

      for (const index of callee.indexes) {
        const callback = callbackArgument(args[index], context);
        if (!callback?.body) continue;

        for (const node of context.walk(callback.body)) {
          if (node.type !== "return_statement" || context.nearestFunction(node) !== callback) continue;
          const value = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
          const kind = value && returnedCleanup(value, context);
          if (!value || !kind) continue;

          const lost = kind === "connection" ? "the connection is never disconnected" : "the cleanup never runs";
          diagnostics.push({
            node: value.type === "function_call" ? callNameNode(value) : node.children[0] ?? value,
            severity: "warning",
            message: `${callee.name} ignores what its callback returns, so ${lost}`,
            help: callee.hook
              ? `Release it from cleanup that runs, or change ${callee.name} to call the cleanup its callback returns`
              : "Keep it where the cleanup that owns this work can release it, such as in a Maid the effect cleanup destroys",
          });
        }
      }
    }

    return diagnostics;
  },
};
