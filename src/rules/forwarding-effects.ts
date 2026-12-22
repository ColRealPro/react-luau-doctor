import { capturedNames, isLocallyBoundOccurrence, isPropertyName, runtimeDescendants } from "../ast/captures";
import { isUnboundIdentifier, localValueBinding, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { sameNode } from "../ast/walk";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition, StateBinding } from "../types";

import {
  callNameNode,
  dependencyExpressions,
  functionInfoForNode,
  identifierNode,
  isBindingShadowedBetween,
  isEffectPath,
  isNameShadowedBetween,
  stateBindingsFor,
} from "./helpers";

interface EffectParts {
  call: SyntaxNode;
  callback: FunctionInfo;
  deps: SyntaxNode[];
}

function effectParts(context: RuleContext, call: SyntaxNode): EffectParts | null {
  if (!isEffectPath(context.resolveCallPath(context.getCallPath(call) ?? ""))) return null;

  const [callbackNode, rawDeps] = context.callArguments(call);
  const deps = rawDeps && unwrapExpression(rawDeps);
  const callback = functionInfoForNode(context, callbackNode?.type === "function_definition" ? callbackNode : null);

  if (!callback?.body || deps?.type !== "table_constructor") return null;

  return { call, callback, deps: dependencyExpressions(deps) };
}

interface Forwarding {
  calls: SyntaxNode[];
  conditions: SyntaxNode[];
}

// Statements that are only calls, possibly under if branches, and the conditions that pick them
function forwardingStatements(block: SyntaxNode, result: Forwarding = { calls: [], conditions: [] }): Forwarding | null {
  for (const statement of block.namedChildren) {
    if (statement.type === "function_call") {
      result.calls.push(statement);
      continue;
    }

    if (statement.type !== "if_statement") return null;

    for (const part of [statement, ...statement.namedChildren.filter((child) => child.type === "elseif_statement" || child.type === "else_statement")]) {
      const condition = part.childForFieldName("condition");
      if (condition) result.conditions.push(condition);

      const body = part.namedChildren.find((child) => child.type === "block");
      if (body && !forwardingStatements(body, result)) return null;
    }
  }

  return result;
}

function returnsFromCallback(context: RuleContext, callback: FunctionInfo): boolean {
  return [...context.walk(callback.body!)].some(
    (node) => node.type === "return_statement" && context.nearestFunction(node) === callback,
  );
}

function hasFunctionArgument(context: RuleContext, call: SyntaxNode): boolean {
  return context.callArguments(call).some((argument) => unwrapExpression(argument).type === "function_definition");
}

// `props.field`, or a local holding it such as `local onChange = props.onChange`
function propField(context: RuleContext, owner: FunctionInfo, expression: SyntaxNode): string | null {
  const propsName = owner.parameters[0];
  if (!propsName) return null;

  let node = unwrapExpression(expression);

  if (node.type === "identifier") {
    const resolved = resolveLocalValue(context, node);
    if (!resolved || resolved.returnIndex !== 0) return null;
    node = unwrapExpression(resolved.value);
  }

  if (node.type === "binary_expression" && node.children.some((child) => child.type === "or"))
    node = unwrapExpression(node.childForFieldName("left") ?? node);

  if (node.type !== "dot_index_expression") return null;

  const table = node.childForFieldName("table");
  const field = node.childForFieldName("field");

  if (table?.type !== "identifier" || table.text !== propsName || !field) return null;
  if (localValueBinding(context, table) !== null || isNameShadowedBetween(table, owner, propsName)) return null;
  if (!isInside(table, owner.node)) return null;

  return field.text;
}

function isInside(node: SyntaxNode, ancestor: SyntaxNode): boolean {
  return ancestor.startIndex <= node.startIndex && node.endIndex <= ancestor.endIndex;
}

function propLabel(context: RuleContext, owner: FunctionInfo, expression: SyntaxNode): string {
  const field = propField(context, owner, expression);
  return field ? `${owner.parameters[0]}.${field}` : expression.sourceText;
}

// Every value the callback reads from outside comes from props, apart from globals like `math`
function readsOnlyProps(context: RuleContext, owner: FunctionInfo, callback: FunctionInfo): boolean {
  const propsName = owner.parameters[0];
  const captured = capturedNames(callback.node);

  for (const node of runtimeDescendants(callback.node)) {
    if (node.type !== "identifier" || !captured.has(node.text) || isPropertyName(node)) continue;
    if (isLocallyBoundOccurrence(node, callback.node, node.text)) continue;

    if (node.text === propsName) {
      const parent = node.parent;
      if (parent?.type !== "dot_index_expression" || !sameNode(parent.childForFieldName("table"), node)) return false;
      if (propField(context, owner, parent) === null) return false;
      continue;
    }

    if (isUnboundIdentifier(context, node)) continue;
    if (propField(context, owner, node) === null) return false;
  }

  return true;
}

