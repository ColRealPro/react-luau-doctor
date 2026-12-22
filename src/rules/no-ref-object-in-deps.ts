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
    explanation: "Replacing ref.current leaves the ref table itself unchanged. React sees the same dependency as before, so the hook stays connected to the old Instance",
    help: "Keep the Instance in state by passing the setter as the ref, and list that state instead",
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

        diagnostics.push({
          node: ref,
          message: `${name} is a ref, so listing it never runs this ${hook} again`,
          explanation: onlyRefs
            ? `The table only has refs, so ${hook} runs once as if it were empty`
            : undefined,
          help: `Store the Instance in state by passing the setter as the ref, and list that state. If ${hook} should only run once, remove ${name}`,
        });
      }
    }

    return diagnostics;
  },
};
