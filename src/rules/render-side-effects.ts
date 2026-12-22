import { isService } from "../ast/called-code";
import type { SyntaxNode } from "../syntax";
import { variableListTargets } from "../ast/walk";

import type {
  CallStep,
  FixPreview,
  FunctionInfo,
  RuleContext,
  RuleDefinition,
  SourceEffectModuleSummary,
  SourceEffectStep,
} from "../types";

import {
  normalizeRequireTarget,
  resolveModuleReference,
} from "../module-resolution";

import { hasRobloxReceiver, knownYieldReason } from "../roblox-semantics";
import { isUnboundIdentifier } from "../ast/local-values";
import { callNameNode, lineIndent } from "./helpers";

import {
  type ReachedCall,
  calledLocalName,
  callsReachedThrough,
  callPathTo,
  reachedMessage,
  executingFunction,
  innermostCalls,
  reportedCallNode,
} from "./local-calls";

interface SourceBinding<T> {
  declaration: SyntaxNode;
  value: T | null;
}

type SourceBindings<T> = Map<string, SourceBinding<T>[]>;

interface EffectInstance {
  summary: SourceEffectModuleSummary;
  persistent: boolean;
}

function declarationParts(node: SyntaxNode): {
  names: string[];
  expressions: SyntaxNode[];
} {
  if (node.type !== "variable_declaration")
    return { names: [], expressions: [] };

  const assignment = node.namedChildren.find(
    (child) => child.type === "assignment_statement",
  );

  const variables =
    assignment?.namedChildren.find((child) => child.type === "variable_list") ??
    node.namedChildren.find((child) => child.type === "variable_list");

  const expressions = assignment?.namedChildren.find(
    (child) => child.type === "expression_list",
  );

  return {
    names: variableListTargets(variables)
      .filter((child) => child.type === "identifier")
      .map((child) => child.text),

    expressions: expressions?.namedChildren ?? [],
  };
}

function assignmentParts(node: SyntaxNode): {
  names: string[];
  expressions: SyntaxNode[];
} {
  if (
    node.type !== "assignment_statement" ||
    node.parent?.type === "variable_declaration"
  )
    return { names: [], expressions: [] };

  const variables = node.namedChildren.find(
    (child) => child.type === "variable_list",
  );

  const expressions = node.namedChildren.find(
    (child) => child.type === "expression_list",
  );

  return {
    names:
      variables?.namedChildren
        .filter((child) => child.type === "identifier")
        .map((child) => child.text) ?? [],

    expressions: expressions?.namedChildren ?? [],
  };
}

function bindingParts(node: SyntaxNode): {
  names: string[];
  expressions: SyntaxNode[];
} {
  return node.type === "variable_declaration"
    ? declarationParts(node)
    : assignmentParts(node);
}

function addSourceBinding<T>(
  bindings: SourceBindings<T>,
  name: string,
  declaration: SyntaxNode,
  value: T | null,
): void {
  const existing = bindings.get(name) ?? [];
  existing.push({ declaration, value });
  bindings.set(name, existing);
}

function nearestScopeContainer(
  node: SyntaxNode,
  context: RuleContext,
): SyntaxNode {
  const owner = context.nearestFunction(node);
  let current = node.parent;

  while (current) {
    if (current.type === "block") return current;

    if (owner && current.id === owner.node.id) return owner.body ?? owner.node;

    current = current.parent;
  }

  return context.root;
}

function declarationVisibleAt(
  declaration: SyntaxNode,
  node: SyntaxNode,
  context: RuleContext,
): boolean {
  if (declaration.startIndex >= node.startIndex) return false;

  const container = nearestScopeContainer(declaration, context);

  return (
    node.startIndex >= container.startIndex &&
    node.endIndex <= container.endIndex
  );
}

function functionParameterNames(node: SyntaxNode): Set<string> {
  const result = new Set<string>();

  const parameters =
    node.childForFieldName("parameters") ??
    node.namedChildren.find((child) => child.type === "parameters");

  for (const parameter of parameters?.namedChildren ?? []) {
    if (parameter.type === "identifier") result.add(parameter.text);

    for (const child of parameter.namedChildren) {
      if (child.type === "identifier") result.add(child.text);
    }
  }

  return result;
}

