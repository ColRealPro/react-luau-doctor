import type { RuleDefinition } from "../types";
import { callNameNode } from "./helpers";
import { runsDuringRender } from "./render-side-effects";

export const noCreateRootInRender: RuleDefinition = {
  id: "react-luau/no-create-root-in-render",
  category: "Render",
  severity: "error",
  description: "Do not create ReactRoblox roots during component render.",
  run(context) {
    const diagnostics = [];

    for (const call of context.findCalls()) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");
      if (path !== "ReactRoblox.createRoot") continue;
      const owner = context.containingComponent(call);
      if (!owner || !runsDuringRender(call, owner, context)) continue;
      diagnostics.push({
        node: callNameNode(call),
        message: "ReactRoblox.createRoot() is called during component render.",
        help: "Own top-level roots outside component render. When a component intentionally creates a separate root, create it in an effect and unmount that exact root in cleanup.",
      });
    }

    return diagnostics;
  },
};
