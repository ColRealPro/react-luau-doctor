import { isUnboundIdentifier, localValueBinding, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { normalizeExpressionText } from "../ast/walk";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, RuleContext, RuleDefinition } from "../types";
import { fieldName, fieldNameNode, fieldValue } from "./helpers";
import { operatorOf } from "./or-default-after-arithmetic";

const COMPARISONS = new Set(["==", "~=", "<", ">", "<=", ">="]);

const ARITHMETIC = new Set(["+", "-", "*", "/", "//", "%", "^", ".."]);

// Everything these hold gives a datatype, a string or a number
const DATATYPES = new Set([
  "string",
  "math",
  "UDim",
  "UDim2",
  "Vector2",
  "Vector3",
  "Color3",
  "ColorSequence",
  "NumberSequence",
  "NumberRange",
  "Rect",
  "CFrame",
  "Font",
  "BrickColor",
]);

function hostClassName(element: SyntaxNode | undefined): string | null {
  if (element?.type !== "string" || element.namedChildren.some((child) => child.type === "interpolation")) return null;

  return element.text.slice(1, -1);
}

function resolvedLocal(context: RuleContext, node: SyntaxNode): SyntaxNode | null {
  if (node.type !== "identifier") return null;

  const resolved = resolveLocalValue(context, node);
  return resolved?.returnIndex === 0 ? unwrapExpression(resolved.value) : null;
}

function isBooleanState(context: RuleContext, node: SyntaxNode): boolean {
  if (node.type !== "identifier") return false;

  const binding = context.model.stateBindings.find((candidate) => candidate.valueName === node.text);
  if (!binding || !["true", "false"].includes(binding.initializer?.text.trim() ?? "")) return false;

  const resolved = resolveLocalValue(context, node);
  return resolved?.returnIndex === 0 && resolved.value.id === binding.call.id;
}

function isBooleanType(type: SyntaxNode | null | undefined): boolean {
  if (!type) return false;
  if (type.type === "builtin_type") return type.text.trim() === "boolean";
  if (type.type === "literal_type") return ["true", "false"].includes(type.text.trim());
  if (type.type === "optional_type") return isBooleanType(type.namedChildren[0]);
  if (type.type === "union_type") return type.namedChildren.some(isBooleanType);
  return false;
}

function parameterType(context: RuleContext, identifier: SyntaxNode): SyntaxNode | null {
  // A non-null binding is a local, not the parameter
  if (localValueBinding(context, identifier) !== null) return null;

  for (let current = identifier.parent; current; current = current.parent) {
    if (current.type !== "function_definition" && current.type !== "function_declaration") continue;

    const parameter = current.childForFieldName("parameters")?.namedChildren
      .find((candidate) => candidate.type === "parameter" && candidate.namedChildren[0]?.text === identifier.text);
    if (parameter) return parameter.namedChildren[1] ?? null;
  }

  return null;
}

const aliasCache = new WeakMap<RuleContext, Map<string, SyntaxNode | null>>();

// Same-named aliases in different scopes are ambiguous, so they stay unresolved
function typeAliases(context: RuleContext): Map<string, SyntaxNode | null> {
  const cached = aliasCache.get(context);
  if (cached) return cached;

  const aliases = new Map<string, SyntaxNode | null>();
  for (const node of context.walk()) {
    if (node.type !== "type_definition") continue;

    const name = node.namedChildren[0]?.text;
    const generic = node.namedChildren.some((child) => child.type === "generic_type_list");
    if (!name || generic || !node.children.some((child) => child.type === "=")) continue;

    aliases.set(name, aliases.has(name) ? null : (node.namedChildren[1] ?? null));
  }

  aliasCache.set(context, aliases);
  return aliases;
}

function aliasedType(context: RuleContext, type: SyntaxNode, seen = new Set<string>()): SyntaxNode {
  if (type.type !== "identifier" || seen.has(type.text)) return type;
  seen.add(type.text);

  const value = typeAliases(context).get(type.text);

  return value ? aliasedType(context, value, seen) : type;
}

function fieldType(context: RuleContext, type: SyntaxNode, field: string): SyntaxNode | null {
  const resolved = aliasedType(context, type);

  if (resolved.type === "intersection_type") {
    for (const part of resolved.namedChildren) {
      const found = fieldType(context, part, field);
      if (found) return found;
    }
    return null;
  }

  if (resolved.type !== "object_type") return null;

  const index = resolved.namedChildren.findIndex((child) => child.type === "identifier" && child.text === field);
  return index >= 0 ? (resolved.namedChildren[index + 1] ?? null) : null;
}

