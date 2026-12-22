import {
  reactApiPath,
  resolveLocalValue,
  unwrapExpression,
} from "../ast/local-values";
import { normalizeExpressionText, variableListTargets } from "../ast/walk";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, RuleContext, RuleDefinition } from "../types";
import { fieldValue } from "./helpers";
import { INSTANCE_METHODS, isEngineObjectType, typeAliases } from "./instance-props";

const SETTER_HOOKS = new Set(["React.useState", "React.useBinding"]);

export interface HandlerKey {
  node: SyntaxNode;
  kind: "Change" | "Event";
  member: string;
}

export function handlerKey(context: RuleContext, field: SyntaxNode): HandlerKey | null {
  const name = field.childForFieldName("name");
  const key = name && unwrapExpression(name);
  if (key?.type !== "dot_index_expression") return null;

  const container = key.childForFieldName("table");
  const member = key.childForFieldName("field")?.text;
  if (!container || !member) return null;

  const resolved = resolveLocalValue(context, container);
  if (!resolved || resolved.returnIndex !== 0) return null;

  const path = context.resolveCallPath(
    normalizeExpressionText(resolved.value.text),
  );
  if (path === "React.Change") return { node: key, kind: "Change", member };
  if (path === "React.Event") return { node: key, kind: "Event", member };
  return null;
}

/** Whether `value` is a state or binding setter that is not meant to receive an Instance */
export function isValueSetter(context: RuleContext, value: SyntaxNode): boolean {
  const resolved = resolveLocalValue(context, value);
  if (!resolved || resolved.returnIndex !== 1) return false;
  if (resolved.value.type !== "function_call") return false;

  const path = reactApiPath(context, resolved.value);
  return path !== null && SETTER_HOOKS.has(path) && !holdsInstance(context, resolved.value);
}

// State such as the hovered button is meant to hold the Instance, which its type or its use shows
function holdsInstance(context: RuleContext, hook: SyntaxNode): boolean {
  const list = hook.parent?.parent?.namedChildren.find((child) => child.type === "variable_list");
  const [name, annotation] = list?.namedChildren ?? [];
  const initial = context.callArguments(hook)[0];
  const cast = initial?.type === "cast_expression" ? initial.namedChildren[1] : null;
  const isNameType = annotation && variableListTargets(list).every((target) => target.id !== annotation.id);
  const types = [cast, isNameType ? annotation : null].filter((type) => type != null);

  if (types.length > 0) {
    const aliases = typeAliases(context);
    if (types.some((type) => isEngineObjectType(type, aliases))) return true;
  }

  const owner = context.nearestFunction(hook);
  return Boolean(owner && name) && [...context.walk(owner!.node)].some((node) => {
    const [base, method] = node.type === "method_index_expression" ? node.namedChildren : [];
    return base?.type === "identifier" && base.text === name!.text && INSTANCE_METHODS.has(method?.text ?? "");
  });
}

export const noSetterAsEventHandler: RuleDefinition = {
  id: "react-luau/no-setter-as-event-handler",
  category: "Roblox",
  severity: "error",
  description: "State and binding setters should not be passed directly as React.Change or React.Event handlers",

  guidance: {
    explanation:
      "React-Luau calls event handlers with the Instance as the first argument. Passing the setter directly stores that Instance in state instead of the value you want",
    help: "Wrap the setter in a function and pass it the value",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const field of context.model.allNodes) {
      if (field.type !== "field") continue;

      const value = fieldValue(field);
      if (value?.type !== "identifier") continue;

      const key = handlerKey(context, field);
      if (!key || !isValueSetter(context, value)) continue;

      const setter = value.sourceText;
      const handler =
        key.kind === "Change"
          ? `function(rbx)\n\t${setter}(rbx.${key.member})\nend`
          : `function(rbx)\n\t${setter}(nextValue)\nend`;

      diagnostics.push({
        node: value,
        message:
          key.kind === "Change"
            ? `${setter} receives the changed Instance, not its ${key.member} value`
            : `${setter} receives the Instance that fired ${key.member}, not an event value`,
        help:
          key.kind === "Change"
            ? `Use function(rbx) ${setter}(rbx.${key.member}) end`
            : "Wrap the setter in a function and pass it the value",
        fixPreview: {
          before: `[${key.node.sourceText}] = ${setter},`,
          after: `[${key.node.sourceText}] = ${handler},`,
          kind: key.kind === "Change" ? "exact" : "pattern",
        },
      });
    }

    return diagnostics;
  },
};
