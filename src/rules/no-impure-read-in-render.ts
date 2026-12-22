import type { SyntaxNode } from "../syntax";
import type { FixPreview, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { isUnboundIdentifier } from "../ast/local-values";
import { hasRobloxReceiver, isHighFrequencyRobloxCall, knownYieldReason } from "../roblox-semantics";
import { callNameNode, stateBindingsFor } from "./helpers";
import { runsDuringRender } from "./render-side-effects";

const CLOCK_GLOBALS = new Set(["tick", "time", "elapsedTime"]);
const CLOCK_MEMBERS = new Set(["os.clock", "os.time", "os.date", "DateTime.now"]);

const LIVE_ENGINE_READS = new Set([
  "GetServerTimeNow",
  "GetMouseLocation",
  "GetMouseDelta",
  "IsKeyDown",
  "IsMouseButtonPressed",
  "GetKeysPressed",
  "GetMouseButtonsPressed",
  "IsGamepadButtonDown",
  "GetGamepadState",
  "GetFocusedTextBox",
  "GetGuiObjectsAtPosition",
]);

const INITIAL_VALUE_HOOKS = new Set(["React.useState", "React.useRef", "React.useBinding", "React.useReducer"]);

function impureRead(context: RuleContext, call: SyntaxNode): "clock" | "input" | "random" | null {
  const name = call.childForFieldName("name");
  const path = context.getCallPath(call) ?? "";
  const args = context.callArguments(call);

  if (!name) return null;

  if (CLOCK_GLOBALS.has(path)) return isUnboundIdentifier(context, name) ? "clock" : null;

  if (CLOCK_MEMBERS.has(path)) {
    const root = name.namedChildren[0];

    if (!root || !isUnboundIdentifier(context, root)) return null;
    // `os.time(table)` and `os.date(format, time)` convert a given time
    if (path === "os.time" && args.length > 0) return null;
    if (path === "os.date" && args.length > 1) return null;

    return "clock";
  }

  if (path === "math.random") {
    const root = name.namedChildren[0];
    return root && isUnboundIdentifier(context, root) ? "random" : null;
  }

  const member = path.match(/:([A-Za-z_][A-Za-z0-9_]*)$/)?.[1];

  if (member === "GenerateGUID" && hasRobloxReceiver(path, call, context)) return "random";
  if (!member || !LIVE_ENGINE_READS.has(member) || !hasRobloxReceiver(path, call, context)) return null;

  return member === "GetServerTimeNow" ? "clock" : "input";
}

function isInitialValue(context: RuleContext, call: SyntaxNode, component: FunctionInfo): boolean {
  for (let current = call.parent; current && current.id !== component.node.id; current = current.parent) {
    if (current.type !== "arguments" || current.parent?.type !== "function_call") continue;

    if (INITIAL_VALUE_HOOKS.has(context.resolveCallPath(context.getCallPath(current.parent) ?? ""))) return true;
  }

  return false;
}

function isWaitingLoop(context: RuleContext, loop: SyntaxNode): boolean {
  return [...context.walk(loop)].some((node) =>
    node.type === "function_call" &&
    knownYieldReason(context.resolveCallPath(context.getCallPath(node) ?? ""), node, context) !== null,
  );
}

const tickingCache = new WeakMap<FunctionInfo, boolean>();

// A component that sets its own state every frame or in a waiting loop already
// rerenders on a clock, so reading the time during render stays current
function rerendersOnClock(context: RuleContext, component: FunctionInfo): boolean {
  const cached = tickingCache.get(component);

  if (cached !== undefined) return cached;

  const setters = new Set(stateBindingsFor(context, component).map((binding) => binding.setterName));
  let result = false;

  for (const node of setters.size > 0 && component.body ? context.walk(component.body) : []) {
    if (node.type !== "function_call" || !setters.has(context.getCallPath(node) ?? "")) continue;

    for (let current = node.parent; current && current.id !== component.node.id; current = current.parent) {
      const loop = (current.type === "while_statement" || current.type === "repeat_statement") && isWaitingLoop(context, current);
      const call = current.type === "arguments" ? current.parent : null;
      const perFrame = call?.type === "function_call" && isHighFrequencyRobloxCall(call, context);

      if (loop || perFrame) {
        result = true;
        break;
      }
    }

    if (result) break;
  }

  tickingCache.set(component, result);

  return result;
}

const RANDOM_PRESENTATION = {
  explanation: "Any prop or state change rerenders the component, and each render picks again",
  help: "Pick the value once with React.useState(function() ... end), or in the event that needs a new one",
  fixPreview: {
    kind: "pattern" as const,
    before: "local tilt = math.random(-5, 5)",
    after: `local tilt = React.useState(function()
\treturn math.random(-5, 5)
end)`,
    note: "React only runs the function on the first render, so tilt stays the same after that",
  },
};

const CLOCK_PREVIEW: FixPreview = {
  kind: "pattern",
  before: "local timeLeft = props.endTime - os.clock()",
  after: `local timeLeft, setTimeLeft = React.useState(0)

React.useEffect(function()
\tlocal thread = task.spawn(function()
\t\twhile true do
\t\t\tsetTimeLeft(props.endTime - os.clock())
\t\t\ttask.wait(1)
\t\tend
\tend)

\treturn function()
\t\ttask.cancel(thread)
\tend
end, { props.endTime })`,
  note: "The value now updates every second instead of only when something else rerenders",
};

export const noImpureReadInRender: RuleDefinition = {
  id: "react-luau/no-impure-read-in-render",
  category: "Render",
  severity: "warning",
  description: "Render must not read the clock, live input or random values directly",

  guidance: {
    explanation: "React only renders again when props, state or context change. Until then this value is out of date, and it jumps when something unrelated rerenders",
    help: "Read it in the event handler or effect that needs it and keep it in state, or drive a binding from it every frame",
  },

  run(context) {
    const diagnostics = [];

    for (const call of context.findCalls()) {
      const component = context.containingComponent(call);
      const phase = component && runsDuringRender(call, component, context);

      if (!phase) continue;

      const kind = impureRead(context, call);

      if (!kind || isInitialValue(context, call, component) || rerendersOnClock(context, component)) continue;
      // A memoized random value stays the same until its dependencies change
      if (kind === "random" && phase === "useMemo") continue;

      const path = context.getCallPath(call) ?? "";
      const where = phase === "useMemo" ? "inside a useMemo callback, which runs during render" : "during render";

      diagnostics.push({
        node: callNameNode(call),
        ...(kind === "random" ? RANDOM_PRESENTATION : {}),
        ...(kind === "clock" ? { fixPreview: CLOCK_PREVIEW } : {}),
        message: kind === "random"
          ? `${path} picks a new value on every render, so the result changes whenever anything rerenders`
          : kind === "clock"
          ? `${path} reads the current time ${where}, so the value only updates when something else rerenders`
          : `${path} reads live input ${where}, so the value only updates when something else rerenders`,
      });
    }

    return diagnostics;
  },
};
