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
    note: "props.register returns the function that removes the value",
  };
}

export const noPropMutation: RuleDefinition = {
  id: "react-luau/no-prop-mutation",
  category: "State",
  severity: "error",
  description: "Component props should be treated as immutable inputs",

  guidance: {
    explanation: "Props are the parent's data. React does not notice a change made here, so the UI does not update, and every other component that uses the same table now has the changed data too",
    help: "Put the new value in a local instead, and clone a table before you change it. To change the parent's data, call a function from the parent that updates its own state",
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

          // A ref passed in props is a mutable box the parent hands over, and what it holds is not props either
          if (path.indexOf("current") >= 1) continue;

          let instances = instancePropsByComponent.get(component.node.id);
          if (!instances) {
            instances = instanceProps(context, component, propsName);
            instancePropsByComponent.set(component.node.id, instances);
          }

          // Setting properties on an Instance passed in props is imperative Roblox work, not a props change
          if (path.length >= 2 && instances.has(path[0])) continue;

          // Only a type can tell `props.humanoid.WalkSpeed` on an Instance from the same field on a table
          const mayBeInstance = path.length >= 2 && /^[A-Z]/.test(path.at(-1)!) && target.type === "dot_index_expression";
          const owner = mayBeInstance ? target.namedChildren[0]!.sourceText : "";

          diagnostics.push({
            node: target,
            message: `This changes ${propsName}, which belong to the parent`,
            ...(mayBeInstance ? {
              severity: "warning" as const,
              help: `Clone ${owner} before you change it. If it is an Instance, give the prop its type, such as ${path[0]}: Frame, and Doctor allows this`,
            } : {}),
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
          ? "Give the parent a callback that adds the value and returns a function to remove it. Return that function from the effect"
          : "Clone the table before changing it",
        ...(refValue ? { fixPreview: registerPreview(mutatedArgument.sourceText.trim()) } : {}),
      });
    }

    return diagnostics;
  },
};
