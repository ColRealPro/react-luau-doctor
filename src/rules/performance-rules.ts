import {
  normalizeRequireTarget,
  resolveModuleReference,
} from "../module-resolution";

import type { SyntaxNode } from "../syntax";

import type {
  DiagnosticInput,
  FixPreview,
  FunctionInfo,
  RuleContext,
  RuleDefinition,
  StateBinding,
} from "../types";

import { nodeKey, normalizeExpressionText, rootIdentifier, sameNode, variableListTargets } from "../ast/walk";
import { reactApiPath, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import {
  activate,
  calledFunctions,
  globalPath,
  moduleScope,
  resolveValue,
  returnedValues,
  type CodeScope,
} from "../ast/called-code";
import { copiedArguments } from "../ast/table-results";
import { freshValueKind } from "../ast/value-identity";
import { isHighFrequencyRunServiceCall } from "../roblox-semantics";
import { perFrameLoop } from "../ast/binding-returns";
import { knownBinding } from "./binding-rules";
import { isBooleanExpression } from "./forwarding-effects";
import { operatorOf } from "./or-default-after-arithmetic";
import { resolveLocalFunction } from "../ast/local-values";

import {
  callNameNode,
  declarationNames,
  identifierNode,
  fieldName,
  fieldNameNode,
  fieldValue,
  isBindingShadowedBetween,
  isTableKeyName,
  runExclusively,
  stateBindingsFor,
  lineIndent,
} from "./helpers";

const STATIC_DISCOVERY = /(?::|\.)(GetChildren|GetDescendants)$/;

const PURE_TRIVIAL_CALLS =
  /^(?:tostring|tonumber|type|typeof|math\.(?!random)[A-Za-z_][A-Za-z0-9_]*|string\.(?:lower|upper|format|len)|Color3\.(?:new|fromRGB|fromHSV)|Vector[23]\.new|UDim2?\.(?:new|fromOffset|fromScale)|CFrame\.new)$/;

function declarationForCall(call: SyntaxNode): SyntaxNode | null {
  let current: SyntaxNode | null = call.parent;

  while (current) {
    if (current.type === "variable_declaration") return current;

    if (
      current.type === "function_definition" ||
      current.type === "function_declaration"
    )
      return null;

    current = current.parent;
  }

  return null;
}

function declaredNameForCall(call: SyntaxNode): string | null {
  const declaration = declarationForCall(call);

  return declaration ? (declarationNames(declaration)[0] ?? null) : null;
}

function isIdentifierPropertyName(node: SyntaxNode): boolean {
  const parent = node.parent;

  if (parent?.type === "dot_index_expression")
    return sameNode(parent.childForFieldName("field"), node);

  if (parent?.type === "method_index_expression") {
    return (
      sameNode(parent.childForFieldName("method"), node) ||
      sameNode(parent.namedChildren.at(-1), node)
    );
  }

  return false;
}

function identifierReferences(
  context: RuleContext,
  owner: FunctionInfo,
  name: string,
  declaration: SyntaxNode | null,
): SyntaxNode[] {
  if (!owner.body) return [];

  const result: SyntaxNode[] = [];

  for (const node of context.walk(owner.body)) {
    if (node.type !== "identifier" || node.text !== name) continue;

    if (
      declaration &&
      node.startIndex >= declaration.startIndex &&
      node.endIndex <= declaration.endIndex
    )
      continue;

    if (isIdentifierPropertyName(node) || isTableKeyName(node)) continue;

    if (isBindingShadowedBetween(node, owner, name, declaration)) continue;

    result.push(node);
  }

  return result;
}

function nearestAncestor(
  node: SyntaxNode,
  stop: SyntaxNode,
  type: string,
): SyntaxNode | null {
  let current = node.parent;

  while (current && !sameNode(current, stop)) {
    if (current.type === type) return current;

    current = current.parent;
  }

  return null;
}

function highFrequencyCallback(
  node: SyntaxNode,
  context: RuleContext,
): SyntaxNode | null {
  let current = node.parent;

  while (current) {
    if (current.type === "function_definition") {
      const argumentsNode = current.parent;

      const call =
        argumentsNode?.type === "arguments" ? argumentsNode.parent : null;

      if (
        call?.type === "function_call" &&
        isHighFrequencyRunServiceCall(call, context)
      )
        return current;
    }

    current = current.parent;
  }

  return null;
}

function setterIsNoChangeGuarded(
  call: SyntaxNode,
  callback: SyntaxNode,
  binding: StateBinding,
): boolean {
  let current = call.parent;

  while (current && !sameNode(current, callback)) {
    if (current.type === "if_statement" || current.type === "if_expression") {
      const header = current.text.split(/\bthen\b/s, 1)[0] ?? "";
      const escaped = binding.valueName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      if (
        new RegExp(
          `\\b${escaped}\\b[^\\n]*(?:~=|==)|(?:~=|==)[^\\n]*\\b${escaped}\\b`,
        ).test(header)
      )
        return true;
    }

    current = current.parent;
  }

  return false;
}

function setterIsOneShotGuarded(
  call: SyntaxNode,
  callback: SyntaxNode,
): boolean {
  let current = call.parent;

  while (current && !sameNode(current, callback)) {
    if (current.type === "if_statement") {
      const header = current.text.split(/\bthen\b/s, 1)[0] ?? "";

      const candidates = [
        ...header.matchAll(/\bnot\s+([A-Za-z_][A-Za-z0-9_]*)\b/g),
        ...header.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*==\s*false\b/g),
      ].map((match) => match[1]);

      for (const guard of candidates) {
        const escaped = guard.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

        if (!new RegExp(`\\b${escaped}\\s*=\\s*true\\b`).test(current.text))
          continue;

        if (new RegExp(`\\b${escaped}\\s*=\\s*false\\b`).test(callback.text))
          continue;

        return true;
      }
    }

    current = current.parent;
  }

  return false;
}

