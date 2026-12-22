import { reactApiPath, resolveLocalFunction } from "../ast/local-values";
import type { RuleDefinition } from "../types";
import { callNameNode } from "./helpers";

export const useMemoMustReturn: RuleDefinition = {
  id: "react-luau/usememo-must-return",
  category: "Hooks",
  severity: "warning",
  description: "Memo calculations must return their computed value",

  guidance: {
    explanation: "useMemo gives back whatever its callback returns. This callback returns nothing, so the result is always nil",
    help: "Return the value from the callback. If there is nothing to return, use an effect instead",
  },

  run(context) {
    return context.findCalls().flatMap((call) => {
      if (reactApiPath(context, call) !== "React.useMemo") return [];

      const argument = context.callArguments(call)[0];
      const callback = argument && resolveLocalFunction(context, argument);

      if (!callback?.body) return [];

      const returnsValue = [...context.walk(callback.body)].some(
        (node) =>
          node.type === "return_statement" &&
          context.nearestFunction(node) === callback &&
          node.namedChildren.some(
            (child) =>
              child.type === "expression_list" &&
              child.namedChildren.length > 0,
          ),
      );

      if (returnsValue) return [];

      return [
        {
          node: callNameNode(call),
          message: "This useMemo callback returns no value",
        },
      ];
    });
  },
};
