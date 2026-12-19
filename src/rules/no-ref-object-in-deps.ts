import { reactApiPath, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, RuleContext, RuleDefinition } from "../types";
import { resolveDependencyTable } from "./dependency-tables";
import { dependencyExpressions } from "./helpers";

// useCallback reads ref.current when it is called, so only hooks that read it up front can go stale
const HOOKS = new Set(["React.useEffect", "React.useLayoutEffect", "React.useMemo"]);

function isFunctionNode(node: SyntaxNode): boolean {
  return node.type === "function_definition" || node.type === "function_declaration";
}

function isRefObject(context: RuleContext, node: SyntaxNode, owner: SyntaxNode): boolean {
  const resolved = resolveLocalValue(context, node);
  if (!resolved || resolved.returnIndex !== 0 || resolved.value.type !== "function_call") return false;

  return reactApiPath(context, resolved.value) === "React.useRef" && context.nearestFunction(resolved.value)?.node === owner;
}

// Reads inside nested functions run later and see the current value then
function readsCurrentUpFront(callback: SyntaxNode, name: string): boolean {
  const pending = [...callback.namedChildren];

  while (pending.length > 0) {
    const node = pending.pop()!;
    if (isFunctionNode(node)) continue;

    if (
      node.type === "dot_index_expression" &&
      node.namedChildren[0]?.type === "identifier" &&
      node.namedChildren[0].text === name &&
      node.childForFieldName("field")?.text === "current"
    )
      return true;

    pending.push(...node.namedChildren);
  }

  return false;
}

export const noRefObjectInDeps: RuleDefinition = {
  id: "react-luau/no-ref-object-in-deps",
  category: "Hooks",
  severity: "suggestion",
  description: "A ref object is the same table on every render, so listing it never makes a hook run again",

  guidance: {
    explanation:
      "useRef returns one table for the component's whole life. A hook that lists it and reads ref.current right away keeps what ref.current held the first time, even after the ref points to a different instance",
    help: "Keep the instance in state with a callback ref and list that state, or list the value that decides which instance renders. If the hook only needs to run once, remove the ref from the list",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      const path = reactApiPath(context, call) ?? "";
      if (!HOOKS.has(path)) continue;

      const owner = context.nearestFunction(call);
      if (!owner || (!owner.isComponent && !owner.isHook)) continue;

      const [callbackArgument, depsArgument] = context.callArguments(call);
      const callback = callbackArgument && unwrapExpression(callbackArgument);
      const deps = resolveDependencyTable(context, depsArgument);
      if (callback?.type !== "function_definition" || !deps) continue;

      const entries = dependencyExpressions(deps).map(unwrapExpression);
      const refs = entries.filter((entry) => entry.type === "identifier" && isRefObject(context, entry, owner.node));
      const onlyRefs = refs.length === entries.length;
      const hook = path.replace("React.", "");

      for (const ref of refs) {
        const name = ref.text;
        if (!readsCurrentUpFront(callback, name)) continue;

        const consequence = hook === "useMemo"
          ? `this memo keeps what ${name}.current held during its first render, which is nil for a ref that is not attached yet`
          : `this ${hook} does not run again when ${name}.current changes and keeps what it read the first time`;

        diagnostics.push({
          node: ref,
          message: `${name} is a ref object, which never changes, so ${consequence}`,
          explanation: onlyRefs
            ? `The list only has refs, so ${hook} runs once as if the list were empty`
            : undefined,
          help: `Keep the instance in state with a callback ref and list that state, or list the value that decides which instance renders. If ${hook} only needs to run once, remove ${name} from the list`,
        });
      }
    }

    return diagnostics;
  },
};