function componentRenderCost(
  context: RuleContext,
  owner: FunctionInfo,
): string[] {
  if (!owner.body) return [];

  let clones = 0;
  let loops = 0;
  let discovery = 0;

  for (const node of context.walk(owner.body)) {
    if (context.nearestFunction(node) !== owner) continue;

    if (
      node.type === "for_statement" ||
      node.type === "while_statement" ||
      node.type === "repeat_statement"
    )
      loops += 1;

    if (node.type !== "function_call") continue;

    const path = context.resolveCallPath(context.getCallPath(node) ?? "");

    if (path === "table.clone") clones += 1;

    if (STATIC_DISCOVERY.test(path) || /:GetTagged$/.test(path)) discovery += 1;
  }

  const parts: string[] = [];

  if (clones > 0) parts.push(`${clones} table clone${clones === 1 ? "" : "s"}`);

  if (loops > 1) parts.push(`${loops} collection/loop passes`);

  if (discovery > 0)
    parts.push(
      `${discovery} Instance discovery call${discovery === 1 ? "" : "s"}`,
    );

  return parts;
}

function memoizedComponentKind(
  context: RuleContext,
  expression: SyntaxNode,
): "shallow" | "custom" | null {
  const binding = resolveLocalValue(context, expression);

  if (
    !binding ||
    binding.returnIndex !== 0 ||
    binding.value.type !== "function_call"
  )
    return null;

  const call = binding.value;

  if (reactApiPath(context, call) === "React.memo") {
    return context.callArguments(call).length > 1 ? "custom" : "shallow";
  }

  const target = context.callArguments(call)[0];

  if (context.getCallPath(call) !== "require" || !target) return null;

  return (
    resolveModuleReference(
      normalizeRequireTarget(target.text, context),
      context.project.memoizedModules,
    ) ?? null
  );
}

function fieldLabel(field: SyntaxNode): string {
  return fieldName(field) ?? field.childForFieldName("name")?.text ?? "prop";
}

interface FreshProp {
  label: string;
  node: SyntaxNode;
}

function renderLocalValue(
  context: RuleContext,
  expression: SyntaxNode,
  component: FunctionInfo,
): SyntaxNode | null {
  const binding = resolveLocalValue(context, expression);

  return binding?.returnIndex === 0 &&
    context.nearestFunction(binding.value) === component
    ? binding.value
    : null;
}

// `lookup[key] or {}` allocates only while the entry is missing, so an existing entry keeps its identity
function isKeyedLookupFallback(
  context: RuleContext,
  expression: SyntaxNode | null,
  component: FunctionInfo,
  seen = new Set<number>(),
): boolean {
  if (!expression) return false;

  const node = unwrapExpression(expression);

  if (seen.has(node.id)) return false;

  seen.add(node.id);

  if (node.type === "identifier") {
    const value = renderLocalValue(context, node, component);

    return Boolean(
      value && isKeyedLookupFallback(context, value, component, seen),
    );
  }

  if (
    node.type !== "binary_expression" ||
    !node.children.some((child) => child.type === "or")
  )
    return false;

  const left = node.childForFieldName("left");

  return Boolean(
    left &&
    unwrapExpression(left).type === "bracket_index_expression" &&
    !freshValueKind(context, left, component),
  );
}

