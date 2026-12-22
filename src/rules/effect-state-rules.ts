import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { nodeKey, normalizeExpressionText, rootIdentifier } from "../ast/walk";
import { resolveLocalFunction, unwrapExpression } from "../ast/local-values";
import { capturedNames, isPropertyName, loopBindingNames } from "../ast/captures";
import { freshValueKind, isRenderCreatedBinding } from "../ast/value-identity";
import { calledHookSummary } from "../ast/hook-returns";
import { resolveDependencyTable } from "./dependency-tables";
import { isPureCallPath } from "./exhaustive-deps";
import { readsRefCurrent } from "./forwarding-effects";
import { rendersWriteRef } from "./ref-rules";

import {
  callNameNode,
  containsIdentifier,
  containsUnshadowedIdentifier,
  declarationNames,
  dependencyExpressions,
  functionInfoForNode,
  isEffectPath,
  parseDependencyRoots,
  stateBindingsFor,
} from "./helpers";

const HOOKS_WITH_DEPS = new Set([
  "React.useEffect",
  "React.useLayoutEffect",
  "React.useMemo",
  "React.useCallback",
  "React.useImperativeHandle",
]);

function ownerForHook(
  context: RuleContext,
  call: SyntaxNode,
): FunctionInfo | null {
  const owner = context.nearestFunction(call);

  return owner && (owner.isComponent || owner.isHook) ? owner : null;
}

function effectCallbackWithoutDeps(
  context: RuleContext,
  call: SyntaxNode,
): SyntaxNode | null {
  const path = context.resolveCallPath(context.getCallPath(call) ?? "");

  if (!isEffectPath(path)) return null;

  const args = context.callArguments(call);
  const callback = args[0];

  if (callback?.type !== "function_definition") return null;

  if (args.length < 2 || args[1]?.type === "nil") return callback;

  return null;
}

function callbackAndDeps(
  context: RuleContext,
  call: SyntaxNode,
): { callback: SyntaxNode; deps: SyntaxNode } | null {
  const path = context.resolveCallPath(context.getCallPath(call) ?? "");
  const args = context.callArguments(call);

  if (path === "React.useImperativeHandle") {
    const callback = args[1];
    const deps = args[2] && unwrapExpression(args[2]);

    if (
      callback?.type === "function_definition" &&
      deps?.type === "table_constructor"
    )
      return { callback, deps };

    return null;
  }

  const callback = args[0];
  const deps = args[1] && unwrapExpression(args[1]);

  if (
    callback?.type === "function_definition" &&
    deps?.type === "table_constructor"
  )
    return { callback, deps };

  return null;
}

function directTopLevelCalls(
  context: RuleContext,
  callback: SyntaxNode,
): SyntaxNode[] {
  const info = functionInfoForNode(context, callback);

  if (!info?.body) return [];

  return info.body.namedChildren.filter(
    (child) => child.type === "function_call",
  );
}

const pureFunctions = new WeakMap<RuleContext, Map<number, boolean>>();

// A local function can run during render when it only computes: no writes outside itself and no calls that could yield
function isPureLocalFunction(
  context: RuleContext,
  fn: FunctionInfo,
  visiting: Set<number>,
): boolean {
  let cache = pureFunctions.get(context);

  if (!cache) {
    cache = new Map();
    pureFunctions.set(context, cache);
  }

  const key = nodeKey(fn.node);
  const cached = cache.get(key);

  if (cached !== undefined) return cached;
  if (visiting.has(key) || !fn.body) return false;

  visiting.add(key);

  const locals = new Set(fn.parameters);

  for (const node of context.walk(fn.body)) {
    if (node.type === "variable_declaration")
      for (const name of declarationNames(node)) locals.add(name);
    else if (node.type === "for_statement")
      for (const name of loopBindingNames(node)) locals.add(name);
  }

  let pure = true;

  for (const node of context.walk(fn.body)) {
    if (
      node.type === "function_definition" ||
      node.type === "function_declaration"
    ) {
      pure = false;
      break;
    }

    if (node.type === "function_call" && !isPureCall(context, node, visiting)) {
      pure = false;
      break;
    }

    if (
      (node.type !== "assignment_statement" &&
        node.type !== "update_statement") ||
      node.parent?.type === "variable_declaration"
    )
      continue;

    const targets =
      node.namedChildren.find((child) => child.type === "variable_list")
        ?.namedChildren ?? [];

    // Writing a field of a parameter changes the caller's table
    const writesOutside = targets.some((target) => {
      const root = rootIdentifier(target.text);
      if (!root || !locals.has(root)) return true;
      return target.type !== "identifier" && fn.parameters.includes(root);
    });

    if (writesOutside) {
      pure = false;
      break;
    }
  }

  visiting.delete(key);
  cache.set(key, pure);

  return pure;
}

