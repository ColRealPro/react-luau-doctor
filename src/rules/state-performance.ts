import type { SyntaxNode } from "../syntax";

import type {
  DiagnosticInput,
  FunctionInfo,
  RuleContext,
  RuleDefinition,
  StateBinding,
} from "../types";

import { rootIdentifier, sameNode } from "../ast/walk";
import { moduleScope, possibleFunctions, returnedValues } from "../ast/called-code";
import { unwrapExpression } from "../ast/local-values";
import { copiedArguments, isPlainTable, returnsPlainTable } from "../ast/table-results";

import {
  assignmentTargetNode,
  callNameNode,
  containsUnshadowedIdentifier,
  fieldValue,
  identifierNode,
  isBindingShadowedBetween,
  isTableKeyName,
  stateBindingsFor,
} from "./helpers";

import {
  mightMutateParameters,
  mutatedParameterIndexesForCall,
  mutationOriginForExpression,
} from "./parameter-mutations";

const TRIVIAL_INITIALIZER_PATHS = new Set([
  "tostring",
  "tonumber",
  "type",
  "typeof",
  "math.abs",
  "math.ceil",
  "math.floor",
  "math.max",
  "math.min",
  "math.round",
  "string.lower",
  "string.upper",
  "string.format",
  "table.pack",
  "Vector2.new",
  "Vector3.new",
  "Vector2int16.new",
  "Vector3int16.new",
  "UDim.new",
  "UDim2.new",
  "UDim2.fromOffset",
  "UDim2.fromScale",
  "CFrame.new",
  "Color3.new",
  "Color3.fromRGB",
  "Color3.fromHSV",
  "Rect.new",
  "NumberRange.new",
  "TweenInfo.new",
]);

function isTrivialInitializerPath(path: string): boolean {
  return (
    TRIVIAL_INITIALIZER_PATHS.has(path) || /(?:^|[.:])getValue$/i.test(path)
  );
}

function isNestedFunctionFromOwner(
  context: RuleContext,
  node: SyntaxNode,
  owner: FunctionInfo,
): boolean {
  const nearest = context.nearestFunction(node);

  return Boolean(nearest && nearest !== owner);
}

function callsSetter(
  context: RuleContext,
  owner: FunctionInfo,
  setterName: string,
): boolean {
  if (!owner.body) return false;

  for (const call of context.walk(owner.body)) {
    if (
      call.type === "function_call" &&
      context.getCallPath(call) === setterName
    )
      return true;
  }

  return false;
}

function isIdentifierRead(node: SyntaxNode, name: string): boolean {
  if (node.type !== "identifier" || node.text !== name) return false;

  const parent = node.parent;

  if (
    parent?.type === "dot_index_expression" &&
    sameNode(parent.childForFieldName("field"), node)
  )
    return false;

  if (
    parent?.type === "method_index_expression" &&
    sameNode(parent.namedChildren.at(-1), node)
  )
    return false;

  return !isTableKeyName(node);
}

function readsOnly(context: RuleContext, expression: SyntaxNode, name: string): boolean {
  const names = [...context.walk(expression)].filter((node) => node.type === "identifier");
  return names.length > 0 && names.every((node) => node.text === name);
}

// Setting state to its own next value, like `count + 1`, or to an empty table stores nothing worth reading,
// so when nothing else reads the value its only purpose is another render
function onlyForcesRender(context: RuleContext, owner: FunctionInfo, binding: StateBinding): boolean {
  const updates: SyntaxNode[] = [];

  for (const call of context.walk(owner.body!)) {
    if (call.type !== "function_call" || context.getCallPath(call) !== binding.setterName) continue;

    const [argument] = context.callArguments(call);
    const next = argument && unwrapExpression(argument);
    if (!next) return false;

    if (next.type === "function_definition") {
      const parameter = context.model.functionByNode.get(next.id)?.parameters[0];
      const returned = returnedValues(next, context);
      if (!parameter || !returned.every((value) => value && readsOnly(context, value, parameter))) return false;
    } else if (!(next.type === "table_constructor" && next.namedChildren.length === 0) && !readsOnly(context, next, binding.valueName)) {
      return false;
    }

    updates.push(next);
  }

  return [...context.walk(owner.body!)].every((node) =>
    !isIdentifierRead(node, binding.valueName) ||
    [binding.declaration, ...updates].some((range) => node.startIndex >= range.startIndex && node.endIndex <= range.endIndex));
}