function isFreshPropValue(
  context: RuleContext,
  value: SyntaxNode | null,
  component: FunctionInfo,
): boolean {
  return Boolean(
    freshValueKind(context, value, component) &&
    !isKeyedLookupFallback(context, value, component),
  );
}

function freshTableFields(
  context: RuleContext,
  table: SyntaxNode,
  component: FunctionInfo,
): FreshProp[] {
  return table.namedChildren
    .filter((field) => field.type === "field")
    .filter((field) => isFreshPropValue(context, fieldValue(field), component))
    .map((field) => ({ label: fieldLabel(field), node: fieldNameNode(field) }));
}

// Props built by merging or cloning keep the identity of each field they copy, so only the
// fields written during render can be fresh
function freshMergedFields(
  context: RuleContext,
  call: SyntaxNode,
  component: FunctionInfo,
): FreshProp[] | null {
  const isCopied = copiedArguments(call, moduleScope(context));

  if (!isCopied) return null;

  return context.callArguments(call).flatMap((argument, index) => {
    if (!isCopied(index)) return [];

    const table = renderLocalValue(context, argument, component);

    return table?.type === "table_constructor"
      ? freshTableFields(context, table, component)
      : [];
  });
}

function writtenPropsField(
  context: RuleContext,
  target: SyntaxNode,
  props: SyntaxNode,
  component: FunctionInfo,
): string | null {
  const table = target.type === "dot_index_expression" ? target.childForFieldName("table") : null;

  return table?.type === "identifier" &&
    sameNode(renderLocalValue(context, table, component), props)
    ? (target.childForFieldName("field")?.text ?? null)
    : null;
}

// Fields written onto the props local after it is built, before the element is created
function freshWrittenFields(
  context: RuleContext,
  props: SyntaxNode,
  call: SyntaxNode,
  component: FunctionInfo,
): FreshProp[] {
  if (!component.body) return [];

  const result: FreshProp[] = [];

  for (const statement of context.walk(component.body)) {
    if (
      statement.type !== "assignment_statement" ||
      statement.parent?.type === "variable_declaration" ||
      statement.startIndex < props.endIndex ||
      statement.endIndex > call.startIndex ||
      context.nearestFunction(statement) !== component
    )
      continue;

    const targets = variableListTargets(
      statement.namedChildren.find((child) => child.type === "variable_list"),
    );

    const values =
      statement.namedChildren.find((child) => child.type === "expression_list")
        ?.namedChildren ?? [];

    targets.forEach((target, index) => {
      const label = writtenPropsField(context, target, props, component);

      if (label && isFreshPropValue(context, values[index] ?? null, component))
        result.push({ label, node: target });
    });
  }

  return result;
}

// Elements and child tables are new on every render, and they reach the child as props.children
function isFreshChildren(
  context: RuleContext,
  expression: SyntaxNode,
  component: FunctionInfo,
): boolean {
  if (freshValueKind(context, expression, component)) return true;

  const value =
    unwrapExpression(expression).type === "function_call"
      ? unwrapExpression(expression)
      : renderLocalValue(context, expression, component);

  return Boolean(
    value?.type === "function_call" &&
    context.resolveCallPath(context.getCallPath(value) ?? "") ===
      "React.createElement",
  );
}

function freshMemoProps(
  context: RuleContext,
  call: SyntaxNode,
  component: FunctionInfo,
): FreshProp[] {
  const args = context.callArguments(call);
  const props = args[1] ? renderLocalValue(context, args[1], component) : null;
  const fields =
    props?.type === "table_constructor"
      ? freshTableFields(context, props, component)
      : props?.type === "function_call"
        ? freshMergedFields(context, props, component)
        : null;

  const result = fields ?? [];

  if (props && fields && unwrapExpression(args[1]).type === "identifier")
    result.push(...freshWrittenFields(context, props, call, component));

  const children = args
    .slice(2)
    .find((argument) => isFreshChildren(context, argument, component));

  if (children) result.push({ label: "children", node: children });

  return result;
}

