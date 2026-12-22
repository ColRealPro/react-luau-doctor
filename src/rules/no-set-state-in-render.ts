import type { RuleDefinition } from "../types";
import { reactApiPath, resolveLocalValue } from "../ast/local-values";

import { callNameNode, isUnconditionallyExecutedInFunction } from "./helpers";

export const noSetStateInRender: RuleDefinition = {
  id: "react-luau/no-set-state-in-render",
  category: "Render",
  severity: "warning",

  description:
    "Do not call a component's state setter unconditionally during render",

  guidance: {
    explanation: "Setting state starts another render, which sets the state again, so the component can loop until React stops it with an error",
    help: "Calculate the value during render instead of storing it. If something the player does causes the change, set the state in that event's handler",
  },

  run(context) {
    const diagnostics = [];

    for (const call of context.findCalls()) {
      const component = context.nearestFunction(call);

      if (!component || (!component.isComponent && !component.isHook)) continue;

      const name = call.childForFieldName("name");
      const setter = name && resolveLocalValue(context, name);

      if (
        !setter ||
        setter.returnIndex !== 1 ||
        reactApiPath(context, setter.value) !== "React.useState" ||
        context.nearestFunction(setter.value) !== component ||
        !isUnconditionallyExecutedInFunction(context, call, component)
      )
        continue;

      diagnostics.push({
        node: callNameNode(call),
        message: `${name!.text}() is called unconditionally during ${component.isHook ? "hook" : "component"} render`,
        summary: `${name!.text} runs during render and can loop`,
      });
    }

    return diagnostics;
  },
};
