import { resolveLocalFunction, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { rootIdentifier, sameNode } from "../ast/walk";
import { normalizeRequireTarget, resolveModuleReference } from "../module-resolution";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { isBooleanExpression } from "./forwarding-effects";
import { declarationNames, dependencyExpressions, functionInfoForNode, isEffectPath, stateBindingsFor } from "./helpers";
import { handlerKey } from "./no-setter-as-event-handler";

// Pixel measurements that change every frame while an ancestor UIScale or size tween animates
const MEASUREMENTS = new Set(["AbsoluteSize", "AbsolutePosition", "AbsoluteContentSize", "AbsoluteCanvasSize", "TextBounds"]);

const TASK_CALLS = new Set(["task.spawn", "task.delay", "task.defer", "spawn", "delay", "coroutine.wrap", "coroutine.create"]);
const FRAME_EVENTS = /(?:^|\.)(?:RenderStepped|Heartbeat|Stepped|PreRender|PreAnimation|PreSimulation|PostSimulation):Connect$/;
const YIELDS = new Set(["task.wait", "wait"]);
const ARITHMETIC = new Set(["+", "-", "*", "/", "//", "%", "^", "or"]);

function stringLiteral(node: SyntaxNode | undefined): string | null {
  return node?.text.trim().match(/^["']([^"']+)["']$/)?.[1] ?? null;
}

function handlerFunction(context: RuleContext, value: SyntaxNode | null | undefined): FunctionInfo | null {
  if (!value) return null;
  const node = unwrapExpression(value);
  return node.type === "function_definition" ? functionInfoForNode(context, node) : resolveLocalFunction(context, node);
}

// Functions that run when a measurement of an instance changes
function measurementHandlers(context: RuleContext, owner: FunctionInfo): Array<{ fn: FunctionInfo; property: string }> {
  const handlers: Array<{ fn: FunctionInfo; property: string }> = [];

  for (const node of context.walk(owner.body!)) {
    if (node.type === "field") {
      const key = handlerKey(context, node);
      const fn = key?.kind === "Change" && MEASUREMENTS.has(key.member) ? handlerFunction(context, node.childForFieldName("value")) : null;
      if (fn) handlers.push({ fn, property: key!.member });
      continue;
    }

    if (node.type !== "function_call" || !/:GetPropertyChangedSignal$/.test(context.getCallPath(node) ?? "")) continue;

    const property = stringLiteral(context.callArguments(node)[0]);
    if (!property || !MEASUREMENTS.has(property)) continue;

    const method = node.parent;
    const connect = method?.parent;

    if (method?.type !== "method_index_expression" || connect?.type !== "function_call" || !sameNode(connect.childForFieldName("name"), method)) continue;
    if (!/^(?:Connect|Once)$/.test(method.childForFieldName("method")?.text ?? "")) continue;

    const fn = handlerFunction(context, context.callArguments(connect)[0]);
    if (fn) handlers.push({ fn, property });
  }

  return handlers;
}

// State values the owner sets from measurement handlers, keyed to the measured property
function measuredStates(context: RuleContext, owner: FunctionInfo): Map<string, string> {
  const result = new Map<string, string>();
  const bindings = new Map(stateBindingsFor(context, owner).map((binding) => [binding.setterName, binding.valueName]));

  if (bindings.size === 0) return result;

  for (const { fn, property } of measurementHandlers(context, owner)) {
    for (const node of context.walk(fn.node)) {
      if (node.type !== "function_call") continue;

      const value = bindings.get(context.getCallPath(node) ?? "");
      const argument = context.callArguments(node)[0];

      // A flag such as `bounds.X > width` only changes when it crosses the threshold
      if (value && argument && !isBooleanExpression(argument) && unwrapExpression(argument).type !== "function_definition")
        result.set(value, property);
    }
  }

  return result;
}

function returnedNames(context: RuleContext, hook: FunctionInfo): Set<string> {
  const names = new Set<string>();

  for (const node of context.walk(hook.body!)) {
    if (node.type !== "return_statement" || context.nearestFunction(node) !== hook) continue;
    const value = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
    if (value?.type === "identifier") names.add(value.text);
  }

  return names;
}

function isFalsyLiteral(node: SyntaxNode | undefined): boolean {
  return !node || node.type === "nil" || node.type === "false";
}

function isTruthyLiteral(node: SyntaxNode | undefined): boolean {
  return Boolean(node && ["true", "number", "string", "table_constructor"].includes(node.type));
}

// The measured property a hook call mirrors in state, from the hook in this file or its module summary
function hookMeasurement(context: RuleContext, call: SyntaxNode, localHooks: Map<FunctionInfo, string | null>): string | null {
  const callee = call.childForFieldName("name");
  if (callee?.type !== "identifier") return null;

  const resolved = resolveLocalValue(context, callee);
  if (!resolved || resolved.returnIndex !== 0) return null;

  const local = context.model.functionByNode.get(resolved.value.id);

  if (local) {
    if (!local.isHook || !local.body) return null;
    if (!localHooks.has(local)) {
      localHooks.set(local, null);
      const states = measuredStates(context, local);
      const returned = [...returnedNames(context, local)].find((name) => states.has(name));
      localHooks.set(local, returned ? states.get(returned)! : null);
    }
    return localHooks.get(local) ?? null;
  }

  if (context.getCallPath(resolved.value) !== "require") return null;

  const target = context.callArguments(resolved.value)[0];
  const summary = target && resolveModuleReference(normalizeRequireTarget(target.text, context), context.project.bindingCandidateHooks);
  if (!summary || summary.sourceKind !== "instance-property") return null;

  const args = context.callArguments(call);
  const property =
    summary.observedPropertyName ??
    (summary.observedPropertyParameterIndex === undefined ? null : stringLiteral(args[summary.observedPropertyParameterIndex]));

  if (!property || !MEASUREMENTS.has(property)) return null;

  if (summary.bindingModeParameterIndex !== undefined) {
    const mode = args[summary.bindingModeParameterIndex];
    const returnsState = summary.bindingWhenTruthy ? isFalsyLiteral(mode) : isTruthyLiteral(mode);
    if (!returnsState) return null;
  }

  return property;
}

// `measured or fallback`, `measured.X - padding` and similar values that change whenever the measurement does
function followsMeasurement(node: SyntaxNode, measured: Map<string, string>): string | null {
  const value = unwrapExpression(node);

  if (value.type === "identifier") return measured.get(value.text) ?? null;
  if (value.type === "dot_index_expression") return followsMeasurement(value.childForFieldName("table") ?? value, measured);

  if (value.type === "unary_expression" && value.children.some((child) => child.type === "-"))
    return followsMeasurement(value.namedChildren[0] ?? value, measured);

  if (value.type !== "binary_expression" || !value.children.some((child) => ARITHMETIC.has(child.type))) return null;

  const left = value.childForFieldName("left");
  const right = value.childForFieldName("right");

  return (left && followsMeasurement(left, measured)) ?? (right && !value.children.some((child) => child.type === "or") ? followsMeasurement(right, measured) : null);
}

function measuredValues(context: RuleContext, owner: FunctionInfo): Map<string, string> {
  const measured = measuredStates(context, owner);
  const localHooks = new Map<FunctionInfo, string | null>();

  for (const statement of owner.body!.namedChildren) {
    if (statement.type !== "variable_declaration") continue;

    const names = declarationNames(statement);
    const values = statement.namedChildren[0]?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
    if (names.length !== 1 || values.length !== 1) continue;

    let value = unwrapExpression(values[0]);
    if (value.type === "binary_expression" && value.children.some((child) => child.type === "or"))
      value = unwrapExpression(value.childForFieldName("left") ?? value);

    const property = value.type === "function_call" ? hookMeasurement(context, value, localHooks) : followsMeasurement(values[0], measured);

    if (property) measured.set(names[0], property);
    else measured.delete(names[0]);
  }

  return measured;
}

function ownNodes(context: RuleContext, fn: FunctionInfo): SyntaxNode[] {
  return [...context.walk(fn.body!)].filter((node) => context.nearestFunction(node) === fn);
}

function returnsCleanup(context: RuleContext, effect: FunctionInfo): boolean {
  return ownNodes(context, effect).some((node) => {
    if (node.type !== "return_statement") return false;
    const value = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];
    return Boolean(value && (value.type === "function_definition" || value.type === "identifier"));
  });
}