function isPureCall(
  context: RuleContext,
  call: SyntaxNode,
  visiting = new Set<number>(),
): boolean {
  const rawPath = context.getCallPath(call);

  if (!rawPath) return false;

  if (isPureCallPath(normalizeExpressionText(context.resolveCallPath(rawPath))))
    return true;

  const name = callNameNode(call);
  const fn = name.type === "identifier" ? resolveLocalFunction(context, name) : null;

  return Boolean(fn && !fn.isHook && !fn.isComponent && isPureLocalFunction(context, fn, visiting));
}

// Render values a local function reads without taking them as arguments, through any local function it calls
function hiddenCalleeReads(
  context: RuleContext,
  node: SyntaxNode,
  available: Set<string>,
  seen = new Set<number>(),
): Set<string> {
  const reads = new Set<string>();

  for (const call of context.walk(node)) {
    if (call.type !== "function_call") continue;

    const name = callNameNode(call);
    const fn = name.type === "identifier" ? resolveLocalFunction(context, name) : null;

    if (!fn?.body || seen.has(fn.node.id)) continue;

    seen.add(fn.node.id);

    for (const captured of capturedNames(fn.node))
      if (available.has(captured)) reads.add(captured);

    for (const read of hiddenCalleeReads(context, fn.body, available, seen)) reads.add(read);
  }

  return reads;
}

// Values computed through calls only count when every call could run during render instead
function hasImpureCall(node: SyntaxNode, context: RuleContext): boolean {
  for (const child of context.walk(node)) {
    if (child.type === "function_call" && !isPureCall(context, child)) return true;
  }

  return false;
}

function hasExternalSubscription(
  node: SyntaxNode,
  context: RuleContext,
): boolean {
  for (const child of context.walk(node)) {
    if (child.type !== "function_call") continue;

    const path = context.getCallPath(child) ?? "";

    if (
      /:Connect$/.test(path) ||
      /BindToRenderStep$/.test(path) ||
      /:BindAction(?:AtPriority)?$/.test(path)
    )
      return true;
  }

  return false;
}

function setterCalledOutsideCallback(
  context: RuleContext,
  owner: FunctionInfo,
  callback: SyntaxNode,
  setterName: string,
): boolean {
  if (!owner.body) return false;

  for (const node of context.walk(owner.body)) {
    if (
      node.type !== "function_call" ||
      context.getCallPath(node) !== setterName
    )
      continue;

    if (
      node.startIndex >= callback.startIndex &&
      node.endIndex <= callback.endIndex
    )
      continue;

    return true;
  }

  return false;
}

function guaranteedRepeatedStateChange(
  argument: SyntaxNode,
  stateName: string,
  context: RuleContext,
): boolean {
  if (argument.type === "table_constructor") return true;

  if (argument.type === "function_definition") {
    const updater = functionInfoForNode(context, argument);
    const previousName = updater?.parameters[0];

    const returnStatement = updater?.body?.namedChildren.find(
      (child) => child.type === "return_statement",
    );

    const returnValue = returnStatement?.namedChildren[0];

    if (
      previousName &&
      returnValue &&
      guaranteedRepeatedStateChange(returnValue, previousName, context)
    )
      return true;

    return false;
  }

  const text = argument.text.trim();
  const escaped = stateName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  if (new RegExp(`^not\\s+${escaped}$`).test(text)) return true;

  if (
    new RegExp(
      `^${escaped}\\s*[+-]\\s*(?:[1-9]\\d*(?:\\.\\d+)?|0?\\.\\d*[1-9]\\d*)$`,
    ).test(text)
  )
    return true;

  if (
    new RegExp(
      `^(?:[1-9]\\d*(?:\\.\\d+)?|0?\\.\\d*[1-9]\\d*)\\s*\\+\\s*${escaped}$`,
    ).test(text)
  )
    return true;

  if (argument.type === "function_call") {
    const path = context.resolveCallPath(context.getCallPath(argument) ?? "");

    if (
      path === "table.clone" ||
      path === "table.create" ||
      path === "table.pack"
    )
      return true;
  }

  return false;
}