export const rerenderUnstableMemoProps: RuleDefinition = {
  id: "react-luau/rerender-unstable-memo-props",
  category: "Performance",
  severity: "warning",

  description:
    "Warn when props created during render can defeat shallow React.memo comparisons",

  guidance: {
    explanation: "React.memo skips a render when every prop is the same as last time. A table or function created during render is a new one every time, so the component renders again even when nothing it shows has changed",

    help: "Keep the same table or function between renders with useMemo or useCallback, or move it outside the component if it never changes",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      if (
        context.resolveCallPath(context.getCallPath(call) ?? "") !==
        "React.createElement"
      )
        continue;

      const component = context.containingComponent(call);

      if (!component || context.nearestFunction(call) !== component) continue;

      const args = context.callArguments(call);
      const childName = args[0]?.text.trim() ?? "";

      if (!args[0] || memoizedComponentKind(context, args[0]) !== "shallow")
        continue;

      const fresh = freshMemoProps(context, call, component);

      if (fresh.length === 0) continue;

      const unstable = fresh.map((prop) => prop.label);
      const highlights = fresh.map((prop) => prop.node);

      diagnostics.push({
        node: highlights[0],
        highlights,
        severity: "warning",
        message: `${unstable.join(", ")} ${unstable.length === 1 ? "is" : "are"} new on every render, so React.memo cannot skip ${childName}`,
        summary: `${childName} gets ${unstable.length} new ${unstable.length === 1 ? "prop" : "props"} on every render, so React.memo cannot skip it`,

        editorRanges: highlights.map((node, index) => ({
          node,
          summary: `${unstable[index]} is new on every render, so React.memo cannot skip ${childName}`,
        })),

      });
    }

    return diagnostics;
  },
};

const CLOCKS = new Set(["os.clock", "os.time", "time", "tick", "elapsedTime", "DateTime.now"]);

// Follows names and calls, so a project's own clock function counts too
function readsClock(expression: SyntaxNode, scope: CodeScope, seen = new Set<SyntaxNode>()): boolean {
  if (seen.has(expression)) return false;
  seen.add(expression);

  for (const node of scope.context.walk(expression)) {
    if (node.type === "function_call") {
      const path = globalPath(node.childForFieldName("name"), scope);
      if ((path && CLOCKS.has(path)) || /:GetServerTimeNow$/.test(scope.context.getCallPath(node) ?? "")) return true;

      const called = calledFunctions(node, scope).some((fn) => {
        const inner = activate(fn, node, scope);
        return inner && returnedValues(fn.node, inner.context).some((value) => value && readsClock(value, inner, seen));
      });
      if (called) return true;
    } else if (node.type === "identifier") {
      const value = resolveValue(node, scope);
      if (value && !["identifier", "function_definition", "function_declaration"].includes(value.node.type) && readsClock(value.node, value.scope, seen))
        return true;
    }
  }

  return false;
}

// React skips an update to the value the state already has, so a literal, a boolean or a whole number
// of seconds set every frame only rerenders on the few frames where it changes
function rarelyChanges(context: RuleContext, setterCall: SyntaxNode): boolean {
  const argument = context.callArguments(setterCall)[0];
  if (!argument) return true;

  const value = resolveValue(argument, moduleScope(context))?.node ?? unwrapExpression(argument);
  if (["string", "number", "nil"].includes(value.type) || isBooleanExpression(value)) return true;

  return isRounded(value, context) && readsClock(value, moduleScope(context));
}

// `math.floor(x)`, also after adding a whole number to it
function isRounded(value: SyntaxNode, context: RuleContext): boolean {
  if (value.type === "binary_expression" && /^[+-]$/.test(operatorOf(value) ?? ""))
    return value.namedChildren.every((side) => /^\d+$/.test(side.text) || isRounded(unwrapExpression(side), context));

  return value.type === "function_call" && /^math\.(?:ceil|floor|round)$/.test(context.getCallPath(value) ?? "");
}

export const rerenderHighFrequencyState: RuleDefinition = {
  id: "react-luau/rerender-high-frequency-state",
  category: "Performance",
  severity: "warning",

  description:
    "Find state updates from frame callbacks that can rerender expensive component trees continuously",

  guidance: {
    explanation: "React renders this component again for every new value, and usually its children too. Doing that on every frame leaves less time for the rest of the game and can lower the frame rate",

    help: "Use React.useBinding if the value only sets properties, because a binding updates them without a render. Otherwise move the state into a small child component",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];
    const seen = new Set<string>();

    for (const call of context.findCalls()) {
      const frameCallback = highFrequencyCallback(call, context);
      const callback = frameCallback ?? perFrameLoop(call, context);

      if (!callback) continue;

      const component = context.containingComponent(call);

      if (!component) continue;

      const setter = context.getCallPath(call) ?? "";

      const binding = context.model.stateBindings.find(
        (candidate) =>
          candidate.owner === component && candidate.setterName === setter,
      );

      if (
        !binding ||
        setterIsNoChangeGuarded(call, callback, binding) ||
        setterIsOneShotGuarded(call, callback) ||
        rarelyChanges(context, call)
      )
        continue;

      const key = frameCallback ? `${callback.startIndex}:${setter}` : `loop:${binding.call.startIndex}`;

      if (seen.has(key)) continue;

      seen.add(key);

      const renderCost = componentRenderCost(context, component);

      diagnostics.push({
        node: callNameNode(binding.call),
        severity: "warning",
        message: `${binding.setterName}() runs every frame`,
        explanation:
          renderCost.length > 0
            ? `React renders this component again for every new value, and usually its children too. Each of those renders also performs ${renderCost.join(" and ")}`
            : undefined,
      });
    }

    return diagnostics;
  },
};