function isElementExpression(
  context: RuleContext,
  expression: SyntaxNode | null | undefined,
): boolean {
  if (!expression) return false;

  const node = unwrapExpression(expression);

  if (node.type === "function_call")
    return (
      context.resolveCallPath(context.getCallPath(node) ?? "") ===
      "React.createElement"
    );

  if (node.type === "binary_expression")
    return (
      isElementExpression(context, node.childForFieldName("left")) ||
      isElementExpression(context, node.childForFieldName("right"))
    );

  if (node.type === "if_expression")
    return [
      node,
      ...node.namedChildren.filter((child) =>
        ["elseif_clause", "else_clause"].includes(child.type),
      ),
    ].some((branch) =>
      isElementExpression(context, branch.childForFieldName("consequence")),
    );

  return false;
}

// Render props such as withStyle(function(style) ... end) or a function passed as children
// return elements, so React calls them while rendering
function returnsElement(context: RuleContext, fn: FunctionInfo): boolean {
  if (!fn.body) return false;

  for (const statement of context.walk(fn.body)) {
    if (
      statement.type !== "return_statement" ||
      context.nearestFunction(statement) !== fn
    )
      continue;

    const values = statement.namedChildren.find(
      (child) => child.type === "expression_list",
    )?.namedChildren;

    if (values?.some((value) => isElementExpression(context, value)))
      return true;
  }

  return false;
}

function renderReachableNestedFunctions(
  context: RuleContext,
  owner: FunctionInfo,
): Set<FunctionInfo> {
  const reachable = new Set<FunctionInfo>();

  if (!owner.body) return reachable;

  const byName = new Map<string, FunctionInfo>();

  for (const fn of context.model.functions) {
    if (!fn.name || fn === owner) continue;

    let current = fn.node.parent;

    while (current) {
      const parentInfo = context.model.functionByNode.get(current.id);

      if (parentInfo) {
        if (parentInfo === owner) byName.set(fn.name, fn);

        break;
      }

      current = current.parent;
    }
  }

  const pending: FunctionInfo[] = [];

  const addByName = (name: string | undefined) => {
    if (!name) return;

    const fn = byName.get(name);

    if (!fn || reachable.has(fn)) return;

    reachable.add(fn);
    pending.push(fn);
  };

  for (const fn of context.model.functions) {
    if (
      fn !== owner &&
      !reachable.has(fn) &&
      fn.node.startIndex >= owner.body.startIndex &&
      fn.node.endIndex <= owner.body.endIndex &&
      returnsElement(context, fn)
    ) {
      reachable.add(fn);
      pending.push(fn);
    }
  }

  for (const call of context.walk(owner.body)) {
    if (
      call.type !== "function_call" ||
      context.nearestFunction(call) !== owner
    )
      continue;

    const path = context.getCallPath(call) ?? "";
    const resolved = context.resolveCallPath(path);

    if (resolved === "React.createElement")
      addByName(context.callArguments(call)[0]?.text.trim());
    else addByName(path);
  }

  while (pending.length > 0) {
    const fn = pending.pop()!;

    if (!fn.body) continue;

    for (const call of context.walk(fn.body)) {
      if (call.type !== "function_call" || context.nearestFunction(call) !== fn)
        continue;

      const path = context.getCallPath(call) ?? "";
      const resolved = context.resolveCallPath(path);

      if (resolved === "React.createElement")
        addByName(context.callArguments(call)[0]?.text.trim());
      else addByName(path);
    }
  }

  return reachable;
}

function directlyReadsValue(
  context: RuleContext,
  owner: FunctionInfo,
  binding: StateBinding,
): boolean {
  if (!owner.body) return false;

  for (const node of context.walk(owner.body)) {
    if (!isIdentifierRead(node, binding.valueName)) continue;

    if (
      node.startIndex >= binding.declaration.startIndex &&
      node.endIndex <= binding.declaration.endIndex
    )
      continue;

    if (isNestedFunctionFromOwner(context, node, owner)) continue;

    if (
      isBindingShadowedBetween(
        node,
        owner,
        binding.valueName,
        binding.declaration,
      )
    )
      continue;

    return true;
  }

  for (const fn of renderReachableNestedFunctions(context, owner)) {
    if (!fn.body) continue;

    for (const node of context.walk(fn.body)) {
      if (
        isIdentifierRead(node, binding.valueName) &&
        !isBindingShadowedBetween(
          node,
          owner,
          binding.valueName,
          binding.declaration,
        )
      )
        return true;
    }
  }

  return false;
}