function loopBindsName(node: SyntaxNode, name: string): boolean {
  if (node.type !== "for_statement") return false;

  const header = node.text.split(/\bdo\b/s, 1)[0] ?? "";
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  return new RegExp(
    `^\\s*for\\s+(?:${escaped}\\s*=|[^\\n]*\\b${escaped}\\b[^\\n]*\\bin\\b)`,
    "s",
  ).test(header);
}

function bindingShadowedAfterDeclaration(
  declaration: SyntaxNode,
  node: SyntaxNode,
  name: string,
): boolean {
  let current = node.parent;

  while (current) {
    // Once we reach a scope that already contains the source binding, binders
    // outside that scope cannot shadow the binding at this use site.
    if (
      declaration.startIndex >= current.startIndex &&
      declaration.endIndex <= current.endIndex
    )
      return false;

    if (
      (current.type === "function_definition" ||
        current.type === "function_declaration") &&
      functionParameterNames(current).has(name)
    )
      return true;

    if (loopBindsName(current, name)) return true;

    current = current.parent;
  }

  return false;
}

function resolveSourceBinding<T>(
  bindings: SourceBindings<T>,
  name: string,
  node: SyntaxNode,
  context: RuleContext,
): T | null {
  const candidates = bindings.get(name);

  if (!candidates) return null;

  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index];

    if (!declarationVisibleAt(candidate.declaration, node, context)) continue;

    if (bindingShadowedAfterDeclaration(candidate.declaration, node, name))
      return null;

    return candidate.value;
  }

  return null;
}

function sourceEffectImports(
  context: RuleContext,
): SourceBindings<SourceEffectModuleSummary> {
  const result: SourceBindings<SourceEffectModuleSummary> = new Map();

  for (const node of context.walk(context.root)) {
    if (
      node.type !== "variable_declaration" &&
      node.type !== "assignment_statement"
    )
      continue;

    if (
      node.type === "assignment_statement" &&
      node.parent?.type === "variable_declaration"
    )
      continue;

    const { names, expressions } = bindingParts(node);

    for (let index = 0; index < names.length; index += 1) {
      const expression = expressions[index] ?? expressions[0];

      const requireMatch =
        expression?.type === "function_call"
          ? expression.text.match(/^\s*require\s*\((.*?)\)\s*$/s)
          : null;

      const summary = requireMatch
        ? resolveModuleReference(
            normalizeRequireTarget(requireMatch[1], context),
            context.project.sourceEffects,
          )
        : null;

      addSourceBinding(result, names[index], node, summary);
    }
  }

  return result;
}

function factorySummaryFromCall(
  call: SyntaxNode,
  context: RuleContext,
  imports: SourceBindings<SourceEffectModuleSummary>,
): SourceEffectModuleSummary | null {
  const path = context.getCallPath(call)?.replace(/\s+/g, "") ?? "";

  const match = path.match(
    /^([A-Za-z_][A-Za-z0-9_]*)[.:]([A-Za-z_][A-Za-z0-9_]*)$/,
  );

  if (!match) return null;

  const summary = resolveSourceBinding(imports, match[1], call, context);

  if (!summary?.instanceFactories.has(match[2])) return null;

  return summary;
}

function returnedFactorySummary(
  callback: SyntaxNode,
  context: RuleContext,
  imports: SourceBindings<SourceEffectModuleSummary>,
): SourceEffectModuleSummary | null {
  for (const node of context.walk(callback)) {
    if (
      node !== callback &&
      (node.type === "function_definition" ||
        node.type === "function_declaration")
    )
      continue;

    if (node.type !== "return_statement") continue;

    const expressions = node.namedChildren.find(
      (child) => child.type === "expression_list",
    );

    const value = expressions?.namedChildren[0];

    if (value?.type === "function_call")
      return factorySummaryFromCall(value, context, imports);
  }

  return null;
}

