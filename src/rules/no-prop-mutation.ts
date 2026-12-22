import type { DiagnosticInput, FixPreview, RuleDefinition } from "../types";
import { variableListTargets } from "../ast/walk";
import { callNameNode } from "./helpers";
import { instanceProps, propsPath } from "./instance-props";
import { mightMutateParameters, mutatedParameterIndexesForCall, mutationOriginForExpression, onlyAssignsRefCurrent } from "./parameter-mutations";

function isRefCurrent(target: string): boolean {
  return /\.\s*current$/.test(target.trim());
}

function registerPreview(argument: string): FixPreview {
  return {
    kind: "pattern",
    before: `React.useEffect(function()
\ttable.insert(${argument}, instance)
end, { instance })`,
    after: `React.useEffect(function()
\treturn props.register(instance)
end, { instance })`,
    note: "register adds the value in the parent and returns a function that removes it, so unmounted children leave the list",
  };
}

export const noPropMutation: RuleDefinition = {
  id: "react-luau/no-prop-mutation",
  category: "State",
  severity: "error",
  description: "Component props should be treated as immutable inputs",

  guidance: {
    explanation: "The parent still uses this table. Changing it here does not rerender anything, and the parent sees the change without having made it",
    help: "Make a new local value instead, or give the parent a callback so it can change its own state",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];
    const instancePropsByComponent = new Map<number, Set<string>>();

    for (const node of context.walk()) {
      if (
        (node.type === "assignment_statement" && node.parent?.type !== "variable_declaration")
        || node.type === "update_statement"
      ) {
        const component = context.containingComponent(node);
        if (!component) continue;

        const propsName = component.parameters[0];
        if (!propsName) continue;

        for (const target of variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"))) {
          if (target.type !== "dot_index_expression" && target.type !== "bracket_index_expression") continue;
          const path = propsPath(context, target, component, propsName);
          if (!path?.length) continue;

          // A ref object passed in props is a mutable box the parent hands over to be written
          if (path.length >= 2 && path.at(-1) === "current") continue;

          let instances = instancePropsByComponent.get(component.node.id);
          if (!instances) {
            instances = instanceProps(context, component, propsName);
            instancePropsByComponent.set(component.node.id, instances);
          }

          // Setting properties on an Instance passed in props is imperative Roblox work, not a props change
          if (path.length >= 2 && instances.has(path[0])) continue;

          diagnostics.push({
            node: target,
            message: `This changes ${propsName}, which belong to the parent`,
          });
        }
        continue;
      }

      if (node.type !== "function_call" || !mightMutateParameters(context, node)) continue;
      const component = context.containingComponent(node);
      if (!component) continue;
      const propsName = component.parameters[0];
      if (!propsName) continue;

      const arguments_ = context.callArguments(node);
      const mutatedIndexes = mutatedParameterIndexesForCall(context, node, component);
      let mutatedArgument = null;
      for (const index of mutatedIndexes) {
        const argument = arguments_[index];
        if (!argument) continue;
        const origin = mutationOriginForExpression(context, argument, component);
        if (origin.kind !== "props" || origin.name !== propsName) continue;
        if (onlyAssignsRefCurrent(context, node, index, component)) continue;
        mutatedArgument = argument;
        break;
      }
      if (!mutatedArgument) continue;

      const path = context.resolveCallPath(context.getCallPath(node) ?? "") || "This call";
      const refValue = isRefCurrent(mutatedArgument.text);

      diagnostics.push({
        node: callNameNode(node),
        highlights: [mutatedArgument],
        message: `${path} changes a table that came from ${propsName}`,
        help: refValue
          ? "Give the parent a callback prop that registers the value and returns a function to unregister it, then call that function from the effect cleanup"
          : "Clone the table before changing it, or give the parent a callback so it can change its own state",
        ...(refValue ? { fixPreview: registerPreview(mutatedArgument.sourceText.trim()) } : {}),
      });
    }

    return diagnostics;
  },
};
