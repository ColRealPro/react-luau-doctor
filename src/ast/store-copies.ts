import type { SyntaxNode } from "../syntax";
import type { FunctionInfo } from "../types";
import { calledFunctions, globalPath, resolveValue, returnedValues, type CodeScope, type CodeValue } from "./called-code";
import { unwrapExpression } from "./local-values";
import { copiedArguments } from "./table-results";
import { nodeKey, variableListTargets } from "./walk";

const MAX_HOOKS = 6;
const RUNS_ONCE = new Set(["pcall", "xpcall", "spawn", "delay", "task.spawn", "task.defer", "task.delay"]);

// `local value, setValue = useState()`, also when each branch of an `if` assigns the pair
function setterNames(hook: FunctionInfo, valueName: string, scope: CodeScope): Set<string> {
  const { context } = scope;
  const names = new Set<string>();

  for (const node of context.walk(hook.node)) {
    if (node.type !== "assignment_statement" || context.nearestFunction(node) !== hook) continue;

    const targets = variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"));
    const value = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
    if (targets.length !== 2 || targets[0].text !== valueName || value?.type !== "function_call") continue;
    if (context.resolveCallPath(context.getCallPath(value) ?? "") === "React.useState") names.add(targets[1].text);
  }

  return names;
}

function receivesListener(call: SyntaxNode | null | undefined, scope: CodeScope): boolean {
  if (call?.type !== "function_call") return false;
  const path = scope.context.resolveCallPath(scope.context.getCallPath(call) ?? "");
  return !path.startsWith("React.") && !RUNS_ONCE.has(globalPath(call.childForFieldName("name"), scope) ?? path);
}

// Whether a function is handed to something that calls it later, such as a signal or a store
function isListener(fn: FunctionInfo, hook: FunctionInfo, scope: CodeScope): boolean {
  if (fn.node.parent?.type === "arguments") return receivesListener(fn.node.parent.parent, scope);

  return Boolean(fn.name) && [...scope.context.walk(hook.node)].some((node) =>
    node.type === "identifier" && node.text === fn.name && node.parent?.type === "arguments" && receivesListener(node.parent.parent, scope));
}

function storesCopies(hook: FunctionInfo, valueName: string, scope: CodeScope): boolean {
  const { context } = scope;
  const setters = setterNames(hook, valueName, scope);
  if (setters.size === 0) return false;

  return [...context.walk(hook.node)].some((node) => {
    if (node.type !== "function_call" || !setters.has(context.getCallPath(node) ?? "")) return false;

    const next = context.callArguments(node)[0];
    const value = next && resolveValue(next, scope);
    if (value?.node.type !== "function_call" || !copiedArguments(value.node, value.scope)?.(0)) return false;

    for (let fn = context.nearestFunction(node); fn && fn !== hook; fn = context.nearestFunction(fn.node)) {
      if (isListener(fn, hook, scope)) return true;
    }
    return false;
  });
}

/**
 * Whether a hook hands out a new copy of its store on every change, itself or through a hook it returns the
 * result of. The copy is a new table even when the fields a component reads stay the same
 */
export function returnsStoreCopies(fn: CodeValue, hooks = 0): boolean {
  const hook = fn.scope.context.model.functionByNode.get(nodeKey(fn.node));
  if (!hook || hooks > MAX_HOOKS) return false;

  return returnedValues(fn.node, fn.scope.context).some((returned) => {
    if (!returned) return false;

    const written = unwrapExpression(returned);
    if (written.type === "identifier" && storesCopies(hook, written.text, fn.scope)) return true;

    const value = resolveValue(written, fn.scope);
    if (value?.node.type !== "function_call") return false;
    const path = value.scope.context.resolveCallPath(value.scope.context.getCallPath(value.node) ?? "");
    return /^use[A-Z]/.test(path) && calledFunctions(value.node, value.scope).some((inner) => returnsStoreCopies(inner, hooks + 1));
  });
}