// A Binding:map built during render captures the value, so the state is what rebuilds the mapping
function readsInRenderBindingMap(
  context: RuleContext,
  owner: FunctionInfo,
  binding: StateBinding,
): boolean {
  if (!owner.body) return false;

  for (const node of context.walk(owner.body)) {
    if (!isIdentifierRead(node, binding.valueName)) continue;

    if (isBindingShadowedBetween(node, owner, binding.valueName, binding.declaration))
      continue;

    let mapper: SyntaxNode | null = node.parent;

    while (mapper && mapper.type !== "function_definition") mapper = mapper.parent;

    const call = mapper?.parent?.type === "arguments" ? mapper.parent.parent : null;
    const name = call?.type === "function_call" ? call.childForFieldName("name") : null;

    if (
      call &&
      name?.type === "method_index_expression" &&
      name.namedChildren.at(-1)?.text === "map" &&
      context.nearestFunction(call) === owner
    )
      return true;
  }

  return false;
}

function isPlainTableState(
  binding: StateBinding,
  context: RuleContext,
): boolean {
  if (!binding.initializer) return true;

  const scope = moduleScope(context);
  const initializers = possibleFunctions(binding.initializer, scope);

  return initializers.length > 0
    ? initializers.every((initializer) => returnsPlainTable(initializer, initializer.scope))
    : isPlainTable(binding.initializer, scope);
}

type CallbackLifetime =
  "long-lived" | "custom-hook" | "render-handler" | "unknown";

function callbackLifetime(
  context: RuleContext,
  call: SyntaxNode,
  owner: FunctionInfo,
  valueName: string,
): CallbackLifetime {
  const callback = context.nearestFunction(call);

  if (!callback || callback === owner) return "unknown";

  let current: SyntaxNode | null = callback.node;

  while (
    current &&
    current.startIndex >= owner.node.startIndex &&
    current.endIndex <= owner.node.endIndex
  ) {
    if (current.type === "function_call") {
      const path = context.resolveCallPath(context.getCallPath(current) ?? "");

      if (
        path === "React.useEffect" ||
        path === "React.useLayoutEffect" ||
        path === "task.spawn" ||
        path === "task.defer" ||
        path === "task.delay" ||
        /:Connect$/.test(path) ||
        /BindToRenderStep$/.test(path) ||
        /:BindAction(?:AtPriority)?$/.test(path) ||
        /:BindActivate$/.test(path)
      ) {
        return "long-lived";
      }

      if (path === "React.createElement") return "render-handler";

      const final = path.split(/[.:]/).at(-1) ?? "";

      // A useCallback whose dependencies leave out the state keeps reading its first value
      if (path === "React.useCallback") {
        const deps = context.callArguments(current)[1];
        const listsValue = deps?.type !== "table_constructor"
          || deps.namedChildren.some((field) => rootIdentifier(fieldValue(field)?.text ?? "") === valueName);
        return listsValue ? "unknown" : "long-lived";
      }

      // React's other hooks hand the callback back to render, like a local function
      if (path.startsWith("React.")) return "unknown";

      if (/^use[A-Z0-9_]/.test(final)) return "custom-hook";
    }

    if (
      current.type === "function_definition" ||
      current.type === "function_declaration"
    ) {
      if (
        current.startIndex !== callback.node.startIndex ||
        current.endIndex !== callback.node.endIndex
      )
        break;
    }

    current = current.parent;
  }

  return "unknown";
}

export const rerenderFunctionalSetstate: RuleDefinition = {
  id: "react-luau/rerender-functional-setstate",
  category: "State",
  severity: "warning",

  description:
    "Use the functional state setter form when deferred callbacks update from the previous state value",

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const binding of context.model.stateBindings) {
      const owner = binding.owner;

      if (!owner?.body) continue;

      for (const call of context.walk(owner.body)) {
        if (
          call.type !== "function_call" ||
          context.getCallPath(call) !== binding.setterName
        )
          continue;

        if (!isNestedFunctionFromOwner(context, call, owner)) continue;

        const argument = context.callArguments(call)[0];

        if (!argument || argument.type === "function_definition") continue;

        if (
          !containsUnshadowedIdentifier(
            argument,
            binding.valueName,
            context,
            owner,
          )
        )
          continue;

        const lifetime = callbackLifetime(context, call, owner, binding.valueName);

        if (lifetime === "render-handler" || lifetime === "unknown") continue;

        diagnostics.push({
          node: callNameNode(call),
          severity: lifetime === "custom-hook" ? "suggestion" : "warning",
          message: `${binding.setterName}() reads ${binding.valueName} from a captured callback value`,

          help:
            lifetime === "custom-hook"
              ? `Use ${binding.setterName}(function(previous) return ... end) if the custom hook can retain this callback across renders`
              : `Use ${binding.setterName}(function(previous) return ... end) when the next value depends on previous state`,
        });
      }
    }

    return diagnostics;
  },
};