export const noParentSyncEffect: RuleDefinition = {
  id: "react-luau/no-parent-sync-effect",
  category: "Effects",
  severity: "warning",
  description: "Effects should not pass a prop straight back to the parent through a prop callback",

  guidance: {
    explanation:
      "The parent already has every prop it passes. An effect that hands one back through a callback runs a render late, and it runs in every child that receives the same prop, so those children overwrite each other's calls",
    help: "Make the call in the event handler that changes the prop, in the parent or wherever it is set",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      const parts = effectParts(context, call);
      if (!parts || parts.deps.length === 0) continue;

      const owner = context.nearestFunction(call);
      if (!owner?.isComponent || !owner.parameters[0]) continue;

      const { callback, deps } = parts;

      if (callback.parameters.length > 0 || returnsFromCallback(context, callback)) continue;

      const forwarding = forwardingStatements(callback.body!);
      if (!forwarding || forwarding.calls.length === 0) continue;

      const callees = forwarding.calls.map((forwarded) => callNameNode(forwarded));
      if (!callees.every((callee) => callee.type !== "method_index_expression" && propField(context, owner, callee) !== null))
        continue;

      // A bare notification like `props.onOpened()` is an event the parent subscribes to, not a value sync
      if (!forwarding.calls.some((forwarded) => context.callArguments(forwarded).length > 0)) continue;
      if (forwarding.calls.some((forwarded) => hasFunctionArgument(context, forwarded))) continue;

      const depFields = deps.map((dependency) => propField(context, owner, dependency));
      if (depFields.some((field) => field === null)) continue;

      const calledFields = new Set(callees.map((callee) => propField(context, owner, callee)));
      const valueDeps = deps.filter((_, index) => !calledFields.has(depFields[index]));
      if (valueDeps.length === 0) continue;

      if (!readsOnlyProps(context, owner, callback)) continue;

      const calleeLabels = [...new Set(callees.map((callee) => propLabel(context, owner, callee)))];
      const valueLabels = [...new Set(valueDeps.map((dependency) => propLabel(context, owner, dependency)))];
      const callee = calleeLabels.join(" and ");
      const value = valueLabels.join(" and ");

      diagnostics.push({
        node: callNameNode(forwarding.calls[0]),
        highlights: valueDeps,
        message: `This effect passes ${value} back to the parent through ${callee} after render`,
        summary: `Call ${callee} where ${value} changes`,
        explanation: `The parent already owns ${value}. Calling ${callee} from an effect happens a render late and runs in every component that receives the same ${value}, so they overwrite each other and the last one wins`,
        help: `Call ${callee} in the event handler that changes ${value} and remove this effect`,
      });
    }

    return diagnostics;
  },
};

function isIdentifierRead(node: SyntaxNode, name: string): boolean {
  return node.type === "identifier" && node.text === name && !isPropertyName(node);
}

function containsRead(context: RuleContext, node: SyntaxNode, name: string): boolean {
  return [...context.walk(node)].some((child) => isIdentifierRead(child, name));
}

function effectContaining(context: RuleContext, node: SyntaxNode, owner: FunctionInfo): EffectParts | null {
  let current = node.parent;

  while (current && !sameNode(current, owner.node)) {
    if (current.type === "function_call") {
      const parts = effectParts(context, current);
      if (parts && context.nearestFunction(current) === owner) return parts;
    }

    current = current.parent;
  }

  return null;
}

export function readsRefCurrent(context: RuleContext, node: SyntaxNode): boolean {
  return [...context.walk(node)].some(
    (child) => child.type === "dot_index_expression" && child.childForFieldName("field")?.text === "current",
  );
}

function setterCallsOutside(context: RuleContext, owner: FunctionInfo, setterName: string, inside: SyntaxNode): SyntaxNode[] {
  return [...context.walk(owner.body!)].filter(
    (node) => node.type === "function_call" && context.getCallPath(node) === setterName && !isInside(node, inside),
  );
}

const COMPARISONS = new Set(["==", "~=", "<", "<=", ">", ">="]);

