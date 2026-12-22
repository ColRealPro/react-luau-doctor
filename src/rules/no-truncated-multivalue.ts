import { isUnboundIdentifier, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { normalizeExpressionText, sameNode } from "../ast/walk";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, RuleContext, RuleDefinition } from "../types";
import { HOOK_ARGUMENTS } from "./dependency-tables";

function isGlobalUnpack(context: RuleContext, node: SyntaxNode): boolean {
  if (node.type === "identifier") return node.text === "unpack" && isUnboundIdentifier(context, node);

  if (node.type !== "dot_index_expression" || normalizeExpressionText(node.text) !== "table.unpack") return false;

  const table = node.namedChildren[0];
  return Boolean(table && isUnboundIdentifier(context, table));
}

function isUnpackCall(context: RuleContext, node: SyntaxNode): boolean {
  if (node.type !== "function_call") return false;

  const name = node.childForFieldName("name");
  if (!name) return false;
  if (isGlobalUnpack(context, name)) return true;

  const resolved = name.type === "identifier" ? resolveLocalValue(context, name) : null;
  return Boolean(resolved && resolved.returnIndex === 0 && isGlobalUnpack(context, unwrapExpression(resolved.value)));
}

function isPositionalField(field: SyntaxNode): boolean {
  return field.type === "field" && !field.childForFieldName("name") && !field.text.trimStart().startsWith("[");
}

function hookDependencyPath(context: RuleContext, table: SyntaxNode): string | null {
  const args = table.parent;
  const call = args?.parent;
  if (args?.type !== "arguments" || call?.type !== "function_call") return null;

  const path = context.resolveCallPath(context.getCallPath(call) ?? "");
  const hook = HOOK_ARGUMENTS.get(path);
  if (!hook) return null;

  return sameNode(context.callArguments(call)[hook.depsIndex], table) ? path : null;
}

function label(node: SyntaxNode): string {
  const text = node.sourceText.replace(/\s+/g, " ").trim();
  return text.length > 40 ? `${text.slice(0, 37)}...` : text;
}

export const noTruncatedMultivalue: RuleDefinition = {
  id: "react-luau/no-truncated-multivalue",
  category: "Luau",
  severity: "warning",
  description: "unpack(...) and ... keep only their first value unless they are the last item of a table or argument list",

  guidance: {
    explanation:
      "When unpack(...) or ... is not the last item in a list, Luau only keeps its first value and silently drops the rest",
    help: "Move it to the end of the list, or build the list with table.move",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const node of context.walk()) {
      const isTable = node.type === "table_constructor";
      if (!isTable && node.type !== "arguments") continue;

      const items = isTable ? node.namedChildren.filter((child) => child.type === "field") : node.namedChildren;

      for (const item of items.slice(0, -1)) {
        if (isTable && !isPositionalField(item)) continue;

        const value = isTable ? item.namedChildren[0] : item;
        if (!value || (value.type !== "vararg_expression" && !isUnpackCall(context, value))) continue;

        const expression = label(value);
        const dependencyHook = isTable ? hookDependencyPath(context, node) : null;

        let message: string;
        if (dependencyHook) {
          const hookName = dependencyHook.replace(/^React\./, "");
          message = `Only the first value of ${expression} is added to the ${hookName} dependency table`;
        } else if (isTable) {
          message = `Only the first value of ${expression} is added to this table`;
        } else {
          message = `Only the first value of ${expression} is passed`;
        }

        diagnostics.push({
          node: value,
          message,
          fixPreview: dependencyHook
            ? {
                kind: "pattern",
                before: `end, { unpack(first), unpack(second) })`,
                after: `local dependencies = table.clone(first)
table.move(second, 1, #second, #dependencies + 1, dependencies)

-- ...
end, dependencies)`,
              }
            : undefined,
        });
      }
    }

    return diagnostics;
  },
};