export const rerenderLazyStateInit: RuleDefinition = {
  id: "react-luau/rerender-lazy-state-init",
  category: "Performance",
  severity: "warning",

  description:
    "Expensive useState initializers should use React's lazy initializer form",

  run(context) {
    const diagnostics = [];

    for (const call of context.findCalls()) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");

      if (path !== "React.useState") continue;

      const initializer = context.callArguments(call)[0];

      if (!initializer || initializer.type === "function_definition") continue;

      const eagerCall = [...context.walk(initializer)].find(
        (node) => node.type === "function_call",
      );

      if (!eagerCall) continue;

      const eagerPath = context.resolveCallPath(
        context.getCallPath(eagerCall) ?? "",
      );

      if (
        isTrivialInitializerPath(eagerPath) ||
        /^React\.use[A-Z0-9_]/.test(eagerPath)
      )
        continue;

      diagnostics.push({
        node: callNameNode(eagerCall),
        message: `${eagerPath || "This initializer call"} is evaluated every render before useState can reuse the existing state`,
        summary: `${eagerPath || "This initializer"} runs every render. Pass an initializer function to useState`,
        help: "Wrap expensive initial state creation in function() ... end so it only runs when the state is first initialized",
      });
    }

    return diagnostics;
  },
};

export const rerenderLazyRefInit: RuleDefinition = {
  id: "react-luau/rerender-lazy-ref-init",
  category: "Performance",
  severity: "warning",

  description:
    "Avoid eagerly rebuilding expensive values passed to useRef on every render",

  run(context) {
    const diagnostics = [];

    for (const call of context.findCalls()) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");

      if (path !== "React.useRef") continue;

      const initializer = context.callArguments(call)[0];

      if (!initializer || initializer.type !== "function_call") continue;

      const eagerPath = context.resolveCallPath(
        context.getCallPath(initializer) ?? "",
      );

      if (
        isTrivialInitializerPath(eagerPath) ||
        /^React\.use[A-Z0-9_]/.test(eagerPath)
      )
        continue;

      diagnostics.push({
        node: callNameNode(initializer),
        message: `${eagerPath || "This initializer call"} is rebuilt before useRef returns the existing ref on every render`,
        help: "Initialize the ref from a predictable nil-guarded render pattern when construction is pure, or create owned resources in an effect with cleanup. Do not put side-effectful resource creation into useRef just to silence this warning",
      });
    }

    return diagnostics;
  },
};

export const rerenderStateOnlyInHandlers: RuleDefinition = {
  id: "react-luau/rerender-state-only-in-handlers",
  category: "Performance",
  severity: "warning",

  description:
    "State that is only read from callbacks may be mutable data rather than rendered state",

  guidance: {
    explanation:
      "This state is written, but the component does not read it while rendering or preparing hooks",

    help: "Use a ref when callbacks need the latest value without rerendering. Keep state if a write must update the UI or an effect dependency",
  },

  run(context) {
    const diagnostics = [];

    for (const owner of context.model.functions) {
      if (!owner.isComponent) continue;

      for (const binding of stateBindingsFor(context, owner)) {
        if (binding.valueName === "_" || binding.valueName.startsWith("_"))
          continue;

        if (!callsSetter(context, owner, binding.setterName)) continue;

        if (onlyForcesRender(context, owner, binding)) continue;

        if (directlyReadsValue(context, owner, binding)) continue;

        if (readsInRenderBindingMap(context, owner, binding)) {
          diagnostics.push({
            node:
              identifierNode(binding.declaration, binding.valueName) ??
              binding.declaration,

            message: `${binding.valueName} is React state that is only read inside a Binding:map callback`,
            summary: `${binding.valueName} only feeds a Binding:map. Make it a binding instead`,
            help: "Make this value a binding with React.useBinding and combine it with React.joinBindings so updates skip rerendering. A ref would leave the mapped value stale",
            fixPreview: {
              kind: "pattern" as const,
              before: `local ${binding.valueName}, ${binding.setterName} = React.useState(initial)
local position = progress:map(function(value)
\treturn UDim2.fromOffset(${binding.valueName}, value)
end)`,
              after: `local ${binding.valueName}, ${binding.setterName} = React.useBinding(initial)
local position = React.joinBindings({ progress, ${binding.valueName} }):map(function(values)
\treturn UDim2.fromOffset(values[2], values[1])
end)`,
              note: `${binding.setterName} keeps working the same way, but updates the binding without rerendering`,
            },
          });
          continue;
        }

        diagnostics.push({
          node:
            identifierNode(binding.declaration, binding.valueName) ??
            binding.declaration,

          message: `${binding.valueName} is updated as React state but is never read by the component's render path or hook arguments`,
          summary: `${binding.valueName} isn't read during render. Use a ref if updates needn't rerender`,
          help: "When a value is only read by event or signal callbacks, consider useRef so updates do not rerender the component. Keep useState when the update intentionally invalidates rendering or feeds a hook dependency",
        });
      }
    }

    return diagnostics;
  },
};