function isLiteral(node: SyntaxNode): boolean {
  return ["true", "false", "nil", "number", "string"].includes(unwrapExpression(node).type);
}

// `if source then setValue(...) end` as the effect's only work, with no branch that sets it back
function latchedSetterCalls(
  context: RuleContext,
  callback: SyntaxNode,
  setters: Map<string, string>,
): { condition: SyntaxNode; calls: SyntaxNode[] } | null {
  const statements = functionInfoForNode(context, callback)?.body?.namedChildren ?? [];
  const [statement] = statements;

  if (statements.length !== 1 || statement.type !== "if_statement") return null;

  const [condition, block, ...branches] = statement.namedChildren;

  if (!condition || block?.type !== "block" || branches.length > 0) return null;

  const calls = block.namedChildren;

  if (
    calls.length === 0 ||
    !calls.every(
      (call) =>
        call.type === "function_call" &&
        setters.has(context.getCallPath(call) ?? ""),
    )
  )
    return null;

  return { condition, calls };
}

// Whether render computes the name from the state itself, so the state is part of a feedback loop
function dependsOnState(
  context: RuleContext,
  owner: FunctionInfo,
  name: string,
  stateName: string,
  seen = new Set<string>(),
): boolean {
  if (seen.has(name)) return false;
  seen.add(name);

  for (const statement of owner.body?.namedChildren ?? []) {
    if (statement.type !== "variable_declaration" || !declarationNames(statement).includes(name)) continue;

    const value = statement.namedChildren.find((child) => child.type === "assignment_statement")
      ?.namedChildren.find((child) => child.type === "expression_list");
    if (!value) continue;

    for (const node of context.walk(value)) {
      if (node.type !== "identifier" || isPropertyName(node)) continue;
      if (node.text === stateName || dependsOnState(context, owner, node.text, stateName, seen)) return true;
    }
  }

  return false;
}

// `if not state then return end` before the update stops the effect once the state settles
function returnsEarlyOnState(
  context: RuleContext,
  callback: SyntaxNode,
  setterCall: SyntaxNode,
  stateName: string,
): boolean {
  const statements = functionInfoForNode(context, callback)?.body?.namedChildren ?? [];

  return statements.some((statement) => {
    if (statement.type !== "if_statement" || statement.endIndex > setterCall.startIndex) return false;
    const condition = statement.childForFieldName("condition");
    const consequence = statement.childForFieldName("consequence");
    return consequence?.namedChildren.at(-1)?.type === "return_statement" && containsIdentifier(condition, stateName, context);
  });
}