function sourceEffectInstances(
  context: RuleContext,
  imports: SourceBindings<SourceEffectModuleSummary>,
): SourceBindings<EffectInstance> {
  const result: SourceBindings<EffectInstance> = new Map();

  for (const node of context.walk(context.root)) {
    if (
      node.type !== "variable_declaration" &&
      node.type !== "assignment_statement"
    )
      continue;

    if (
      node.type === "assignment_statement" &&
      node.parent?.type === "variable_declaration"
    )
      continue;

    const { names, expressions } = bindingParts(node);

    for (let index = 0; index < names.length; index += 1) {
      const expression = expressions[index] ?? expressions[0];
      let instance: EffectInstance | null = null;

      if (expression?.type === "function_call") {
        const directFactory = factorySummaryFromCall(
          expression,
          context,
          imports,
        );

        if (directFactory) {
          // An instance created at module scope persists across renders. A fresh
          // factory result created inside render is local to that render and
          // receiver-only mutation is not externally observable by itself.
          instance = {
            summary: directFactory,
            persistent: context.nearestFunction(node) === null,
          };
        } else if (
          context.resolveCallPath(context.getCallPath(expression) ?? "") ===
          "React.useMemo"
        ) {
          const callback = context.callArguments(expression)[0];

          if (callback?.type === "function_definition") {
            const memoizedFactory = returnedFactorySummary(
              callback,
              context,
              imports,
            );

            if (memoizedFactory)
              instance = { summary: memoizedFactory, persistent: true };
          }
        }
      } else if (expression?.type === "identifier") {
        instance = resolveSourceBinding(
          result,
          expression.text,
          expression,
          context,
        );
      }

      addSourceBinding(result, names[index], node, instance);
    }
  }

  return result;
}

interface InferredEffect {
  trace?: SourceEffectStep[];
}

function sourceInferredEffectCall(
  call: SyntaxNode,
  context: RuleContext,
  imports: SourceBindings<SourceEffectModuleSummary>,
  instances: SourceBindings<EffectInstance>,
): InferredEffect | null {
  const path = context.getCallPath(call)?.replace(/\s+/g, "") ?? "";

  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(path)) {
    const direct = resolveSourceBinding(imports, path, call, context);

    if (direct?.effectfulExport) return { trace: direct.effectTraces?.get("") };
  }

  const member = path.match(
    /^([A-Za-z_][A-Za-z0-9_]*)[.:]([A-Za-z_][A-Za-z0-9_]*)$/,
  );

  if (!member) return null;

  const effectful = (summary: SourceEffectModuleSummary) =>
    summary.effectfulMembers.has(member[2])
      ? { trace: summary.effectTraces?.get(member[2]) }
      : null;

  const instance = resolveSourceBinding(instances, member[1], call, context);

  if (instance) {
    return (
      effectful(instance.summary) ??
      (instance.persistent && instance.summary.mutatingMembers.has(member[2])
        ? { trace: instance.summary.receiverTraces?.get(member[2]) }
        : null)
    );
  }

  const imported = resolveSourceBinding(imports, member[1], call, context);

  if (!imported) return null;

  // The imported module table is itself persistent project state, so a method
  // that mutates its receiver is observable even if it has no other effects.
  return (
    effectful(imported) ??
    (imported.mutatingMembers.has(member[2])
      ? { trace: imported.receiverTraces?.get(member[2]) }
      : null)
  );
}

function stepLocation(step: SourceEffectStep): string {
  return step.line === undefined ? step.file : `${step.file}:${step.line}`;
}

function effectCallPath(context: RuleContext, call: SyntaxNode, trace: SourceEffectStep[] | undefined): CallStep[] | undefined {
  const last = trace?.at(-1);

  if (!trace || !last) return undefined;

  const name = callNameNode(call);
  const calledAt = [{ name: "", file: context.relativePath, line: name.startPosition.row + 1 }, ...trace];
  const oneFile = trace.every((step) => step.file === context.relativePath);
  const at = (step: SourceEffectStep) => (oneFile && step.line !== undefined ? `line ${step.line}` : stepLocation(step));

  return [
    ...trace.map((step, index): CallStep => ({
      at: at(calledAt[index]),
      verb: "calls",
      code: index === 0 ? name.text : step.name,
    })),
    ...(last.code ? [{ at: at(last), verb: "runs" as const, code: last.code }] : []),
  ];
}

function handlerPreview(context: RuleContext, call: SyntaxNode): FixPreview {
  const before = call.sourceText.replaceAll(`\n${lineIndent(context, call)}`, "\n");

  return {
    kind: "pattern",
    before,
    after: `local function handleChange()\n\t${before.replaceAll("\n", "\n\t")}\nend`,
    note: "Connect it to the event that should cause the change",
  };
}