function singleReturnExpression(
  callback: SyntaxNode | undefined,
): SyntaxNode | null {
  if (!callback || callback.type !== "function_definition") return null;

  const body = callback.childForFieldName("body");

  if (!body || body.namedChildren.length !== 1) return null;

  const statement = body.namedChildren[0];

  if (statement.type !== "return_statement") return null;

  const expressionList = statement.namedChildren.find(
    (child) => child.type === "expression_list",
  );

  if (!expressionList || expressionList.namedChildren.length !== 1) return null;

  return expressionList.namedChildren[0] ?? null;
}

// A memo that can return a new table or function keeps its identity stable, which is never trivial
function isTrivialMemoExpression(
  expression: SyntaxNode,
  context: RuleContext,
  owner: FunctionInfo,
): boolean {
  if (freshValueKind(context, expression, owner)) return false;

  let calls = 0;

  for (const node of context.walk(expression)) {
    if (
      node.type === "for_statement" ||
      node.type === "while_statement" ||
      node.type === "repeat_statement"
    )
      return false;

    if (node.type !== "function_call") continue;

    calls += 1;
    const path = context.resolveCallPath(context.getCallPath(node) ?? "");

    if (!PURE_TRIVIAL_CALLS.test(path)) return false;
  }

  return calls <= 2 && expression.text.length <= 180;
}

function valueIdentityIsObservedByHook(
  context: RuleContext,
  owner: FunctionInfo,
  name: string,
  declaration: SyntaxNode,
): boolean {
  if (!owner.body) return false;

  for (const call of context.walk(owner.body)) {
    if (call.type !== "function_call") continue;

    const path = context.resolveCallPath(context.getCallPath(call) ?? "");

    if (!/^React\.use(?:Effect|LayoutEffect|Memo|Callback)$/.test(path))
      continue;

    const dependencies = context.callArguments(call)[1];

    if (!dependencies) continue;

    for (const reference of identifierReferences(
      context,
      owner,
      name,
      declaration,
    )) {
      if (
        reference.startIndex >= dependencies.startIndex &&
        reference.endIndex <= dependencies.endIndex
      )
        return true;
    }
  }

  return false;
}

function isEmptyDependencyTable(node: SyntaxNode | undefined): boolean {
  return Boolean(
    node &&
    node.type === "table_constructor" &&
    node.namedChildren.length === 0,
  );
}

export const rerenderUnnecessaryUseMemo: RuleDefinition = {
  id: "react-luau/rerender-unnecessary-usememo",
  category: "Performance",
  severity: "warning",

  description:
    "Find trivial derived values that cost more to memoize than to compute directly",

  guidance: {
    explanation: "React still has to check the dependencies on every render. For a calculation this small, that check costs as much as doing the calculation again",
    help: "Remove useMemo and calculate the value directly",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      if (
        context.resolveCallPath(context.getCallPath(call) ?? "") !==
        "React.useMemo"
      )
        continue;

      const owner =
        context.containingComponent(call) ?? context.nearestFunction(call);

      const declaration = declarationForCall(call);
      const name = declaredNameForCall(call);
      const argumentsList = context.callArguments(call);
      const expression = singleReturnExpression(argumentsList[0]);

      if (isEmptyDependencyTable(argumentsList[1])) continue;

      if (
        !owner ||
        !declaration ||
        !name ||
        !expression ||
        !isTrivialMemoExpression(expression, context, owner)
      )
        continue;

      if (valueIdentityIsObservedByHook(context, owner, name, declaration))
        continue;

      diagnostics.push({
        node: callNameNode(call),
        message: "This calculation is too small to need useMemo",
        fixPreview: {
          kind: "review",
          before: call.sourceText,
          after: expression.sourceText,
        },
      });
    }

    return diagnostics;
  },
};

function isOnlyDirectFunctionCallReference(
  node: SyntaxNode,
  name: string,
): boolean {
  const parent = node.parent;

  return (
    parent?.type === "function_call" &&
    sameNode(parent.childForFieldName("name"), node) &&
    (parent.childForFieldName("name")?.text.trim() ?? "") === name
  );
}