export const noDerivedStateEffect: RuleDefinition = {
  id: "react-luau/no-derived-state-effect",
  category: "Effects",
  severity: "warning",

  description:
    "Avoid copying render-known derived values into state from an effect",

  guidance: {
    explanation: "The component renders with the old value first, then renders again once the effect sets the new one. That is an extra render, and the UI is briefly out of date",
    help: "Calculate the value during render and remove the state and the effect. Wrap it in useMemo if the calculation is slow",
    caveat: "Keep the state if the delay is on purpose, for example to debounce or animate",
  },

  run(context) {
    const diagnostics = [];

    for (const call of context.findCalls()) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");

      if (!isEffectPath(path)) continue;

      const owner = ownerForHook(context, call);
      const parts = callbackAndDeps(context, call);

      if (!owner || !parts) continue;

      if (hasExternalSubscription(parts.callback, context)) continue;

      const available =
        context.model.componentLocals.get(nodeKey(owner.node)) ??
        new Set(owner.parameters);

      const bindings = stateBindingsFor(context, owner);

      const setterToValue = new Map(
        bindings.map((binding) => [binding.setterName, binding.valueName]),
      );

      for (const setterCall of directTopLevelCalls(context, parts.callback)) {
        const setter = context.getCallPath(setterCall) ?? "";
        const targetState = setterToValue.get(setter);

        if (!targetState) continue;

        // If the setter is also used by handlers or other effects, the state has independent
        // ownership and is not merely a render-known derived copy.
        if (setterCalledOutsideCallback(context, owner, parts.callback, setter))
          continue;

        const argument = context.callArguments(setterCall)[0];

        if (
          !argument ||
          argument.type === "function_definition" ||
          readsRefCurrent(context, argument) ||
          hasImpureCall(argument, context)
        )
          continue;

        const sourceNames = [...available].filter(
          (name) =>
            name !== targetState &&
            containsUnshadowedIdentifier(argument, name, context, owner),
        );

        if (sourceNames.length === 0) continue;
        if (sourceNames.some((name) => dependsOnState(context, owner, name, targetState))) continue;

        // A helper that reads values the list leaves out makes the effect a deliberate snapshot
        const listed = parseDependencyRoots(parts.deps);
        const hidden = [...hiddenCalleeReads(context, argument, available)];

        if (hidden.some((name) => !listed.has(name))) continue;

        diagnostics.push({
          node: callNameNode(setterCall),
          message: `${setter}() stores a value derived from ${sourceNames.slice(0, 3).join(", ")} inside an effect`,
          summary: `${targetState} can be calculated during render`,

          fixPreview: {
            kind: "pattern" as const,
            before: setterCall.sourceText,
            after: `local ${targetState} = ${argument.sourceText}`,
            note: `Remove the useState line for ${targetState} too, and the effect if it does nothing else`,
          },
        });
      }

      const latch = latchedSetterCalls(context, parts.callback, setterToValue);

      for (const setterCall of latch?.calls ?? []) {
        const setter = context.getCallPath(setterCall) ?? "";
        const targetState = setterToValue.get(setter)!;
        const argument = context.callArguments(setterCall)[0];

        if (
          !latch ||
          !argument ||
          argument.type === "function_definition" ||
          // A constant that is never reset records that something happened, which render can't work out
          isLiteral(argument) ||
          readsRefCurrent(context, argument) ||
          readsRefCurrent(context, latch.condition) ||
          hasImpureCall(argument, context) ||
          hasImpureCall(latch.condition, context) ||
          setterCalledOutsideCallback(context, owner, parts.callback, setter) ||
          containsUnshadowedIdentifier(argument, targetState, context, owner) ||
          containsUnshadowedIdentifier(latch.condition, targetState, context, owner)
        )
          continue;

        const sourceNames = [...available].filter(
          (name) =>
            name !== targetState &&
            (containsUnshadowedIdentifier(argument, name, context, owner) ||
              containsUnshadowedIdentifier(latch.condition, name, context, owner)),
        );

        if (sourceNames.length === 0) continue;

        const listed = parseDependencyRoots(parts.deps);
        const hidden = [...hiddenCalleeReads(context, latch.condition, available), ...hiddenCalleeReads(context, argument, available)];

        if (hidden.some((name) => !listed.has(name))) continue;

        const sources = sourceNames.slice(0, 3).join(", ");
        const condition = latch.condition.sourceText.trim();
        const shown = condition.length <= 40 && !condition.includes("\n") ? `\`${condition}\`` : "its condition";

        diagnostics.push({
          node: callNameNode(setterCall),
          severity: "suggestion" as const,
          message: `${setter}() copies a value derived from ${sources} into state only while ${shown} holds, so ${targetState} keeps its old value once that stops`,
          explanation: `Nothing sets ${targetState} when ${shown} stops holding, so it no longer follows ${sources}. Keeping the last value on purpose, for example for an exit animation, is fine`,
          help: `Calculate ${targetState} during render instead, or reset it in the effect when ${shown} stops holding`,
        });
      }
    }

    return diagnostics;
  },
};

export const noSelfUpdatingEffect: RuleDefinition = {
  id: "react-luau/no-self-updating-effect",
  category: "Effects",
  severity: "warning",

  description:
    "Effects should not unconditionally update state in a way that schedules themselves again",

  guidance: {
    explanation: "The effect changes the value that makes it run, so it runs again and the component can keep rerendering forever",
    help: "Move the update to the event that should cause it, or calculate the value during render. If it has to stay in the effect, only set the state when the value is really different",
  },

  run(context) {
    const diagnostics = [];

    for (const call of context.findCalls()) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");

      if (!isEffectPath(path)) continue;

      const owner = ownerForHook(context, call);

      if (!owner) continue;

      const parts = callbackAndDeps(context, call);

      if (parts) {
        const deps = parseDependencyRoots(parts.deps);

        for (const binding of stateBindingsFor(context, owner)) {
          if (!deps.has(binding.valueName)) continue;

          for (const setterCall of directTopLevelCalls(
            context,
            parts.callback,
          )) {
            if (
              context.getCallPath(setterCall) !== binding.setterName ||
              returnsEarlyOnState(context, parts.callback, setterCall, binding.valueName)
            )
              continue;

            diagnostics.push({
              node: callNameNode(setterCall),
              message: `${binding.setterName}() updates ${binding.valueName}, which is also in this effect's dependency table`,
            });
          }
        }

        continue;
      }

      const callback = effectCallbackWithoutDeps(context, call);

      if (!callback) continue;

      for (const binding of stateBindingsFor(context, owner)) {
        for (const setterCall of directTopLevelCalls(context, callback)) {
          if (context.getCallPath(setterCall) !== binding.setterName) continue;

          const argument = context.callArguments(setterCall)[0];

          if (
            !argument ||
            !guaranteedRepeatedStateChange(argument, binding.valueName, context)
          )
            continue;

          diagnostics.push({
            node: callNameNode(setterCall),
            message: `${binding.setterName}() unconditionally changes ${binding.valueName} in an effect that runs after every render`,
            help: "Give the effect a dependency table, or move the update to the event that should cause it",
          });
        }
      }
    }

    return diagnostics;
  },
};