function yields(context: RuleContext, node: SyntaxNode): boolean {
  return [...context.walk(node)].some((child) => {
    if (child.type !== "function_call") return false;
    const path = context.getCallPath(child) ?? "";
    return YIELDS.has(path) || /:Wait$/.test(path);
  });
}

// A frame callback that keeps adding to a value the effect owns, such as elapsed time
function accumulates(context: RuleContext, effect: FunctionInfo, callback: SyntaxNode): boolean {
  const owned = new Set(ownNodes(context, effect).flatMap((node) => (node.type === "variable_declaration" ? declarationNames(node) : [])));

  return [...context.walk(callback)].some((node) => {
    if (node.type !== "assignment_statement" && node.type !== "update_statement") return false;
    if (node.parent?.type === "variable_declaration") return false;
    const target = node.namedChildren.find((child) => child.type === "variable_list")?.namedChildren[0] ?? node.namedChildren[0];
    return target?.type === "identifier" && owned.has(target.text);
  });
}

// Tweening to the measured size has to start again when the size changes, or it ends in the wrong place
function tweensToMeasurement(context: RuleContext, effect: FunctionInfo, measured: Set<string>): boolean {
  const names = new Set(measured);
  const mentions = (node: SyntaxNode) => [...context.walk(node)].some((child) => child.type === "identifier" && names.has(child.text));

  for (const node of ownNodes(context, effect)) {
    if (node.type === "variable_declaration") {
      if (mentions(node)) declarationNames(node).forEach((name) => names.add(name));
      continue;
    }
    if (node.type !== "function_call" || !/:Create$/.test(context.getCallPath(node) ?? "")) continue;
    const goal = context.callArguments(node)[2];
    if (goal && mentions(goal)) return true;
  }

  return false;
}