const RENDER_EFFECT_PATTERNS = [
  /^Instance\.new$/,
  /:Play$/,
  /:(?:Connect|Once)$/,
  /:(?:FireServer|InvokeServer|FireClient|FireAllClients)$/,
  /:SetCore$/,
  /:BindAction$/,
  /:BindActionAtPriority$/,
  /:BindActivate$/,
  /BindToRenderStep$/,
  /BindToSimulation$/,
  /:Destroy$/,
  /:unmount$/,
];

function matchesRenderEffect(context: RuleContext, call: SyntaxNode, path: string): boolean {
  if (RENDER_EFFECT_PATTERNS.some((pattern) => pattern.test(path))) return true;

  const receiver = /:Create$/.test(path) ? callNameNode(call).namedChildren[0] : null;
  return Boolean(receiver && isService(receiver, "TweenService", context));
}

// useMemo callbacks run during render, and React may discard the memoized value
// and run them again, so they are held to the same rules as the render body
export function runsDuringRender(
  node: SyntaxNode,
  component: FunctionInfo,
  context: RuleContext,
): "render" | "useMemo" | null {
  const executing = executingFunction(context, node);

  if (executing === component) return "render";

  const callback = executing?.node;
  const memo = callback?.parent?.parent;

  if (
    callback?.type !== "function_definition" ||
    memo?.type !== "function_call" ||
    context.callArguments(memo)[0]?.id !== callback.id ||
    context.resolveCallPath(context.getCallPath(memo) ?? "") !== "React.useMemo" ||
    executingFunction(context, memo) !== component
  )
    return null;

  return "useMemo";
}

/** Render-time calls with the calls they reach in same-file functions */
function renderCalls(context: RuleContext): Array<{
  call: SyntaxNode;
  phase: "render" | "useMemo";
  reached: ReachedCall[];
}> {
  const result = [];

  for (const call of context.findCalls()) {
    const component = context.containingComponent(call);
    const phase = component && runsDuringRender(call, component, context);

    if (!phase) continue;

    result.push({ call, phase, reached: callsReachedThrough(context, call, 2) });
  }

  return result;
}

function wherePhase(phase: "render" | "useMemo"): string {
  return phase === "useMemo" ? "inside useMemo" : "during render";
}

function phaseExplanation(phase: "render" | "useMemo", explanation: string): string {
  return phase === "useMemo" ? `useMemo callbacks run during render. ${explanation}` : explanation;
}

function reachedDiagnostic(
  context: RuleContext,
  site: SyntaxNode,
  phase: "render" | "useMemo",
  found: ReachedCall[],
  problem: string,
  explanation: string,
) {
  const evidence = innermostCalls(found);
  const first = evidence[0];
  const path = context.resolveCallPath(context.getCallPath(first.call) ?? "");
  const name = calledLocalName(context, site);

  return {
    node: reportedCallNode(context, site),
    highlights: evidence.map((reached) => callNameNode(reached.call)),
    message: reachedMessage(name, `${problem} ${wherePhase(phase)}`, first, path),
    explanation: phaseExplanation(phase, explanation),
    callPath: callPathTo(context, first),
  };
}

function isMemoCallback(context: RuleContext, fn: FunctionInfo | null): boolean {
  const memo = fn?.node.parent?.type === "arguments" ? fn.node.parent.parent : null;
  return memo?.type === "function_call" &&
    context.callArguments(memo)[0]?.id === fn!.node.id &&
    context.resolveCallPath(context.getCallPath(memo) ?? "") === "React.useMemo";
}

// Handing an Instance outside the game to useMemo or a ref changes nothing until an effect parents it
function isKeptForLater(context: RuleContext, value: SyntaxNode): boolean {
  const list = value.parent;
  if (list?.type !== "expression_list" || list.namedChildren.length !== 1) return false;
  if (list.parent?.type === "return_statement") return isMemoCallback(context, context.nearestFunction(value));

  const owner = context.nearestFunction(value);
  const target = list.parent?.type === "assignment_statement"
    ? list.parent.namedChildren.find((child) => child.type === "variable_list")?.namedChildren[0]
    : null;
  const ref = target?.text.replace(/\s+/g, "").match(/^(\w+)\.current$/)?.[1];
  return Boolean(owner && ref && context.model.refVariablesByFunction.get(owner.node.id)?.has(ref));
}