export const noEffectWithFreshDeps: RuleDefinition = {
  id: "react-luau/no-effect-with-fresh-deps",
  category: "Hooks",
  severity: "error",

  description:
    "Dependency tables should not contain reference values recreated during render",

  guidance: {
    explanation: "Tables and functions are only equal to themselves, so one created during render is new every time. The hook then runs on every render, as if it had no dependency table",
    help: "Create it inside the hook and list the plain values it uses, or move it outside the component if it uses none. Use useMemo or useCallback when other code needs it too",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    const report = (path: string, deps: SyntaxNode, owner: FunctionInfo) => {
      for (const dependency of dependencyExpressions(deps)) {
        const kind = freshValueKind(context, dependency, owner)
          ?? (isRenderCreatedBinding(context, dependency, owner) ? "binding" : null);

        if (!kind) continue;

        const label =
          dependency.type === "identifier" ? ` ${dependency.text}` : "";

        diagnostics.push({
          node: dependency,
          message: `${path} depends on${label || " an inline value"} that can be a new ${kind} when the component renders`,
        });
      }
    };

    for (const call of context.findCalls()) {
      const rawPath = context.getCallPath(call) ?? "";
      const path = context.resolveCallPath(rawPath);
      const owner = ownerForHook(context, call);

      if (!owner) continue;

      if (HOOKS_WITH_DEPS.has(path)) {
        const parts = callbackAndDeps(context, call);
        if (parts) report(path, parts.deps, owner);
        continue;
      }

      // Custom hooks that hand an argument to React as dependencies get the same check
      if (path.startsWith("React.") || !/^use[A-Z0-9_]/.test(path.split(/[.:]/).at(-1) ?? "")) continue;

      const forwarding = calledHookSummary(call, context)?.forwardsDeps;
      const args = context.callArguments(call);

      for (const index of forwarding?.deps ?? []) {
        const deps = resolveDependencyTable(context, args[index]);
        if (deps) report(rawPath, deps, owner);
      }
    }

    return diagnostics;
  },
};

export const noMutableInDeps: RuleDefinition = {
  id: "react-luau/no-mutable-in-deps",
  category: "Hooks",
  severity: "error",

  description:
    "Mutable ref.current values do not belong in hook dependency tables",

  guidance: {
    explanation: "Changing ref.current does not cause a render, so React never compares the new value and the hook does not run again",
    help: "Remove it from the table and read ref.current inside the hook. Keep the value in state if the hook has to run when it changes",
  },

  run(context) {
    const diagnostics = [];

    for (const call of context.findCalls()) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");

      if (!HOOKS_WITH_DEPS.has(path)) continue;

      const owner = ownerForHook(context, call);
      const parts = callbackAndDeps(context, call);

      if (!owner || !parts) continue;

      const refs =
        context.model.refVariablesByFunction.get(nodeKey(owner.node)) ??
        new Set<string>();

      for (const dependency of dependencyExpressions(parts.deps)) {
        const root = rootIdentifier(dependency.text);

        if (!root || !refs.has(root)) continue;

        if (
          !new RegExp(
            `^${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\.\\s*current\\b`,
          ).test(dependency.text.trim())
        )
          continue;

        if (rendersWriteRef(owner, root, context)) continue;

        diagnostics.push({
          node: dependency,
          message: `${dependency.sourceText.trim()} can change without a render, so listing it does not make the hook run again`,
        });
      }
    }

    return diagnostics;
  },
};