// Work the effect starts that loses its progress when the effect restarts
function startedAnimation(context: RuleContext, effect: FunctionInfo, measured: Set<string>): string | null {
  for (const node of context.walk(effect.body!)) {
    if ((node.type === "while_statement" || node.type === "repeat_statement") && yields(context, node)) return "loop";
    if (node.type !== "function_call") continue;

    const path = context.getCallPath(node) ?? "";
    const args = context.callArguments(node);
    const task = args.find((argument) => argument.type === "function_definition");

    if (/:Play$/.test(path) && !tweensToMeasurement(context, effect, measured)) return "tween";
    if (path === "task.delay" || path === "delay") {
      if (args[0] && !/^0*(?:\.0*)?$/.test(args[0].text.trim())) return "timer";
    }
    if (TASK_CALLS.has(path) && task && yields(context, task)) return "task";
    if (FRAME_EVENTS.test(path) && task && accumulates(context, effect, task)) return "frame loop";
  }

  return null;
}

export const noLayoutMeasurementRestartingEffect: RuleDefinition = {
  id: "react-luau/no-layout-measurement-restarting-effect",
  category: "Effects",
  severity: "suggestion",
  description: "Effects that run an animation should not restart whenever a layout measurement changes",

  guidance: {
    explanation:
      "React stops this effect and starts it again each time the measured size changes. While a parent is resized or animated that happens every frame, so the animation keeps going back to the start and never finishes",
    help: "Keep the measurement in a ref and read it inside the loop. The loop then uses the newest size without restarting",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];
    const measuredByOwner = new Map<FunctionInfo, Map<string, string>>();

    for (const call of context.findCalls()) {
      if (!isEffectPath(context.resolveCallPath(context.getCallPath(call) ?? ""))) continue;

      const owner = context.nearestFunction(call);
      if (!owner?.body || !(owner.isComponent || owner.isHook)) continue;

      const [callbackNode, rawDeps] = context.callArguments(call);
      const deps = rawDeps && unwrapExpression(rawDeps);
      const effect = functionInfoForNode(context, callbackNode?.type === "function_definition" ? callbackNode : null);
      if (!effect?.body || deps?.type !== "table_constructor") continue;

      if (!measuredByOwner.has(owner)) measuredByOwner.set(owner, measuredValues(context, owner));
      const measured = measuredByOwner.get(owner)!;
      if (measured.size === 0) continue;

      const measuredDeps = dependencyExpressions(deps).filter((dependency) => {
        const root = rootIdentifier(dependency.text);
        return root !== null && measured.has(root) && (dependency.type === "identifier" || dependency.type === "dot_index_expression");
      });

      if (measuredDeps.length === 0 || !returnsCleanup(context, effect)) continue;

      const animation = startedAnimation(context, effect, new Set(measuredDeps.map((dependency) => rootIdentifier(dependency.text)!)));
      if (!animation) continue;

      const names = [...new Set(measuredDeps.map((dependency) => dependency.sourceText))];
      const properties = [...new Set(measuredDeps.map((dependency) => measured.get(rootIdentifier(dependency.text)!)!))];
      const nameText = names.join(" and ");
      const verb = names.length === 1 ? "changes" : "change";

      diagnostics.push({
        node: measuredDeps[0],
        highlights: measuredDeps.slice(1),
        message: `This effect restarts its ${animation} whenever ${nameText} ${verb}`,
        summary: `A resize restarts this ${animation}`,
        explanation: `React stops this effect and starts it again each time ${properties.join(" or ")} changes. While a parent is resized or animated that happens every frame, so the ${animation} keeps going back to the start and never finishes`,
        help: `Keep ${nameText} in a ref and read the ref inside the ${animation}, so it uses the newest size without restarting`,
      });
    }

    return diagnostics;
  },
};