// A plain function that only captures stable values behaves the same on every
// render, so hooks can call a stale copy and never need it as a dependency
function hasReactiveDependency(
  context: RuleContext,
  rawDeps: SyntaxNode | undefined,
  owner: FunctionInfo,
): boolean {
  const deps = rawDeps && unwrapExpression(rawDeps);

  if (deps?.type !== "table_constructor") return true;

  const ownerKey = nodeKey(owner.node);
  const locals = context.model.componentLocals.get(ownerKey) ?? new Set<string>();
  const stable = context.model.stableVariablesByFunction.get(ownerKey) ?? new Set<string>();

  return deps.namedChildren.some((field) => {
    const root = rootIdentifier(field.text);
    return !root || (locals.has(root) && !stable.has(root));
  });
}

// A hook callback with dependencies must list what it captures, so a captured
// useCallback is observed by that dependency table even when it is only called
function isCapturedByDependencyHook(
  context: RuleContext,
  reference: SyntaxNode,
  owner: FunctionInfo,
): boolean {
  for (
    let fn = context.nearestFunction(reference);
    fn && fn !== owner;
    fn = context.nearestFunction(fn.node)
  ) {
    const call = fn.node.parent?.parent;

    if (
      fn.node.parent?.type !== "arguments" ||
      call?.type !== "function_call" ||
      !/^React\.use(?:Effect|LayoutEffect|Memo|Callback|ImperativeHandle)$/.test(
        context.resolveCallPath(context.getCallPath(call) ?? ""),
      )
    )
      continue;

    const args = context.callArguments(call);
    const callbackIndex = args.findIndex((arg) => sameNode(arg, fn.node));
    if (callbackIndex >= 0 && args.length > callbackIndex + 1) return true;
  }

  return false;
}

function plainFunctionPreview(
  context: RuleContext,
  call: SyntaxNode,
  declaration: SyntaxNode,
  name: string,
): FixPreview | undefined {
  const callback = context.callArguments(call)[0];

  if (
    callback?.type !== "function_definition" ||
    !new RegExp(`^local\\s+${name}\\s*=`).test(declaration.sourceText)
  )
    return undefined;

  const indent = lineIndent(context, declaration);
  const dedent = (source: string): string => source.replaceAll(`\n${indent}`, "\n");

  return {
    kind: "review",
    before: dedent(declaration.sourceText),
    after: dedent(callback.sourceText).replace(/^function\s*/, () => `local function ${name}`),
  };
}

export const rerenderUnnecessaryUseCallback: RuleDefinition = {
  id: "react-luau/rerender-unnecessary-usecallback",
  category: "Performance",
  severity: "warning",

  description:
    "Find useCallback values whose stable function identity is never observed",

  guidance: {
    explanation: "useCallback does extra work to give back the same function on every render. Nothing here needs it to be the same function, so that work has no benefit",
    help: "Remove useCallback and use a normal local function",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      if (
        context.resolveCallPath(context.getCallPath(call) ?? "") !==
        "React.useCallback"
      )
        continue;

      const owner =
        context.containingComponent(call) ?? context.nearestFunction(call);

      const declaration = declarationForCall(call);
      const name = declaredNameForCall(call);

      if (!owner || !declaration || !name) continue;

      const references = identifierReferences(
        context,
        owner,
        name,
        declaration,
      );
      const reactive = hasReactiveDependency(
        context,
        context.callArguments(call)[1],
        owner,
      );

      if (
        references.length === 0 ||
        references.some(
          (node) =>
            !isOnlyDirectFunctionCallReference(node, name) ||
            (reactive && isCapturedByDependencyHook(context, node, owner)),
        )
      )
        continue;

      diagnostics.push({
        node: callNameNode(call),
        message: `${name} does not need useCallback`,
        fixPreview: plainFunctionPreview(context, call, declaration, name),
      });
    }

    return diagnostics;
  },
};

function staticDiscoveryPath(path: string): boolean {
  if (/:GetTagged$/.test(path)) return true;

  if (!STATIC_DISCOVERY.test(path)) return false;

  const receiver = path.replace(/(?::|\.)(?:GetChildren|GetDescendants)$/, "");

  return /^(?:ReplicatedStorage|ServerStorage|ServerScriptService|StarterGui|StarterPlayer|script)(?:\.|:|$)/.test(
    receiver,
  );
}