function hasBooleanAnnotation(context: RuleContext, node: SyntaxNode): boolean {
  if (node.type === "identifier") return isBooleanType(parameterType(context, node));

  if (node.type !== "dot_index_expression") return false;

  const [root, field] = node.namedChildren;
  if (root?.type !== "identifier" || field?.type !== "identifier") return false;

  const type = parameterType(context, root);
  return Boolean(type && isBooleanType(fieldType(context, type, field.text)));
}

// Only values that are false some of the time, not ones that are merely nil when missing
function canBeFalse(context: RuleContext, expression: SyntaxNode, seen = new Set<number>()): boolean {
  const node = unwrapExpression(expression);
  if (seen.has(node.id)) return false;
  seen.add(node.id);

  if (node.type === "false" || node.type === "true") return true;

  const operator = operatorOf(node);
  if (node.type === "unary_expression") return operator === "not";

  if (node.type === "binary_expression") {
    if (operator && COMPARISONS.has(operator)) return true;

    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    if (operator === "and") return Boolean((left && canBeFalse(context, left, seen)) || (right && canBeFalse(context, right, seen)));
    if (operator === "or") return Boolean(right && canBeFalse(context, right, seen));
    return false;
  }

  if (isBooleanState(context, node) || hasBooleanAnnotation(context, node)) return true;

  const local = resolvedLocal(context, node);
  return Boolean(local && canBeFalse(context, local, seen));
}

// A value Roblox can only assign to a property that is not boolean
function isNonBooleanValue(context: RuleContext, expression: SyntaxNode, seen = new Set<number>()): boolean {
  const node = unwrapExpression(expression);
  if (seen.has(node.id)) return false;
  seen.add(node.id);

  if (node.type === "number" || node.type === "string") return true;

  const operator = operatorOf(node);
  if (node.type === "binary_expression") return Boolean(operator && ARITHMETIC.has(operator));
  if (node.type === "unary_expression") return operator === "-" || operator === "#";

  if (node.type === "dot_index_expression") {
    const path = normalizeExpressionText(node.text);
    const root = node.namedChildren[0];
    return /^Enum\.[A-Za-z_]\w*\.[A-Za-z_]\w*$/.test(path) && Boolean(root?.namedChildren[0] && isUnboundIdentifier(context, root.namedChildren[0]));
  }

  if (node.type === "function_call") {
    const name = node.childForFieldName("name");
    if (name?.type === "identifier") return /^(?:tostring|tonumber)$/.test(name.text) && isUnboundIdentifier(context, name);
    const namespace = name?.type === "dot_index_expression" ? name.namedChildren[0] : null;
    return Boolean(namespace && DATATYPES.has(namespace.text) && isUnboundIdentifier(context, namespace));
  }

  const local = resolvedLocal(context, node);
  return Boolean(local && isNonBooleanValue(context, local, seen));
}

export const noFalseHostProp: RuleDefinition = {
  id: "react-luau/no-false-host-prop",
  category: "Roblox",
  severity: "error",
  description: "A host prop written as `condition and value` becomes false, which Roblox cannot assign to a non-boolean property",

  guidance: {
    explanation:
      "When the condition is false, this expression gives false instead of nothing. Roblox cannot store false in this property, so React-Luau throws an error",
    help: "Write if condition then value else nil, which leaves the property at its default",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      if (context.resolveCallPath(context.getCallPath(call) ?? "") !== "React.createElement") continue;

      const [element, props] = context.callArguments(call);
      const className = hostClassName(element);
      if (!className || props?.type !== "table_constructor") continue;

      for (const field of props.namedChildren) {
        const name = fieldName(field);
        const value = fieldValue(field);
        if (!name || !value || value.type !== "binary_expression" || operatorOf(value) !== "and") continue;

        const condition = value.childForFieldName("left");
        const result = value.childForFieldName("right");
        if (!condition || !result || !canBeFalse(context, condition) || !isNonBooleanValue(context, result)) continue;

        const conditionText = condition.sourceText.trim();
        const resultText = result.sourceText.trim();

        diagnostics.push({
          node: fieldNameNode(field),
          highlights: [condition],
          message: `${name} is set to false when ${conditionText} is false`,
          fixPreview: {
            kind: "exact",
            before: `${name} = ${value.sourceText.trim()}`,
            after: `${name} = if ${conditionText} then ${resultText} else nil`,
          },
        });
      }
    }

    return diagnostics;
  },
};
