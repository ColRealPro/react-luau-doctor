import type { SyntaxNode } from "../syntax";
import type { FixPreview, DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { globalPath, isService, moduleScope } from "../ast/called-code";
import { resolveLocalFunction, unwrapExpression } from "../ast/local-values";
import { parameterBindingNames, variableListTargets } from "../ast/walk";
import { knownYieldReason } from "../roblox-semantics";
import { callNameNode, isEffectPath, stateBindingsFor } from "./helpers";

import {
  type ReachedCall,
  calledLocalName,
  callPathTo,
  reachedMessage,
  executingFunction,
  innermostCalls,
  reportedCallNode,
  synchronousCalls,
} from "./local-calls";

interface EffectCallback {
  call: SyntaxNode;
  callback: FunctionInfo;
  owner: FunctionInfo;
}

function effectCallbacks(context: RuleContext): EffectCallback[] {
  const result: EffectCallback[] = [];

  for (const call of context.findCalls()) {
    if (!isEffectPath(context.resolveCallPath(context.getCallPath(call) ?? ""))) continue;

    const owner = context.nearestFunction(call);

    if (!owner || (!owner.isComponent && !owner.isHook)) continue;

    const argument = context.callArguments(call)[0];
    const callback = argument && (
      argument.type === "function_definition"
        ? context.model.functionByNode.get(argument.id) ?? null
        : resolveLocalFunction(context, argument)
    );

    if (callback) result.push({ call, callback, owner });
  }

  return result;
}

/** Engine yields, plus waiting on a promise with `:expect()` or `:await()` */
function yieldReason(context: RuleContext, call: SyntaxNode): string | null {
  const path = context.resolveCallPath(context.getCallPath(call) ?? "");
  const known = knownYieldReason(path, call, context);

  if (known) return /^x?pcall$/.test(path) ? context.callArguments(call)[0]!.text : path;

  return /:(?:expect|await)$/.test(path) ? path : null;
}

function yieldsIn(context: RuleContext, fn: FunctionInfo): ReachedCall[] {
  return innermostCalls(synchronousCalls(context, fn, 2).filter((entry) => yieldReason(context, entry.call)));
}

const YIELD_EXPLANATION =
  "In dev mode React-Luau throws an error when an effect yields. In a live game nothing stops it, and because React does one thing at a time, no part of your UI can update until the wait is over";

export const noYieldInEffect: RuleDefinition = {
  id: "react-luau/no-yield-in-effect",
  category: "Effects",
  severity: "error",
  description: "Effects must not yield before they return",

  guidance: {
    explanation: YIELD_EXPLANATION,
    help: "Move the waiting code into task.spawn, and cancel the thread in the effect's cleanup",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const { callback } of effectCallbacks(context)) {
      const bySite = new Map<number, ReachedCall[]>();

      for (const entry of yieldsIn(context, callback)) {
        const site = entry.via[0] ?? entry.call;
        bySite.set(site.id, [...(bySite.get(site.id) ?? []), entry]);
      }

      for (const entries of bySite.values()) {
        const first = entries[0];
        const path = yieldReason(context, first.call)!;
        const site = first.via[0];

        diagnostics.push(site
          ? {
              node: reportedCallNode(context, site),
              highlights: entries.map((entry) => callNameNode(entry.call)),
              message: reachedMessage(calledLocalName(context, site), "yields inside an effect", first, path),
              callPath: callPathTo(context, first),
            }
          : {
              node: callNameNode(first.call),
              message: `${path} yields inside an effect`,
            });
      }
    }

    return diagnostics;
  },
};

const CANCEL_THREAD_PREVIEW: FixPreview = {
  kind: "pattern",
  before: `React.useEffect(function()
\ttask.spawn(function()
\t\tsetProfile(loadProfile(userId))
\tend)
end, { userId })`,
  after: `React.useEffect(function()
\tlocal thread = task.spawn(function()
\t\tsetProfile(loadProfile(userId))
\tend)

\treturn function()
\t\ttask.cancel(thread)
\tend
end, { userId })`,
};

const SCHEDULERS = new Set(["task.spawn", "task.defer", "task.delay"]);

interface AsyncFunction {
  fn: FunctionInfo;
  kind: "thread" | "handler";
  /** The task call that starts a thread */
  starter: SyntaxNode;
}

function functionArgument(context: RuleContext, node: SyntaxNode | undefined): FunctionInfo | null {
  if (!node) return null;

  const value = unwrapExpression(node);

  if (value.type === "function_definition") return context.model.functionByNode.get(value.id) ?? null;

  return value.type === "identifier" ? resolveLocalFunction(context, value) : null;
}