/** `Instance.new(...)` whose Instance never joins the game, connects, or leaves the component during render */
function isScratchInstance(context: RuleContext, call: SyntaxNode): boolean {
  if (context.callArguments(call).length !== 1) return false;
  if (isKeptForLater(context, call)) return true;

  const declaration = call.parent?.parent?.parent;

  if (
    call.parent?.type !== "expression_list" ||
    call.parent.namedChildren.length !== 1 ||
    declaration?.type !== "variable_declaration"
  )
    return false;

  const names = variableListTargets(
    call.parent.parent?.namedChildren.find((child) => child.type === "variable_list"),
  );

  if (names.length !== 1 || names[0].type !== "identifier") return false;

  const name = names[0].text;
  const owner = executingFunction(context, call);
  const scope = owner?.body ?? context.root;

  for (const node of context.walk(scope)) {
    if (node.type !== "identifier" || node.text !== name || node.startIndex <= names[0].startIndex) continue;
    if (executingFunction(context, node) !== owner || !isScratchUse(context, node)) return false;
  }

  return true;
}

function isScratchUse(context: RuleContext, identifier: SyntaxNode): boolean {
  const parent = identifier.parent;

  if (!parent) return false;
  if (isKeptForLater(context, identifier)) return true;

  if (parent.type === "dot_index_expression") {
    if (parent.namedChildren[0]?.id !== identifier.id) return true;

    const field = parent.namedChildren[1]?.text;
    const container = parent.parent;

    if (container?.type === "variable_list") return field !== "Parent";

    return container?.type !== "dot_index_expression" &&
      container?.type !== "method_index_expression" &&
      container?.type !== "bracket_index_expression" &&
      !(container?.type === "function_call" && container.childForFieldName("name")?.id === parent.id);
  }

  if (parent.type === "method_index_expression")
    return parent.namedChildren[0]?.id === identifier.id && parent.namedChildren[1]?.text === "Destroy";

  const call = parent.parent;

  if (parent.type !== "arguments" || call?.type !== "function_call") return false;

  const path = context.getCallPath(call) ?? "";
  const callee = path === "pcall" || path === "xpcall"
    ? context.callArguments(call)[0]?.text ?? ""
    : path;

  // Engine methods such as measuring text read the object without keeping it
  return /[.:]/.test(callee) && hasRobloxReceiver(callee, call, context);
}

function isRenderSideEffect(context: RuleContext, call: SyntaxNode, path: string): boolean {
  if (!matchesRenderEffect(context, call, path)) return false;

  // `TweenService:Create(...):Play()` is one effect, reported at Create
  if (/:Play$/.test(path) && callNameNode(call).namedChildren[0]?.type === "function_call") return false;

  return path !== "Instance.new" || !isScratchInstance(context, call);
}

function isScheduledTask(context: RuleContext, call: SyntaxNode): boolean {
  const path = context.getCallPath(call) ?? "";
  if (path === "spawn" || path === "delay") return isUnboundIdentifier(context, callNameNode(call));

  return path === "task.spawn" || path === "task.defer" || path === "task.delay";
}

function canYield(context: RuleContext, call: SyntaxNode): boolean {
  const path = context.resolveCallPath(context.getCallPath(call) ?? "");

  return /:(?:expect|await)$/.test(path) || knownYieldReason(path, call, context) !== null;
}

function yieldHelp(context: RuleContext, call: SyntaxNode): string | undefined {
  if (!/:GetTextBoundsAsync$/.test(context.getCallPath(call) ?? "")) return undefined;

  return "Measure the text in an effect and store the size in state. If it only has to fit, use TextWrapped or AutomaticSize instead";
}

// Values from the component that a call's arguments read, or null when an argument is too complex to show
function argumentValues(context: RuleContext, call: SyntaxNode, component: FunctionInfo): string[] | null {
  const values = new Set<string>();
  const locals = context.model.componentLocals.get(component.node.id);

  for (const argument of context.callArguments(call)) {
    if (["string", "number", "true", "false", "nil"].includes(argument.type)) continue;

    const text = argument.text;
    if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(text)) return null;

    const root = text.split(".")[0];
    if (component.parameters.includes(root) || locals?.has(root)) values.add(text);
  }

  return [...values];
}

