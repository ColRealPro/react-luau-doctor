import type { SyntaxNode } from "../syntax";
import type { RuleContext, RuleDefinition } from "../types";
import { sameNode } from "../ast/walk";
import { fieldName, fieldNameNode, fieldValue } from "./helpers";

// Value of a string literal or a concatenation of them, or null when it is not static
// or uses escapes or long brackets that this does not decode
function staticStringValue(node: SyntaxNode): string | null {
  if (node.type === "string") {
    if (node.namedChildren.some((child) => child.type === "interpolation")) return null;
    const match = node.text.match(/^(["'`])([^\\]*)\1$/s);
    return match ? match[2] : null;
  }
  if (node.type === "parenthesized_expression") {
    const expression = node.namedChildren[0];
    return expression ? staticStringValue(expression) : null;
  }
  if (node.type === "binary_expression" && node.children.some((child) => child.type === "..") && node.namedChildren.length === 2) {
    const [left, right] = node.namedChildren.map(staticStringValue);
    return left !== null && right !== null ? left + right : null;
  }
  return null;
}

function isNameField(field: SyntaxNode): boolean {
  if (fieldName(field) === "Name") return true;
  const name = field.childForFieldName("name");
  return Boolean(name?.type === "string" && /^["']Name["']$/.test(name.text) && field.text.trimStart().startsWith("["));
}

// Key of the children table field that holds this element, when it is a static string
function childKey(call: SyntaxNode, context: RuleContext): string | null {
  const field = call.parent;
  if (field?.type !== "field" || !sameNode(fieldValue(field), call)) return null;
  const key = field.childForFieldName("name");
  const name = key?.type === "identifier" ? key.text : key?.type === "string" ? staticStringValue(key) : null;
  if (name === null) return null;
  const children = field.parent;
  const parentCall = children?.parent?.type === "arguments" ? children.parent.parent : null;
  if (children?.type !== "table_constructor" || parentCall?.type !== "function_call") return null;
  if (context.resolveCallPath(context.getCallPath(parentCall) ?? "") !== "React.createElement") return null;
  return sameNode(context.callArguments(parentCall)[2], children) ? name : null;
}

export const noStaticNameProp: RuleDefinition = {
  id: "react-luau/no-static-name-prop",
  category: "Roblox",
  severity: "warning",
  description: "Drop a static Name prop that repeats the child's table key",

  guidance: {
    explanation: "React-Luau already names this Instance after its key, so Name only repeats it. If just one of them is changed later, the key and the name in the Explorer no longer match",
    help: "Remove the Name prop",
  },

  run(context) {
    const diagnostics = [];

    for (const call of context.findCalls()) {
      if (context.resolveCallPath(context.getCallPath(call) ?? "") !== "React.createElement") continue;
      const [element, props] = context.callArguments(call);
      if (element?.type !== "string" || staticStringValue(element) === null || props?.type !== "table_constructor") continue;
      const key = childKey(call, context);
      if (key === null) continue;

      for (const field of props.namedChildren) {
        if (field.type !== "field" || !isNameField(field)) continue;
        const value = fieldValue(field);
        // A Name that differs from the key renames the instance, and code may look it up by that name
        if (!value || staticStringValue(value) !== key) continue;

        diagnostics.push({
          node: fieldNameNode(field),
          message: `Name repeats the child key ${key}, which already names this instance`,
        });
      }
    }

    return diagnostics;
  },
};
