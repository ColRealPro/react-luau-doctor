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
  category: "Correctness",
  severity: "warning",
  description: "unpack(...) and ... keep only their first value unless they are the last item of a table or argument list",

  guidance: {
    explanation:
      "Luau expands a call or ... to all its values only when it is the last item of a table constructor or argument list. Anywhere else it is cut to its first value, so { unpack(a), unpack(b) } holds a[1] followed by all of b",
    help: "Move the expansion to the end of the list, or build the table with table.move or a loop",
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
          message = `${expression} is not the last dependency, so only its first value enters the ${hookName} dependency table and changes to the rest are never noticed`;
        } else if (isTable) {
          message = `${expression} is not the last item of this table, so it adds only its first value`;
        } else {
          message = `${expression} is not the last argument, so only its first value is passed`;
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
                note: "table.move appends every value of the second table after the first",
              }
            : undefined,
        });
      }
    }

    return diagnostics;
  },
};