export const rerenderStaticDiscoveryInRender: RuleDefinition = {
  id: "react-luau/rerender-static-discovery-in-render",
  category: "Performance",
  severity: "warning",

  description:
    "Find static Instance/module discovery repeated during component render",

  guidance: {
    explanation: "This searches for the same Instances again on every render, even though the result only has to be found once",
    help: "Move the search outside the component. If Instances can be added or removed later, keep the list in state and update it from ChildAdded and ChildRemoved",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      const component = context.containingComponent(call);

      if (!component || context.nearestFunction(call) !== component) continue;

      const path = context.resolveCallPath(context.getCallPath(call) ?? "");

      if (!staticDiscoveryPath(path)) continue;

      const loop = nearestAncestor(call, component.node, "for_statement");
      const body = loop?.childForFieldName("body");

      const requiresModules = Boolean(
        body &&
        [...context.walk(body)].some(
          (node) =>
            node.type === "function_call" &&
            context.getCallPath(node) === "require",
        ),
      );

      diagnostics.push({
        node: callNameNode(call),
        severity: "warning",
        message: `${path}() runs on every render`,

        help: requiresModules
          ? "Require the modules once, outside the component"
          : "Move it outside the component. If the list changes, keep it in state and update it from ChildAdded and ChildRemoved",
      });
    }

    return diagnostics;
  },
};

function genericLoopCollection(loop: SyntaxNode): string | null {
  const clause = loop.namedChildren.find(
    (child) => child.type === "for_generic_clause",
  );

  if (!clause) return null;

  const match = clause.text.match(/\bin\s+(.+)$/s);

  if (!match) return null;

  const expression = normalizeExpressionText(match[1]);

  if (!expression || expression.length > 160) return null;

  return expression;
}

export const rerenderRepeatedCollectionScan: RuleDefinition = {
  id: "react-luau/rerender-repeated-collection-scan",
  category: "Performance",
  severity: "warning",

  description:
    "Find repeated direct render passes over the same collection expression",

  guidance: {
    explanation: "Each loop goes through the entire list again on every render. With a long list, that makes every render slower than it has to be",
    help: "Do all of the work in one loop, unless the second loop needs the first one to finish",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const component of context.model.functions) {
      if (!component.isComponent || !component.body) continue;

      const groups = new Map<
        string,
        { display: string; loops: SyntaxNode[] }
      >();

      for (const node of context.walk(component.body)) {
        if (
          node.type !== "for_statement" ||
          context.nearestFunction(node) !== component
        )
          continue;

        const collection = genericLoopCollection(node);

        if (!collection || collection === "{}") continue;

        const clause = node.namedChildren.find(
          (child) => child.type === "for_generic_clause",
        );

        const display =
          clause?.text
            .match(/\bin\s+(.+)$/s)?.[1]
            ?.trim()
            .replace(/\s+/g, " ") ?? collection;

        const group = groups.get(collection) ?? { display, loops: [] };
        group.loops.push(node);
        groups.set(collection, group);
      }

      for (const { display, loops: scans } of groups.values()) {
        // The most scans one render can run, since branches and early returns can rule each other out
        const loops = scans
          .map((_, index) => scans.slice(index + 1).reduce<SyntaxNode[]>(
            (run, loop) => run.some((earlier) => runExclusively(earlier, loop, component.node)) ? run : [...run, loop],
            [scans[index]],
          ))
          .reduce((longest, run) => run.length > longest.length ? run : longest);

        if (loops.length < 2) continue;

        const repeatedCollections = loops.map((loop) => {
          const clause = loop.namedChildren.find(
            (child) => child.type === "for_generic_clause",
          );

          return clause?.namedChildren.at(-1) ?? clause ?? loop;
        });

        diagnostics.push({
          node: repeatedCollections[1],
          highlights: repeatedCollections,
          message: `${display} is looped over ${loops.length} times per render`,
        });
      }
    }

    return diagnostics;
  },
};

export const rerenderStaticState: RuleDefinition = {
  id: "react-luau/rerender-static-state",
  category: "Performance",
  severity: "warning",

  description:
    "Find React state whose setter is never used and therefore cannot change",

  guidance: {
    explanation: "State that is never set keeps the value from the first render. If that value was made from props, it does not update when those props change",
    help: "Use a normal local. If you want to keep the first value on purpose, leave out the setter: local value = React.useState(...)",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const component of context.model.functions) {
      if (!component.isComponent || !component.body) continue;

      for (const binding of stateBindingsFor(context, component)) {
        if (binding.setterName === "_" || binding.setterName.startsWith("_"))
          continue;

        const setterRefs = identifierReferences(
          context,
          component,
          binding.setterName,
          binding.declaration,
        );

        if (setterRefs.length > 0) continue;

        const valueRefs = identifierReferences(
          context,
          component,
          binding.valueName,
          binding.declaration,
        );

        if (valueRefs.length === 0) continue;

        diagnostics.push({
          node:
            identifierNode(binding.declaration, binding.setterName) ??
            binding.declaration,

          message: `${binding.setterName} is never used, so ${binding.valueName} never changes`,
        });
      }
    }

    return diagnostics;
  },
};

