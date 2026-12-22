import type { SyntaxNode } from "../syntax";
import type { FunctionInfo, RuleContext } from "../types";
import { unwrapExpression } from "../ast/local-values";
import { variableListTargets } from "../ast/walk";
import { isBindingShadowedBetween } from "./helpers";
import { visibleBinding } from "./parameter-mutations";

export const INSTANCE_METHODS = new Set([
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

// Roblox types that are values rather than Instances
const DATA_TYPES = new Set([
  "Axes", "BrickColor", "CFrame", "Color3", "ColorSequence", "ColorSequenceKeypoint", "Content", "DateTime",
  "DockWidgetPluginGuiInfo", "EnumItem", "Faces", "Font", "NumberRange", "NumberSequence", "NumberSequenceKeypoint",
  "OverlapParams", "PathWaypoint", "PhysicalProperties", "RBXScriptConnection", "RBXScriptSignal", "Random", "Ray",
  "RaycastParams", "RaycastResult", "Rect", "Region3", "Region3int16", "SharedTable", "TweenInfo", "UDim", "UDim2",
  "Vector2", "Vector2int16", "Vector3", "Vector3int16",
]);

// Member path below props, such as ["gui", "Size"] for `local gui = props.gui; gui.Size`,
// following plain local aliases of props members
export function propsPath(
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

export function typeAliases(context: RuleContext): Map<string, SyntaxNode> {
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
export function isEngineObjectType(type: SyntaxNode | null, aliases: Map<string, SyntaxNode>): boolean {
  if (!type) return false;
  const named = type.type === "optional_type" ? type.namedChildren[0] : type;
  return named?.type === "identifier" && /^[A-Z]/.test(named.text) && !aliases.has(named.text) && !DATA_TYPES.has(named.text);
}

// Props members the component treats as Roblox Instances, from their type or Instance-only usage
export function instanceProps(context: RuleContext, component: FunctionInfo, propsName: string): Set<string> {
  const result = new Set<string>();
  const member = (expression: SyntaxNode | undefined): string | null => {
    const path = expression && propsPath(context, expression, component, propsName);
    return path?.length === 1 && path[0] !== "[]" ? path[0] : null;
  };

  const aliases = typeAliases(context);
  const parameter = component.node.childForFieldName("parameters")?.namedChildren[component.parameters.indexOf(propsName)];
  const annotation = parameter?.type === "parameter" ? parameter.namedChildren[1] : undefined;

  for (const node of context.walk(component.node)) {
    // Plain tables have no methods, so a call like `props.sound:Play()` shows an Instance or another object that owns its state
    if (node.type === "method_index_expression") {
      const [base, method] = node.namedChildren;
      const name = method && /^[A-Z]/.test(method.text) ? member(base) : null;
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

/** Parameters and their members the code shows are Roblox Instances, such as `frame` or `props.frame` */
export function instancePaths(context: RuleContext, fn: FunctionInfo): Set<string> {
  const paths = new Set<string>();

  for (const node of context.walk(fn.node)) {
    const [base, method] = node.type === "method_index_expression" ? node.namedChildren : [];
    if (base && method && INSTANCE_METHODS.has(method.text) && fn.parameters.includes(base.text)) paths.add(base.text);
  }

  for (const name of fn.parameters) {
    for (const member of instanceProps(context, fn, name)) paths.add(`${name}.${member}`);
  }

  return paths;
}