export function isBooleanExpression(node: SyntaxNode): boolean {
  const value = unwrapExpression(node);

  if (value.type === "true" || value.type === "false") return true;
  if (value.type === "unary_expression") return value.children.some((child) => child.type === "not");
  if (value.type !== "binary_expression") return false;
  if (value.children.some((child) => COMPARISONS.has(child.type))) return true;

  const left = value.childForFieldName("left");
  const right = value.childForFieldName("right");

  return (
    value.children.some((child) => child.type === "and" || child.type === "or") &&
    Boolean(left && right && isBooleanExpression(left) && isBooleanExpression(right))
  );
}

function isFlagState(binding: StateBinding, sets: SyntaxNode[], context: RuleContext): boolean {
  if (binding.initializer && isBooleanExpression(binding.initializer)) return true;

  return sets.every((set) => {
    const argument = context.callArguments(set)[0];
    return Boolean(argument && isBooleanExpression(argument));
  });
}

export const noStateRelayEffect: RuleDefinition = {
  id: "react-luau/no-state-relay-effect",
  category: "Effects",
  severity: "warning",
  description: "State should not exist only so an effect can pass it on to another call",

  guidance: {
    explanation:
      "When a state value is only read by one effect that hands it to another setter or callback, each update costs an extra render. Setting the same value again does not run the effect, so that update is dropped",
    help: "Make the call directly where the state is set and remove the state and the effect",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];
    const ownerBindings = new Map<FunctionInfo, StateBinding[]>();

    for (const binding of context.model.stateBindings) {
      const owner = binding.owner;
      if (!owner?.body || !(owner.isComponent || owner.isHook) || binding.valueName.startsWith("_")) continue;

      const reads = [...context.walk(owner.body)].filter(
        (node) =>
          isIdentifierRead(node, binding.valueName) &&
          !isInside(node, binding.declaration) &&
          !isBindingShadowedBetween(node, owner, binding.valueName, binding.declaration),
      );

      if (reads.length === 0) continue;

      const effect = effectContaining(context, reads[0], owner);
      if (!effect || !reads.every((read) => isInside(read, effect.call))) continue;

      const { callback, deps } = effect;

      const called = new Set([...context.walk(callback.body!)]
        .filter((node) => node.type === "function_call")
        .map((node) => context.getCallPath(node) ?? ""));
      const inputs = deps.filter((dependency) => !called.has(dependency.text.replace(/\s+/g, "")));

      // Dependencies other than the functions it calls mean the effect combines inputs rather than relaying one
      if (inputs.length !== 1 || inputs[0].type !== "identifier" || inputs[0].text !== binding.valueName) continue;
      if (callback.parameters.length > 0 || returnsFromCallback(context, callback) || readsRefCurrent(context, callback.node))
        continue;

      const forwarding = forwardingStatements(callback.body!);
      if (!forwarding || forwarding.calls.length === 0) continue;

      const targets = forwarding.calls.map((forwarded) => context.getCallPath(forwarded) ?? "");

      if (targets.includes(binding.setterName)) continue;
      if (forwarding.calls.some((forwarded) => hasFunctionArgument(context, forwarded))) continue;

      if (
        !forwarding.calls.every((forwarded) =>
          context.callArguments(forwarded).some((argument) => containsRead(context, argument, binding.valueName)),
        )
      )
        continue;

      const sets = setterCallsOutside(context, owner, binding.setterName, effect.call);
      if (sets.length === 0) continue;

      // A flag usually matters only when it flips, so skipping repeated values is the point
      if (isFlagState(binding, sets, context)) continue;

      if (!ownerBindings.has(owner)) ownerBindings.set(owner, stateBindingsFor(context, owner));
      const localSetters = new Map(ownerBindings.get(owner)!.map((candidate) => [candidate.setterName, candidate]));

      // Another state set only here is a derived copy, which no-derived-state-effect reports
      if (
        targets.some(
          (target) => localSetters.has(target) && setterCallsOutside(context, owner, target, callback.node).length === 0,
        )
      )
        continue;

      const targetText = [...new Set(targets)].map((target) => `${target}()`).join(" and ");
      const state = binding.valueName;

      diagnostics.push({
        node: identifierNode(binding.declaration, state) ?? binding.declaration,
        highlights: forwarding.calls.map((forwarded) => callNameNode(forwarded)),
        message: `${state} only exists so an effect can pass it to ${targetText}`,
        summary: `Call ${targetText} where ${binding.setterName} is called`,
        explanation: `Each ${binding.setterName}() call renders once before the effect passes ${state} on. Setting ${state} to the value it already has does not run the effect, so that update never reaches ${targetText}`,
        help: `Call ${targetText} directly where ${binding.setterName}() is called and remove ${state} and the effect`,
        caveat: "The effect also runs once on mount with the initial value. Keep that call in a mount effect if it matters",
      });
    }

    return diagnostics;
  },
};
