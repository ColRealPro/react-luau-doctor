import type { RuleDefinition } from "../types";
import { callNameNode } from "./helpers";
import { runsDuringRender } from "./render-side-effects";

export const noCreateRootInRender: RuleDefinition = {
  id: "react-luau/no-create-root-in-render",
  category: "Render",
  severity: "error",
  description: "Do not create ReactRoblox roots during component render",

  guidance: {
    explanation: "Every render creates another React root, and React never unmounts the earlier ones. Their UI and connections stay alive, so they pile up",
    help: "Create the root once, outside the component",
  },

  run(context) {
    const diagnostics = [];

    for (const call of context.findCalls()) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");
      if (path !== "ReactRoblox.createRoot") continue;
      const owner = context.containingComponent(call);
      if (!owner || !runsDuringRender(call, owner, context)) continue;
      diagnostics.push({
        node: callNameNode(call),
        message: "ReactRoblox.createRoot() is called during render",
      });
    }

    return diagnostics;
  },
};
