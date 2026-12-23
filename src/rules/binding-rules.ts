import { bindingValueInFile } from "../ast/binding-returns";
import { reactApiPath, resolveLocalFunction, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { normalizeExpressionText } from "../ast/walk";
import { normalizeRequireTarget, resolveModuleReference } from "../module-resolution";
import type { SyntaxNode } from "../syntax";
import type { BindingValue, DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { callNameNode } from "./helpers";

export function isBinding(
  context: RuleContext,
  expression: SyntaxNode,
  seen = new Set<number>(),
): boolean {
  if (seen.has(expression.id)) return false;

  seen.add(expression.id);
  const resolved = resolveLocalValue(context, expression);

  if (
    !resolved ||
    resolved.returnIndex !== 0 ||
    resolved.value.type !== "function_call"
  )
    return false;

  if (
    ["React.useBinding", "React.createBinding", "React.joinBindings"].includes(
      reactApiPath(context, resolved.value) ?? "",
    )
  )
    return true;

  const name = resolved.value.childForFieldName("name");

  return (
    name?.type === "method_index_expression" &&
    name.namedChildren.at(-1)?.text === "map" &&
    Boolean(
      name.namedChildren[0] && isBinding(context, name.namedChildren[0], seen),
    )
  );
}

// Identifiers of refs whose `ref.current == nil` or `not ref.current` check must hold for the condition to pass,
// including each side of an `and`
function nilCheckedRefs(condition: SyntaxNode): SyntaxNode[] {
  const node = unwrapExpression(condition);
  if (node.type === "binary_expression" && node.children.some((child) => child.type === "and")) {
    return node.namedChildren.flatMap(nilCheckedRefs);
  }
  const text = normalizeExpressionText(node.text);
  if (!/^(?:[A-Za-z_]\w*\.current==nil|nil==[A-Za-z_]\w*\.current|not[A-Za-z_]\w*\.current)$/.test(text.replace(/\s+/g, ""))) return [];
  const ref = node.namedChildren
    .map((side) => unwrapExpression(side))
    .find((side) => side.type === "dot_index_expression")
    ?.namedChildren[0];
  return ref?.type === "identifier" ? [ref] : [];
}

function isLazyRefInitialization(
  context: RuleContext,
  call: SyntaxNode,
): boolean {
  let node = call.parent;

  while (
    node &&
    !["function_definition", "function_declaration"].includes(node.type)
  ) {
    if (node.type === "if_statement") {
      const condition = node.childForFieldName("condition");
      const thenBlock = node.namedChildren.find(
        (child) => child.type === "block",
      );
      if (
        !condition ||
        !thenBlock ||
        call.startIndex < thenBlock.startIndex ||
        call.endIndex > thenBlock.endIndex
      )
        return false;

      const refs = nilCheckedRefs(condition).filter((ref) => {
        const resolved = resolveLocalValue(context, ref);
        return resolved && reactApiPath(context, resolved.value) === "React.useRef";
      });

      // The block fills the ref, so later renders skip it whether the binding is stored directly or through a local
      return thenBlock.namedChildren.some((statement) => {
        if (statement.type !== "assignment_statement") return false;
        const target = statement.namedChildren.find(
          (child) => child.type === "variable_list",
        )?.namedChildren[0];
        const written = target && normalizeExpressionText(target.text);
        return refs.some((ref) => written === `${ref.text}.current`);
      });
    }

    node = node.parent;
  }

  return false;
}

const hookInitializerArguments = new Map([
  ["React.useRef", 0],
  ["React.useState", 0],
  ["React.useBinding", 0],
  ["React.useReducer", 1],
]);

function isHookInitializer(context: RuleContext, call: SyntaxNode): boolean {
  let node = call;

  while (node.parent) {
    const parent = node.parent;

    if (["function_definition", "function_declaration"].includes(parent.type))
      return false;

    if (parent.type === "arguments") {
      const hook = parent.parent;

      if (hook?.type === "function_call") {
        const argumentIndex = hookInitializerArguments.get(
          reactApiPath(context, hook) ?? "",
        );

        if (
          argumentIndex !== undefined &&
          context.callArguments(hook)[argumentIndex]?.id === node.id
        )
          return true;
      }
    }

    node = parent;
  }

  return false;
}

export const noCreateBindingInRender: RuleDefinition = {
  id: "react-luau/no-create-binding-in-render",
  category: "Bindings",
  severity: "warning",
  description: "Preserve binding identity across function component renders",

  guidance: {
    explanation: "The component makes a brand new binding on every render, so the value goes back to the start. Code that still updates the old binding no longer changes the UI",

    help: "Use React.useBinding, which keeps the same binding between renders",
  },

  run(context) {
    return context.findCalls().flatMap((call) => {
      const owner = context.nearestFunction(call);

      if (
        !owner ||
        (!owner.isComponent && !owner.isHook) ||
        reactApiPath(context, call) !== "React.createBinding" ||
        isLazyRefInitialization(context, call)
      )
        return [];

      return [
        {
          node: callNameNode(call),
          message: "React.createBinding creates a new binding on every render",
        },
      ];
    });
  },
};

export const noBindingGetValueInRender: RuleDefinition = {
  id: "react-luau/no-binding-getvalue-in-render",
  category: "Bindings",
  severity: "warning",
  description:
    "Do not read binding snapshots during render except in hook initialization arguments",

  guidance: {
    explanation: "A binding can change without causing a render. Reading it here copies the value once, so the UI does not follow the binding when it changes",

    help: "Pass the binding straight to the property, or use binding:map(...) if you need to calculate something from it",
  },

  run(context) {
    return context.findCalls().flatMap((call) => {
      const owner = context.nearestFunction(call);
      const name = call.childForFieldName("name");
      const receiver = name?.namedChildren[0];

      if (
        !owner ||
        (!owner.isComponent && !owner.isHook) ||
        name?.type !== "method_index_expression" ||
        name.namedChildren.at(-1)?.text !== "getValue" ||
        !receiver ||
        !isBinding(context, receiver) ||
        isHookInitializer(context, call)
      )
        return [];

      return [
        {
          node: name,
          message: `${receiver.sourceText}:getValue() is called during render`,
        },
      ];
    });
  },
};

const bindingCache = new WeakMap<RuleContext, Map<number, BindingValue>>();

/** Whether `expression` is a binding, also when a custom hook in this file or another returns it */
export function knownBinding(context: RuleContext, expression: SyntaxNode): BindingValue {
  let cache = bindingCache.get(context);

  if (!cache) {
    cache = new Map();
    bindingCache.set(context, cache);
  }

  const node = unwrapExpression(expression);
  if (cache.has(node.id)) return cache.get(node.id) ?? null;

  const value = bindingValueInFile(context, node, (target) =>
    resolveModuleReference(normalizeRequireTarget(target.text, context), context.project.sourceEffects),
  );

  cache.set(node.id, value);
  return value;
}

function isBindingName(context: RuleContext, node: SyntaxNode): boolean {
  return node.type === "identifier" && knownBinding(context, node) !== null;
}

function operatorOf(node: SyntaxNode): string {
  const named = new Set(node.namedChildren.map((child) => child.id));
  return node.children.find((child) => !named.has(child.id))?.type ?? "";
}

interface MapCallback {
  callback: FunctionInfo;
  /** Bindings the map already subscribes to */
  sources: SyntaxNode[];
}

function joinedBindings(context: RuleContext, call: SyntaxNode): SyntaxNode[] | null {
  if (reactApiPath(context, call) !== "React.joinBindings") return null;

  const table = context.callArguments(call)[0];
  if (table?.type !== "table_constructor") return [];

  return table.namedChildren.flatMap((field) => {
    const value = field.type === "field" ? field.childForFieldName("value") : null;
    return value ? [value] : [];
  });
}

/** The callback of `binding:map(fn)` or `joinBindings(...):map(fn)` */
function mapCallback(context: RuleContext, call: SyntaxNode): MapCallback | null {
  const name = call.childForFieldName("name");
  const receiver = name?.type === "method_index_expression" && name.namedChildren.at(-1)?.text === "map" ? name.namedChildren[0] : null;
  const argument = context.callArguments(call)[0];
  const callback = argument && resolveLocalFunction(context, argument);

  if (!receiver || !callback) return null;

  const resolved = resolveLocalValue(context, receiver);
  const joined = resolved?.returnIndex === 0 && resolved.value.type === "function_call" ? joinedBindings(context, resolved.value) : null;

  if (joined) return { callback, sources: joined };

  return knownBinding(context, receiver) ? { callback, sources: [receiver] } : null;
}

function enclosingMapCallback(context: RuleContext, node: SyntaxNode): MapCallback | null {
  const owner = context.nearestFunction(node);
  const call = owner?.node.parent?.type === "arguments" ? owner.node.parent.parent : null;

  return call?.type === "function_call" ? mapCallback(context, call) : null;
}

function sameBinding(context: RuleContext, left: SyntaxNode, right: SyntaxNode): boolean {
  const a = resolveLocalValue(context, left);
  const b = resolveLocalValue(context, right);

  return Boolean(a && b && a.value.id === b.value.id && a.returnIndex === b.returnIndex);
}

export const noGetValueInBindingMap: RuleDefinition = {
  id: "react-luau/no-getvalue-in-binding-map",
  category: "Bindings",
  severity: "warning",
  description: "Do not read another binding with getValue inside a binding map",

  guidance: {
    explanation: "A map only runs again when the binding it was called on changes. When the other binding changes by itself, the property keeps showing the old result",

    help: "Combine both bindings with React.joinBindings, so a change to either one updates the property",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      const name = call.childForFieldName("name");
      const receiver = name?.type === "method_index_expression" && name.namedChildren.at(-1)?.text === "getValue" ? name.namedChildren[0] : null;

      if (!receiver || !isBindingName(context, receiver)) continue;

      const map = enclosingMapCallback(context, call);

      if (!map || map.sources.some((source) => sameBinding(context, source, receiver))) continue;

      // A map that recomputes every frame only goes stale while that frame updater is paused
      const everyFrame = map.sources.some((source) => knownBinding(context, source) === "frame");

      diagnostics.push({
        node: name!,
        severity: everyFrame ? "suggestion" : "warning",
        message: `${receiver.sourceText}:getValue() is called inside a binding map`,
        help: everyFrame
          ? `Add ${receiver.sourceText} to React.joinBindings. Right now this only looks correct because the other binding updates every frame`
          : `Add ${receiver.sourceText} to React.joinBindings and use its joined value`,
      });
    }

    return diagnostics;
  },
};

const ARITHMETIC = new Set(["+", "-", "*", "/", "//", "%", "^", ".."]);
const ORDERING = new Set(["<", ">", "<=", ">="]);

const VALUE_FUNCTIONS =
  /^(?:tostring|tonumber|math\.\w+|string\.\w+|(?:UDim2|UDim|Vector2|Vector3|Vector2int16|Vector3int16|Color3|CFrame|NumberRange|NumberSequence|NumberSequenceKeypoint|ColorSequence|ColorSequenceKeypoint|Rect|BrickColor|TweenInfo|Font|PhysicalProperties|Region3)\.\w+)$/;

const BINDING_MEMBERS = new Set(["map", "getValue"]);
const CONDITIONAL = new Set(["if_statement", "elseif_statement", "if_expression", "elseif_clause"]);
const CHECKS_BINDING = "checks the binding";

// `if binding then binding:map(...)` only makes sure the binding exists
function usedWhenPresent(context: RuleContext, node: SyntaxNode): boolean {
  return node.parent!.namedChildren.some((child) => child.id !== node.id &&
    [...context.walk(child)].some((other) => other.type === "identifier" && other.text === node.text));
}

function plainUse(context: RuleContext, node: SyntaxNode): string | null {
  const parent = node.parent;
  if (!parent) return null;

  if (parent.type === "binary_expression") {
    const operator = operatorOf(parent);

    if (ARITHMETIC.has(operator)) return operator === ".." ? "joins the binding into a string" : "does arithmetic with the binding";
    if (ORDERING.has(operator)) return "compares the binding";
    if (operator === "and" && parent.childForFieldName("left")?.id === node.id) return CHECKS_BINDING;

    if (operator === "==" || operator === "~=") {
      const other = parent.namedChildren.find((child) => child.id !== node.id);
      return other && ["number", "string"].includes(other.type) ? "compares the binding" : null;
    }

    return null;
  }

  if (parent.type === "unary_expression" && operatorOf(parent) === "not") return CHECKS_BINDING;
  if (CONDITIONAL.has(parent.type)) return parent.childForFieldName("condition")?.id === node.id ? CHECKS_BINDING : null;
  if (parent.type === "unary_expression") return ["-", "#"].includes(operatorOf(parent)) ? "does arithmetic with the binding" : null;

  if (parent.type === "interpolation") return "formats the binding into a string";

  if (parent.type === "dot_index_expression" && parent.namedChildren[0]?.id === node.id) {
    const field = parent.childForFieldName("field")?.text ?? "";
    if (BINDING_MEMBERS.has(field)) return null;
    return parent.parent?.type === "variable_list" ? `sets .${field} on the binding` : `reads .${field} from the binding`;
  }

  if (parent.type === "arguments") {
    const call = parent.parent;
    const path = call?.type === "function_call" ? context.resolveCallPath(context.getCallPath(call) ?? "") : "";
    return VALUE_FUNCTIONS.test(path) ? `passes the binding to ${path}` : null;
  }

  return null;
}

export const noBindingAsValue: RuleDefinition = {
  id: "react-luau/no-binding-as-value",
  category: "Bindings",
  severity: "warning",
  description: "Do not use a binding as if it were its current value",

  guidance: {
    explanation: "A binding is an object that holds a value, not the value itself. Math, field access and constructors like UDim2.new do not see the value inside it, so the code throws an error or gives the wrong result",

    help: "Use binding:map(function(value) ... end), which gives you the real value and runs again whenever it changes",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const node of context.walk()) {
      if (node.type !== "identifier") continue;

      const use = plainUse(context, node);
      if (!use || !isBindingName(context, node)) continue;
      if (use === CHECKS_BINDING && (!isBinding(context, node) || usedWhenPresent(context, node))) continue;

      const insideMap = enclosingMapCallback(context, node) !== null;
      const isWrite = node.parent?.parent?.type === "variable_list";

      diagnostics.push({
        node,
        message: `${node.text} is a binding, so this ${use} instead of its value`,
        ...(use === CHECKS_BINDING ? { explanation: "A binding is an object that holds a value, so it always counts as true, even when the value inside it is false. The result never changes" } : {}),
        help: isWrite
          ? `Change the value with the setter that came with ${node.text}`
          : insideMap
          ? `Add ${node.text} to React.joinBindings and use its joined value`
          : `Use ${node.text}:map(function(value) ... end)`,
      });
    }

    return diagnostics;
  },
};
