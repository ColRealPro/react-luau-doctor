import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FixPreview, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { unwrapExpression } from "../ast/local-values";
import { variableListTargets } from "../ast/walk";
import { callNameNode, isBindingShadowedBetween } from "./helpers";
import { mightMutateParameters, mutatedParameterIndexesForCall, mutationOriginForExpression, visibleBinding } from "./parameter-mutations";

const INSTANCE_METHODS = new Set([
  "AddTag",
  "ClearAllChildren",
  "FindFirstAncestor",
  "FindFirstAncestorOfClass",
  "FindFirstAncestorWhichIsA",
  "FindFirstChild",
  "FindFirstChildOfClass",
  "FindFirstChildWhichIsA",
  "FindFirstDescendant",
  "GetAttribute",
  "GetAttributeChangedSignal",
  "GetAttributes",
  "GetChildren",
  "GetDescendants",
  "GetFullName",
  "GetPivot",
  "GetPropertyChangedSignal",
  "HasTag",
  "IsA",
  "IsAncestorOf",
  "IsDescendantOf",
  "PivotTo",
  "RemoveTag",
  "SetAttribute",
  "WaitForChild",
]);

const LUAU_TYPE_NAMES = new Set(["any", "boolean", "buffer", "never", "nil", "number", "string", "thread", "unknown", "vector"]);

// Member path below props, such as ["gui", "Size"] for `local gui = props.gui; gui.Size`,
// following plain local aliases of props members
function propsPath(
  context: RuleContext,
  expression: SyntaxNode,
  component: FunctionInfo,
  propsName: string,
  depth = 0,
): string[] | null {
  if (depth > 8) return null;
  const node = unwrapExpression(expression);

  if (node.type === "dot_index_expression" || node.type === "bracket_index_expression") {
    const [base, key] = node.namedChildren;
    const path = base && propsPath(context, base, component, propsName, depth + 1);
    if (!path) return null;
    return [...path, node.type === "dot_index_expression" ? key?.text ?? "" : "[]"];
  }

  if (node.type !== "identifier") return null;

  const binding = visibleBinding(node.text, node, component);
  if (binding) {
    if (!binding.expression || binding.node.type !== "variable_declaration") return null;
    const value = unwrapExpression(binding.expression);
    if (value.type !== "dot_index_expression" && value.type !== "bracket_index_expression") return null;
    return propsPath(context, value, component, propsName, depth + 1);
  }

  return node.text === propsName && !isBindingShadowedBetween(node, component, propsName) ? [] : null;
}

function typeAliases(context: RuleContext): Map<string, SyntaxNode> {
  const result = new Map<string, SyntaxNode>();
  for (const node of context.walk(context.root)) {
    if (node.type !== "type_definition") continue;
    const [name] = node.namedChildren;
    const value = node.namedChildren.at(-1);
    if (name?.type === "identifier" && value && value !== name) result.set(name.text, value);
  }
  return result;
}