/** Threads the effect starts and handlers it connects, including ones a thread connects */
function asyncFunctions(context: RuleContext, callback: FunctionInfo): AsyncFunction[] {
  const result: AsyncFunction[] = [];
  const seen = new Set<number>();

  const visit = (fn: FunctionInfo): void => {
    for (const { call } of synchronousCalls(context, fn, 1)) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");
      const args = context.callArguments(call);
      let found: AsyncFunction | null = null;

      if (SCHEDULERS.has(path)) {
        const target = functionArgument(context, path === "task.delay" ? args[1] : args[0]);

        if (target) found = { fn: target, kind: "thread", starter: call };
      } else if (/:(?:Connect|Once)$/.test(path)) {
        const target = functionArgument(context, args[0]);

        if (target) found = { fn: target, kind: "handler", starter: call };
      }

      if (!found || seen.has(found.fn.node.id)) continue;

      seen.add(found.fn.node.id);
      result.push(found);

      if (found.kind === "thread") visit(found.fn);
    }
  };

  visit(callback);

  return result;
}

function returnedCleanup(context: RuleContext, callback: FunctionInfo): SyntaxNode[] {
  if (!callback.body) return [];

  return [...context.walk(callback.body)].flatMap((node) => {
    if (node.type !== "return_statement" || context.nearestFunction(node) !== callback) return [];

    const value = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];

    if (!value) return [];

    const cleanup = functionArgument(context, value);

    return cleanup?.body ? [cleanup.body] : [value];
  });
}

function mentions(context: RuleContext, nodes: SyntaxNode[], name: string): boolean {
  return nodes.some((node) => [...context.walk(node)].some((child) => child.type === "identifier" && child.text === name));
}

// A thread whose handle is kept, by a local the cleanup uses or by passing it to an owner, can be cancelled
function threadIsCancellable(context: RuleContext, starter: SyntaxNode, callback: FunctionInfo): boolean {
  const parent = starter.parent;

  if (!parent || parent.type === "block" || parent.type === "chunk") return false;

  const declaration = parent.parent?.parent;

  if (parent.type === "expression_list" && declaration?.type === "variable_declaration") {
    const names = variableListTargets(parent.parent?.namedChildren.find((child) => child.type === "variable_list"));
    const name = names[0]?.type === "identifier" ? names[0].text : null;

    return Boolean(name && mentions(context, returnedCleanup(context, callback), name));
  }

  return true;
}

function declaredNames(context: RuleContext, fn: FunctionInfo): Set<string> {
  const names = new Set(parameterBindingNames(fn.node.childForFieldName("parameters")));

  for (const node of context.walk(fn.body ?? fn.node)) {
    if (node.type === "variable_declaration") {
      const variables = node.namedChildren.find((child) => child.type === "assignment_statement")
        ?.namedChildren.find((child) => child.type === "variable_list")
        ?? node.namedChildren.find((child) => child.type === "variable_list");

      for (const target of variableListTargets(variables)) if (target.type === "identifier") names.add(target.text);
    } else if (node.type === "function_definition" || node.type === "function_declaration") {
      for (const name of parameterBindingNames(node.childForFieldName("parameters"))) names.add(name);
    }
  }

  return names;
}

const reassignedCache = new WeakMap<RuleContext, Set<string>>();

function reassignedNames(context: RuleContext): Set<string> {
  const cached = reassignedCache.get(context);

  if (cached) return cached;

  const names = new Set<string>();

  for (const node of context.walk(context.root)) {
    if (
      (node.type !== "assignment_statement" && node.type !== "update_statement") ||
      node.parent?.type === "variable_declaration"
    )
      continue;

    for (const target of variableListTargets(node.namedChildren.find((child) => child.type === "variable_list")))
      if (target.type === "identifier") names.add(target.text);
  }

  reassignedCache.set(context, names);

  return names;
}

// A condition that reads a flag or counter written outside the waiting function,
// or a ref, can tell whether the result is still wanted
function isGuardCondition(context: RuleContext, condition: SyntaxNode, local: Set<string>): boolean {
  const reassigned = reassignedNames(context);

  return [...context.walk(condition)].some((node) => {
    if (node.type === "identifier" && !local.has(node.text) && reassigned.has(node.text)) {
      const parent = node.parent;

      return !(parent?.type === "dot_index_expression" && parent.namedChildren[0]?.id !== node.id);
    }

    return node.type === "dot_index_expression" && node.namedChildren[1]?.text === "current";
  });
}

function leavesWhenOutdated(context: RuleContext, statement: SyntaxNode, local: Set<string>, exits = ["return_statement", "break_statement"]): boolean {
  if (statement.type !== "if_statement") return false;

  const condition = statement.childForFieldName("condition");
  const exit = statement.childForFieldName("consequence")?.namedChildren.at(-1)?.type ?? "";

  return Boolean(condition && exits.includes(exit) && isGuardCondition(context, condition, local));
}

const waitSite = (entry: ReachedCall): SyntaxNode => entry.via[0] ?? entry.call;

// `for ... do task.wait() if cancelled then return end end` is still current once the loop ends
function loopEndsWithCheck(context: RuleContext, loop: SyntaxNode, local: Set<string>, waits: ReachedCall[]): boolean {
  if (!["for_statement", "while_statement", "repeat_statement"].includes(loop.type)) return false;

  const last = loop.namedChildren.filter((child) => child.type === "block").at(-1)?.namedChildren.at(-1);
  const waitsBefore = waits.some((entry) => waitSite(entry).endIndex <= loop.startIndex);

  return Boolean(last && !waitsBefore && leavesWhenOutdated(context, last, local, ["return_statement"]));
}