/** Moves `local value = load(...)` into an effect, using the names from the code when they are short enough to read */
function loadInEffectPreview(context: RuleContext, call: SyntaxNode, phase: "render" | "useMemo"): FixPreview | undefined {
  const component = context.containingComponent(call);
  const returned = call.parent?.type === "expression_list" && call.parent.parent?.type === "return_statement";
  const memo = phase === "useMemo" && returned ? context.nearestFunction(call)?.node.parent?.parent : null;
  const value = phase === "useMemo" ? memo : call;
  const list = value?.parent;

  if (!component || !value || list?.type !== "expression_list" || list.namedChildren.length !== 1) return undefined;
  if (list.parent?.parent?.type !== "variable_declaration") return undefined;

  const { names } = declarationParts(list.parent.parent);
  const source = call.sourceText;
  const values = argumentValues(context, call, component);

  if (names.length !== 1 || !values || source.length > 80 || source.includes("\n")) return undefined;

  const name = names[0];
  const setter = `set${name[0].toUpperCase()}${name.slice(1)}`;
  const dependencies = values.length > 0 ? `{ ${values.join(", ")} }` : "{}";

  const before = phase === "useMemo"
    ? `local ${name} = ${context.getCallPath(value) ?? "React.useMemo"}(function()\n\treturn ${source}\nend, ${dependencies})`
    : `local ${name} = ${source}`;

  return {
    kind: "pattern",
    before,
    after: `local ${name}, ${setter} = React.useState(nil)

React.useEffect(function()
\tlocal thread = task.spawn(function()
\t\t${setter}(${source})
\tend)

\treturn function()
\t\ttask.cancel(thread)
\tend
end, ${dependencies})`,
    note: `${name} is nil until the wait is over`,
  };
}

const YIELD_EXPLANATION =
  "In dev mode React-Luau throws an error when a render yields. In a live game nothing stops it, and because React does one thing at a time, no part of your UI can update until the wait is over";

const SIDE_EFFECT_EXPLANATION =
  "React can render a component several times for one change, or start a render and throw it away. This code runs every time, even for renders that are never shown";

const MEMO_HELP =
  "Create it in an effect, and clean it up in the function the effect returns";

const MEMO_PREVIEW: FixPreview = {
  kind: "pattern",
  before: `local light = React.useMemo(function()
\tlocal light = Instance.new("PointLight")
\tlight.Parent = props.part
\treturn light
end, { props.part })`,
  after: `React.useEffect(function()
\tlocal light = Instance.new("PointLight")
\tlight.Parent = props.part

\treturn function()
\t\tlight:Destroy()
\tend
end, { props.part })`,
};

function hasNestedKnownRenderSideEffect(
  call: SyntaxNode,
  context: RuleContext,
): boolean {
  for (const node of context.walk(call)) {
    if (node.startIndex === call.startIndex && node.endIndex === call.endIndex)
      continue;

    if (node.type !== "function_call") continue;

    const path = context.resolveCallPath(context.getCallPath(node) ?? "");

    if (path === "task.spawn" || path === "task.defer" || path === "task.delay")
      return true;

    if (
      knownYieldReason(path, node, context) ||
      matchesRenderEffect(context, node, path)
    )
      return true;
  }

  return false;
}

export const noYieldInRender: RuleDefinition = {
  id: "react-luau/no-yield-in-render",
  category: "Render",
  severity: "error",
  description: "React render functions must not yield",

  guidance: {
    explanation: YIELD_EXPLANATION,
    help: "Start the wait in an effect with task.spawn, store the result in state, and show a placeholder until it arrives",
  },

  run(context) {
    const diagnostics = [];

    for (const { call, phase, reached } of renderCalls(context)) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");

      if (!canYield(context, call)) {
        const evidence = reached.filter((entry) => canYield(context, entry.call));

        if (evidence.length > 0)
          diagnostics.push({
            ...reachedDiagnostic(context, call, phase, evidence, "yields", YIELD_EXPLANATION),
            help: yieldHelp(context, innermostCalls(evidence)[0].call),
            fixPreview: loadInEffectPreview(context, call, phase),
          });

        continue;
      }

      diagnostics.push({
        node: callNameNode(call),
        message: `${path} yields ${wherePhase(phase)}`,
        explanation: phaseExplanation(phase, YIELD_EXPLANATION),
        help: yieldHelp(context, call),
        fixPreview: loadInEffectPreview(context, call, phase),
      });
    }

    return diagnostics;
  },
};