function objectFieldType(type: SyntaxNode | undefined, field: string, aliases: Map<string, SyntaxNode>, depth = 0): SyntaxNode | null {
  if (!type || depth > 8) return null;
  if (type.type === "identifier") return objectFieldType(aliases.get(type.text), field, aliases, depth + 1);
  if (["intersection_type", "tuple_type", "optional_type"].includes(type.type)) {
    for (const part of type.namedChildren) {
      const found = objectFieldType(part, field, aliases, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (type.type !== "object_type") return null;
  const children = type.namedChildren;
  for (let index = 0; index + 1 < children.length; index += 2) {
    if (children[index].type === "identifier" && children[index].text === field) return children[index + 1];
  }
  return null;
}

// A bare type name that is neither a Luau type nor declared in the file is a Roblox
// global type such as ScreenGui, and imported types are written as Module.Type
function isEngineObjectType(type: SyntaxNode | null, aliases: Map<string, SyntaxNode>): boolean {
  if (!type) return false;
  const named = type.type === "optional_type" ? type.namedChildren[0] : type;
  return named?.type === "identifier" && /^[A-Z]/.test(named.text) && !aliases.has(named.text) && !LUAU_TYPE_NAMES.has(named.text);
}

// Props members the component treats as Roblox Instances, from their type or Instance-only usage
function instanceProps(context: RuleContext, component: FunctionInfo, propsName: string): Set<string> {
  const result = new Set<string>();
  const member = (expression: SyntaxNode | undefined): string | null => {
    const path = expression && propsPath(context, expression, component, propsName);
    return path?.length === 1 && path[0] !== "[]" ? path[0] : null;
  };

  const aliases = typeAliases(context);
  const parameter = component.node.childForFieldName("parameters")?.namedChildren[0];
  const annotation = parameter?.type === "parameter" ? parameter.namedChildren[1] : undefined;

  for (const node of context.walk(component.node)) {
    if (node.type === "method_index_expression") {
      const [base, method] = node.namedChildren;
      const name = method && INSTANCE_METHODS.has(method.text) ? member(base) : null;
      if (name) result.add(name);
      continue;
    }

    if (node.type === "dot_index_expression" && annotation) {
      const name = member(node);
      if (name && isEngineObjectType(objectFieldType(annotation, name, aliases), aliases)) result.add(name);
      continue;
    }

    if (node.type === "function_call") {
      const path = context.resolveCallPath(context.getCallPath(node) ?? "");
      const args = context.callArguments(node);
      const target = path === "ReactRoblox.createPortal"
        ? args[1]
        : path === "typeof" && /==\s*["']Instance["']|["']Instance["']\s*==/.test(node.parent?.text ?? "")
          ? args[0]
          : undefined;
      const name = member(target);
      if (name) result.add(name);
      continue;
    }

    if (node.type === "assignment_statement" && node.parent?.type !== "variable_declaration") {
      const targets = variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"));
      const values = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
      targets.forEach((target, index) => {
        if (target.type !== "dot_index_expression" || target.namedChildren[1]?.text !== "Parent") return;
        const name = member(values[index]);
        if (name) result.add(name);
      });
    }
  }

  return result;
}

function isRefCurrent(target: string): boolean {
  return /\.\s*current$/.test(target.trim());
}

function forwardRefPreview(propsName: string, refName: string): FixPreview {
  return {
    kind: "pattern",
    before: `local function Child(${propsName})
\treturn React.createElement("Frame", {
\t\tref = function(instance)
\t\t\t${propsName}.${refName}.current = instance
\t\tend,
\t})
end`,
    after: `local Child = React.forwardRef(function(${propsName}, ref)
\treturn React.createElement("Frame", {
\t\tref = ref,
\t})
end)`,
    note: `The parent then passes its ref as ref instead of through the ${refName} prop. Pass the Instance through a callback prop instead if the parent only needs it at certain moments`,
  };
}

function registerPreview(argument: string): FixPreview {
  return {
    kind: "pattern",
    before: `React.useEffect(function()
\ttable.insert(${argument}, instance)
end, { instance })`,
    after: `React.useEffect(function()
\treturn props.register(instance)
end, { instance })`,
    note: "register adds the value in the parent and returns a function that removes it, so unmounted children leave the list",
  };
}

export const noPropMutation: RuleDefinition = {
  id: "react-luau/no-prop-mutation",
  category: "Correctness",
  severity: "error",
  description: "Component props should be treated as immutable inputs.",
  run(context) {
    const diagnostics: DiagnosticInput[] = [];
    const instancePropsByComponent = new Map<number, Set<string>>();

    for (const node of context.walk()) {
      if (
        (node.type === "assignment_statement" && node.parent?.type !== "variable_declaration")
        || node.type === "update_statement"
      ) {
        const component = context.containingComponent(node);
        if (!component) continue;

        const propsName = component.parameters[0];
        if (!propsName) continue;

        for (const target of variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"))) {
          if (target.type !== "dot_index_expression" && target.type !== "bracket_index_expression") continue;
          const path = propsPath(context, target, component, propsName);
          if (!path?.length) continue;

          if (path.length >= 2 && path.at(-1) === "current") {
            diagnostics.push({
              node: target,
              message: `Component writes to a ref passed through ${propsName}`,
              help: "Wrap the component in React.forwardRef so the parent can pass a normal ref, or pass the Instance to the parent through a callback prop",
              fixPreview: forwardRefPreview(propsName, path.at(-2) === "[]" ? "ref" : path.at(-2)!),
            });
            continue;
          }

          let instances = instancePropsByComponent.get(component.node.id);
          if (!instances) {
            instances = instanceProps(context, component, propsName);
            instancePropsByComponent.set(component.node.id, instances);
          }

          // Setting properties on an Instance passed in props is imperative Roblox work, not a props change
          if (path.length >= 2 && instances.has(path[0])) continue;

          diagnostics.push({
            node: target,
            message: `Component mutates ${propsName} directly.`,
            help: "Treat props as immutable. Derive a local value, clone a table you own, or update state in the owner instead.",
          });
        }
        continue;
      }

      if (node.type !== "function_call" || !mightMutateParameters(context, node)) continue;
      const component = context.containingComponent(node);
      if (!component) continue;
      const propsName = component.parameters[0];
      if (!propsName) continue;

      const arguments_ = context.callArguments(node);
      const mutatedIndexes = mutatedParameterIndexesForCall(context, node, component);
      let mutatedArgument = null;
      for (const index of mutatedIndexes) {
        const argument = arguments_[index];
        if (!argument) continue;
        const origin = mutationOriginForExpression(context, argument, component);
        if (origin.kind !== "props" || origin.name !== propsName) continue;
        mutatedArgument = argument;
        break;
      }
      if (!mutatedArgument) continue;

      const path = context.resolveCallPath(context.getCallPath(node) ?? "") || "This call";
      const refValue = isRefCurrent(mutatedArgument.text);

      diagnostics.push({
        node: callNameNode(node),
        highlights: [mutatedArgument],
        message: `${path} mutates an argument derived from ${propsName}.`,
        help: refValue
          ? "Give the parent a callback prop that registers the value and returns a function to unregister it, then call that function from the effect cleanup"
          : "Treat props as immutable. Clone the table before passing it to a mutating helper, or move the mutation into the owner that controls the value.",
        ...(refValue ? { fixPreview: registerPreview(mutatedArgument.sourceText.trim()) } : {}),
      });
    }

    return diagnostics;
  },
};