function memoReturnsCurrentCell(
  call: SyntaxNode,
  context: RuleContext,
): boolean {
  const args = context.callArguments(call);
  const callback = args[0];
  const deps = args[1] && unwrapExpression(args[1]);

  if (
    !callback ||
    callback.type !== "function_definition" ||
    deps?.type !== "table_constructor" ||
    deps.namedChildren.length > 0
  )
    return false;

  const expression = singleReturnExpression(callback);

  if (!expression || expression.type !== "table_constructor") return false;

  const fields = expression.namedChildren.filter(
    (node) => node.type === "field",
  );

  return fields.length === 1 && fieldName(fields[0]) === "current";
}

export const preferUseRefForMutableCell: RuleDefinition = {
  id: "react-luau/prefer-use-ref-for-mutable-cell",
  category: "Hooks",
  severity: "suggestion",

  description:
    "Prefer useRef over useMemo-created tables that only emulate a mutable current cell",

  guidance: {
    explanation: "useMemo is only meant for results that can be calculated again. React is allowed to throw its result away, which would lose the value stored in it, but it always keeps a ref",
    help: "Use React.useRef(initialValue)",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      if (
        context.resolveCallPath(context.getCallPath(call) ?? "") !==
        "React.useMemo"
      )
        continue;

      if (!memoReturnsCurrentCell(call, context)) continue;

      const name = declaredNameForCall(call) ?? "This value";

      diagnostics.push({
        node: callNameNode(call),
        message: `${name} is a ref built with useMemo`,
      });
    }

    return diagnostics;
  },
};

const SEQUENCES = new Set(["ColorSequence.new", "NumberSequence.new"]);
const TABLE_BUILDERS = new Set(["table.clone", "table.create", "table.move"]);

function frameDrivenMapSources(context: RuleContext, receiver: SyntaxNode): boolean {
  if (knownBinding(context, receiver) === "frame") return true;

  const resolved = resolveLocalValue(context, receiver);
  const call = resolved?.returnIndex === 0 ? unwrapExpression(resolved.value) : null;

  if (call?.type !== "function_call" || reactApiPath(context, call) !== "React.joinBindings") return false;

  const table = context.callArguments(call)[0];

  return Boolean(
    table?.type === "table_constructor" &&
    table.namedChildren.some((field) => {
      const value = field.type === "field" ? field.childForFieldName("value") : null;
      return value && knownBinding(context, value) === "frame";
    }),
  );
}

function expensiveWork(context: RuleContext, callback: FunctionInfo): { node: SyntaxNode; label: string } | null {
  if (!callback.body) return null;

  for (const node of context.walk(callback.body)) {
    if (context.nearestFunction(node) !== callback) continue;

    if (node.type === "for_statement" || node.type === "while_statement" || node.type === "repeat_statement")
      return { node: node.children[0] ?? node, label: "runs a loop" };

    if (node.type !== "function_call") continue;

    const path = context.resolveCallPath(context.getCallPath(node) ?? "");

    if (TABLE_BUILDERS.has(path)) return { node: callNameNode(node), label: `calls ${path}` };

    const argument = context.callArguments(node)[0];

    // A few literal keypoints are cheap, a keypoint list built up in the callback is not
    if (SEQUENCES.has(path) && argument && unwrapExpression(argument).type === "identifier")
      return { node: callNameNode(node), label: `builds a ${path.split(".")[0]} from keypoints` };
  }

  return null;
}

export const noExpensiveBindingMap: RuleDefinition = {
  id: "react-luau/no-expensive-binding-map",
  category: "Performance",
  severity: "suggestion",
  description: "Keep maps of bindings that update every frame cheap",

  guidance: {
    explanation: "This binding changes every frame, so its map repeats the expensive work every frame too. That leaves less time for the rest of the game and can lower the frame rate",

    help: "Build the expensive part once, outside the map, and animate something cheap instead, such as UIGradient.Offset",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      const name = call.childForFieldName("name");
      const receiver = name?.type === "method_index_expression" && name.namedChildren.at(-1)?.text === "map" ? name.namedChildren[0] : null;
      const argument = context.callArguments(call)[0];
      const callback = argument && resolveLocalFunction(context, argument);

      if (!receiver || !callback || !frameDrivenMapSources(context, receiver)) continue;

      const work = expensiveWork(context, callback);
      if (!work) continue;

      diagnostics.push({
        node: name!.namedChildren.at(-1) ?? name!,
        highlights: [work.node],
        message: `This binding map ${work.label} every frame`,
      });
    }

    return diagnostics;
  },
};