export const noTaskSpawnInRender: RuleDefinition = {
  id: "react-luau/no-task-spawn-in-render",
  category: "Render",
  severity: "error",
  description: "Do not schedule asynchronous work during render",

  guidance: {
    explanation: SIDE_EFFECT_EXPLANATION,

    help: "Start it in an event handler, or in an effect that cancels it",
  },

  run(context) {
    const diagnostics = [];

    for (const { call, phase, reached } of renderCalls(context)) {
      const path = context.getCallPath(call) ?? "";

      if (!isScheduledTask(context, call)) {
        const evidence = reached.filter((entry) => isScheduledTask(context, entry.call));

        if (evidence.length > 0)
          diagnostics.push({
            ...reachedDiagnostic(context, call, phase, evidence, "starts background work", SIDE_EFFECT_EXPLANATION),
          });

        continue;
      }

      diagnostics.push({
        node: callNameNode(call),
        message: `${path} starts background work ${wherePhase(phase)}`,
        explanation: phaseExplanation(phase, SIDE_EFFECT_EXPLANATION),
        summary: `${path} starts background work during render`,
      });
    }

    return diagnostics;
  },
};

export const noSideEffectsInRender: RuleDefinition = {
  id: "react-luau/no-side-effects-in-render",
  category: "Render",
  severity: "error",

  description:
    "Do not create Instances, start tweens, subscribe, or perform other externally observable side effects during component render",

  guidance: {
    explanation: SIDE_EFFECT_EXPLANATION,
    help: "Move it into the event handler that should cause it, or into an effect with cleanup",
  },

  run(context) {
    const diagnostics = [];
    const effectImports = sourceEffectImports(context);
    const effectInstances = sourceEffectInstances(context, effectImports);

    for (const { call, phase, reached } of renderCalls(context)) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");
      const knownPattern = isRenderSideEffect(context, call, path);

      let inferred = sourceInferredEffectCall(
        call,
        context,
        effectImports,
        effectInstances,
      );

      // Report the inner operation rather than duplicating it on an inferred wrapper.
      if (inferred && hasNestedKnownRenderSideEffect(call, context))
        inferred = null;

      const inferredFromSource = inferred !== null;

      if (!knownPattern && !inferredFromSource) {
        const evidence = reached.filter((entry) =>
          isRenderSideEffect(context, entry.call, context.resolveCallPath(context.getCallPath(entry.call) ?? "")),
        );

        if (evidence.length > 0)
          diagnostics.push({
            ...reachedDiagnostic(context, call, phase, evidence, "has a side effect", SIDE_EFFECT_EXPLANATION),
            help: phase === "useMemo" ? MEMO_HELP : undefined,
            fixPreview: phase === "useMemo" ? MEMO_PREVIEW : undefined,
          });

        continue;
      }

      const lastStep = !knownPattern ? inferred?.trace?.at(-1) : undefined;

      diagnostics.push({
        node: callNameNode(call),

        rootCause: lastStep && stepLocation(lastStep),

        message:
          inferredFromSource && !knownPattern
            ? `${path} changes something outside this component during render`
            : `${path} is a side effect, but it runs ${wherePhase(phase)}`,

        summary: `${path} has a side effect during render`,

        explanation: phaseExplanation(phase, SIDE_EFFECT_EXPLANATION),
        callPath: knownPattern ? undefined : effectCallPath(context, call, inferred?.trace),

        help:
          phase === "useMemo"
            ? MEMO_HELP
            : inferredFromSource && !knownPattern
              ? "Call it from an event handler or an effect"
              : undefined,

        fixPreview:
          phase === "useMemo"
            ? MEMO_PREVIEW
            : inferredFromSource && !knownPattern
              ? handlerPreview(context, call)
              : undefined,
      });
    }

    return diagnostics;
  },
};
