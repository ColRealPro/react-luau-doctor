import type { SyntaxNode } from "../syntax";
import type { CallStep, FunctionInfo, RuleContext } from "../types";
import { resolveLocalFunction, unwrapExpression } from "../ast/local-values";
import { callNameNode } from "./helpers";

export interface ReachedCall {
  call: SyntaxNode;
  /** Calls into same-file functions that lead to `call`, outermost first */
  via: SyntaxNode[];
}

const PROTECTED_CALLS = new Set(["pcall", "xpcall"]);

function functionInfo(context: RuleContext, node: SyntaxNode | undefined): FunctionInfo | null {
  if (node?.type !== "function_definition") return null;

  return context.model.functionByNode.get(node.id) ?? null;
}

/** Function literals that run as soon as `call` runs, like `pcall(function() end)` or an IIFE */
export function inlineInvokedFunction(context: RuleContext, call: SyntaxNode): FunctionInfo | null {
  const name = call.childForFieldName("name");

  if (!name) return null;

  const callee = unwrapExpression(name);

  if (callee.type === "function_definition") return functionInfo(context, callee);

  if (!PROTECTED_CALLS.has(context.getCallPath(call) ?? "")) return null;

  const first = context.callArguments(call)[0];

  return first ? functionInfo(context, unwrapExpression(first)) : null;
}

/** Same-file named functions that `call` runs synchronously, by name or through pcall */
export function calledLocalFunction(context: RuleContext, call: SyntaxNode): FunctionInfo | null {
  const name = call.childForFieldName("name");

  if (!name) return null;

  let target: SyntaxNode | undefined = name;

  if (PROTECTED_CALLS.has(context.getCallPath(call) ?? "")) target = context.callArguments(call)[0];

  if (target?.type !== "identifier") return null;

  const fn = resolveLocalFunction(context, target);

  return fn && !fn.isComponent && !fn.isHook ? fn : null;
}

/** The function that runs `node`, looking through function literals that run in place */
export function executingFunction(context: RuleContext, node: SyntaxNode): FunctionInfo | null {
  let fn = context.nearestFunction(node);

  while (fn && fn.node.type === "function_definition") {
    const invoker = fn.node.parent?.type === "parenthesized_expression"
      ? fn.node.parent.parent
      : fn.node.parent?.parent;

    if (invoker?.type !== "function_call" || inlineInvokedFunction(context, invoker)?.node.id !== fn.node.id) break;

    fn = context.nearestFunction(invoker);
  }

  return fn;
}

/**
 * Calls that run synchronously when `fn` runs: its own calls, calls in function
 * literals it runs in place, and calls in same-file functions it calls, up to
 * `depth` functions deep
 */
export function synchronousCalls(context: RuleContext, fn: FunctionInfo, depth: number): ReachedCall[] {
  const result: ReachedCall[] = [];
  const seen = new Set<number>([fn.node.id]);

  const visit = (current: FunctionInfo, via: SyntaxNode[], remaining: number): void => {
    if (!current.body) return;

    for (const call of context.walk(current.body)) {
      if (call.type !== "function_call" || executingFunction(context, call) !== current) continue;

      result.push({ call, via });

      if (remaining <= 0) continue;

      const target = calledLocalFunction(context, call);

      if (!target || seen.has(target.node.id)) continue;

      seen.add(target.node.id);
      visit(target, [...via, call], remaining - 1);
    }
  };

  visit(fn, [], depth);

  return result;
}

/** Calls inside same-file functions that `call` runs synchronously, up to `depth` functions deep */
export function callsReachedThrough(context: RuleContext, call: SyntaxNode, depth: number): ReachedCall[] {
  const target = calledLocalFunction(context, call);

  if (!target) return [];

  return synchronousCalls(context, target, depth - 1).map((reached) => ({
    call: reached.call,
    via: [call, ...reached.via],
  }));
}

// A chained call such as `TweenService:Create(...):Play()` is shown by its inner call
export function innermostCalls(found: ReachedCall[]): ReachedCall[] {
  return found.filter((entry) =>
    !found.some((other) => other !== entry && other.call.startIndex >= entry.call.startIndex && other.call.endIndex < entry.call.endIndex),
  );
}

export function locationText(context: RuleContext, call: SyntaxNode): string {
  return `${context.getCallPath(call) ?? "call"} at line ${call.startPosition.row + 1}`;
}

/** The calls between the reported line and the reached one. A direct call needs none, since both lines are shown */
export function callPathTo(context: RuleContext, reached: ReachedCall): CallStep[] | undefined {
  if (reached.via.length < 2) return undefined;

  return [...reached.via, reached.call].map((call, index) => ({
    at: `line ${(index === 0 ? reportedCallNode(context, call) : call).startPosition.row + 1}`,
    verb: "calls",
    code: index === 0 ? calledLocalName(context, call) : (context.getCallPath(call) ?? "a function"),
  }));
}

/** Says why `name` is a problem when the cause is inside a function it calls */
export function reachedMessage(name: string, problem: string, reached: ReachedCall, path: string): string {
  return `${name} ${problem} because it ${reached.via.length > 1 ? "ends up calling" : "calls"} ${path}`;
}

export function calledLocalName(context: RuleContext, call: SyntaxNode): string {
  return calledLocalFunction(context, call)?.name ?? reportedCallNode(context, call).text;
}

// `pcall(helper)` is reported on the helper rather than on pcall
export function reportedCallNode(context: RuleContext, call: SyntaxNode): SyntaxNode {
  const path = context.getCallPath(call);
  const first = context.callArguments(call)[0];

  if ((path === "pcall" || path === "xpcall") && first?.type === "identifier") return first;

  return callNameNode(call);
}