// State from another source, such as a prop, may be an object meant to change in place. Passing the value
// or a shallow copy of it back to the setter after changing it shows it is treated as plain table state
function functionsSettingStateToItself(context: RuleContext, binding: StateBinding, body: SyntaxNode): Set<number> {
  const result = new Set<number>();
  for (const call of context.walk(body)) {
    if (call.type !== "function_call" || context.getCallPath(call) !== binding.setterName) continue;
    const argument = context.callArguments(call)[0];
    const copied = argument?.type === "function_call" && copiedArguments(argument, moduleScope(context))?.(0)
      ? context.callArguments(argument)[0]
      : argument;
    if (copied?.type !== "identifier" || copied.text !== binding.valueName) continue;
    const fn = context.nearestFunction(call);
    if (fn && fn !== binding.owner) result.add(fn.node.id);
  }
  return result;
}

export const noDirectStateMutation: RuleDefinition = {
  id: "react-luau/no-direct-state-mutation",
  category: "State",
  severity: "warning",
  description: "Do not mutate table state in place",

  run(context) {
    const diagnostics = [];
    const seen = new Set<string>();

    for (const binding of context.model.stateBindings) {
      const owner = binding.owner;

      if (!owner?.body) continue;

      const plain = isPlainTableState(binding, context);
      const settingFunctions = plain ? null : functionsSettingStateToItself(context, binding, owner.body);
      if (settingFunctions?.size === 0) continue;

      const escaped = binding.valueName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      for (const node of context.walk(owner.body)) {
        if (
          node.startIndex >= binding.declaration.startIndex &&
          node.endIndex <= binding.declaration.endIndex
        )
          continue;

        let mutates = false;

        if (
          node.type === "assignment_statement" ||
          node.type === "update_statement"
        ) {
          mutates = new RegExp(`^\\s*${escaped}\\s*(?:\\.|\\[)`).test(
            node.text,
          );
        } else if (
          node.type === "function_call" &&
          mightMutateParameters(context, node)
        ) {
          const arguments_ = context.callArguments(node);

          for (const index of mutatedParameterIndexesForCall(
            context,
            node,
            owner,
          )) {
            const argument = arguments_[index];

            if (!argument) continue;

            const origin = mutationOriginForExpression(
              context,
              argument,
              owner,
            );

            if (origin.kind === "state" && origin.binding === binding) {
              mutates = true;
              break;
            }
          }
        }

        if (
          !mutates ||
          (settingFunctions && !settingFunctions.has(context.nearestFunction(node)?.node.id ?? -1)) ||
          isBindingShadowedBetween(
            node,
            owner,
            binding.valueName,
            binding.declaration,
          )
        )
          continue;

        const key = `${node.startIndex}:${binding.valueName}`;

        if (seen.has(key)) continue;

        seen.add(key);

        diagnostics.push({
          node:
            node.type === "function_call"
              ? callNameNode(node)
              : assignmentTargetNode(node),

          message: `${binding.valueName} is React state backed by a table and is mutated in place`,
          summary: `${binding.valueName} is mutated in place. Create a new table before updating state`,
          help: `Create a new table and pass the new identity to ${binding.setterName}. In-place mutation can leave React with the same state identity and makes update ordering harder to reason about`,
        });
      }
    }

    return diagnostics;
  },
};