// Reading a property of the world after the wait gives its value now, not an old one
function readsLiveProperty(context: RuleContext, setter: SyntaxNode): boolean {
  const [value] = context.callArguments(setter);
  let root = value && unwrapExpression(value);
  if (root?.type !== "dot_index_expression") return false;

  while (root?.type === "dot_index_expression") root = root.namedChildren[0];
  return Boolean(root && (globalPath(root, moduleScope(context)) === "workspace" || isService(root, "Workspace", context)));
}

function setterCalls(context: RuleContext, callback: FunctionInfo, setter: string): number {
  return [...context.walk(callback.node)].filter((node) => node.type === "function_call" && context.getCallPath(node) === setter).length;
}

function isGuarded(context: RuleContext, setter: SyntaxNode, fn: FunctionInfo, local: Set<string>, waits: ReachedCall[]): boolean {
  for (let current = setter; current.parent && current.id !== fn.node.id; current = current.parent) {
    const parent = current.parent;

    if (parent.type === "if_statement" || parent.type === "elseif_statement" || parent.type === "while_statement") {
      const condition = parent.childForFieldName("condition");

      if (condition && condition.id !== current.id && isGuardCondition(context, condition, local)) return true;
    }

    if (parent.type === "binary_expression" && parent.namedChildren[0]?.id !== current.id) {
      const left = parent.namedChildren[0];

      if (left && isGuardCondition(context, left, local)) return true;
    }

    if (parent.type !== "block") continue;

    for (const sibling of parent.namedChildren) {
      if (sibling.startIndex >= current.startIndex) break;
      // Waiting again after the check makes it old news
      if (waits.some((entry) => waitSite(entry).startIndex >= sibling.endIndex && waitSite(entry).endIndex <= setter.startIndex)) continue;
      if (leavesWhenOutdated(context, sibling, local) || loopEndsWithCheck(context, sibling, local, waits)) return true;
    }
  }

  return false;
}

function hasDependencies(context: RuleContext, call: SyntaxNode): boolean {
  const deps = context.callArguments(call)[1];

  return !deps || deps.type !== "table_constructor" || deps.namedChildren.length > 0;
}

export const noUnguardedAsyncSetState: RuleDefinition = {
  id: "react-luau/no-unguarded-async-set-state",
  category: "Effects",
  severity: "warning",
  description: "State set after an effect's thread or handler yields must check the effect is still current",

  guidance: {
    explanation: "Requests do not always finish in the order they started. A slow old request can finish after a newer one and replace the new result with outdated data",
    help: "Cancel the request when the effect ends. If several requests can overlap, remember which one started last and ignore the others",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];
    const reported = new Set<number>();

    for (const { call, callback, owner } of effectCallbacks(context)) {
      const setters = new Set(stateBindingsFor(context, owner).map((binding) => binding.setterName));

      if (setters.size === 0) continue;

      const rerunsEffect = hasDependencies(context, call);

      for (const { fn, kind, starter } of asyncFunctions(context, callback)) {
        // A thread that runs once per mount can only finish after unmount, where setting state does nothing
        if (kind === "thread" && (!rerunsEffect || threadIsCancellable(context, starter, callback))) continue;

        const waits = yieldsIn(context, fn);

        if (waits.length === 0 || !fn.body) continue;

        const local = declaredNames(context, fn);

        for (const node of context.walk(fn.body)) {
          if (node.type !== "function_call" || reported.has(node.id) || executingFunction(context, node) !== fn) continue;

          const setter = context.getCallPath(node) ?? "";

          if (!setters.has(setter) || local.has(setter)) continue;

          const wait = waits.find((entry) => (entry.via[0] ?? entry.call).endIndex <= node.startIndex);

          if (!wait || isGuarded(context, node, fn, local, waits)) continue;
          // With a second write, such as one that turns it off, a late one still undoes the newer
          if (readsLiveProperty(context, node) && setterCalls(context, callback, setter) === 1) continue;

          reported.add(node.id);

          const path = yieldReason(context, wait.call)!;

          diagnostics.push({
            node: callNameNode(node),
            highlights: [callNameNode(wait.call)],
            message: `${setter} can overwrite newer state with an old result from ${path}`,
            explanation: kind === "thread"
              ? "The effect can run again while the old request is still waiting. If the old request finishes last, it replaces the new result with outdated data"
              : "The event can fire again while the first request is still waiting. If the first request finishes last, it replaces the new result with outdated data",
            help: kind === "thread"
              ? "Cancel the thread in the effect's cleanup"
              : "Give each request a number, and ignore every result except the one from the newest request",
            fixPreview: kind === "thread" ? CANCEL_THREAD_PREVIEW : undefined,
          });
        }
      }
    }

    return diagnostics;
  },
};
