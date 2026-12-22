import type { SyntaxNode } from "../syntax";
import type { RuleContext, RuleDefinition } from "../types";
import { resolveLocalFunction, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { variableListTargets } from "../ast/walk";
import { fieldName, fieldValue } from "./helpers";
import { executingFunction } from "./local-calls";
import { handlerKey } from "./no-setter-as-event-handler";

const FRESH_CALLS = [
  /^math\.random$/,
  /^Random\.new$/,
  /:GenerateGUID$/,
  /^DateTime\.now$/,
  /^os\.clock$/,
  /^tick$/,
  /^time$/,
  /:GetServerTimeNow$/,
  /:NextInteger$/,
  /:NextNumber$/,
];

// A new generator gives the same first number every time when its seed does not change
function isSeeded(node: SyntaxNode, context: RuleContext): boolean {
  const name = node.childForFieldName("name");
  const receiver = name?.type === "method_index_expression" ? name.namedChildren[0] : null;
  const generator = receiver ? unwrapExpression(receiver) : node;
  if (generator.type !== "function_call" || context.getCallPath(generator) !== "Random.new") return false;
  const seed = context.callArguments(generator)[0];
  return Boolean(seed) && !freshDescription(seed!, context);
}

function isFreshCall(node: SyntaxNode, context: RuleContext): boolean {
  if (isSeeded(node, context)) return false;
  const path = context.getCallPath(node) ?? "";
  return FRESH_CALLS.some((pattern) => pattern.test(path)) || /Random\.new\s*\([^)]*\)\s*:\s*Next(?:Integer|Number)/s.test(node.text);
}

// A local the key reads, such as `local id = HttpService:GenerateGUID()`, only counts when its value
// is itself a fresh call or a string built from one, so hook arguments like useRef(os.clock()) do not
function freshLocalValue(node: SyntaxNode, context: RuleContext, depth = 0): SyntaxNode | null {
  if (depth > 4) return null;
  const value = unwrapExpression(node);
  if (value.type === "identifier") {
    const resolved = resolveLocalValue(context, value);
    return resolved && resolved.value.id !== value.id ? freshLocalValue(resolved.value, context, depth + 1) : null;
  }
  if (value.type === "function_call") {
    if (isFreshCall(value, context)) return value;
    const path = context.getCallPath(value) ?? "";
    if (path !== "tostring" && path !== "string.format") return null;
    for (const argument of context.callArguments(value)) {
      const found = freshLocalValue(argument, context, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (value.type === "binary_expression" && value.children.some((child) => child.type === "..")) {
    for (const side of value.namedChildren) {
      const found = freshLocalValue(side, context, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (value.type === "string") {
    for (const interpolation of value.namedChildren) {
      const expression = interpolation.type === "interpolation" ? interpolation.namedChildren[0] : null;
      const found = expression && freshLocalValue(expression, context, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

const DEFERRING_CALLS = /:(?:Connect|Once)$|^task\.(?:spawn|defer|delay)$/;

// Module code, hook callbacks and event handlers do not run again with each render, and neither
// do functions only they use. A callback handed to anything else in a component may
function runsWithEachRender(node: SyntaxNode, context: RuleContext, seen = new Set<number>()): boolean {
  const fn = executingFunction(context, node);
  if (!fn || seen.has(fn.node.id)) return false;
  if (fn.isComponent || fn.isHook) return true;
  seen.add(fn.node.id);

  const usedByRender = (use: SyntaxNode): boolean => {
    if (use.parent?.type === "field" && handlerKey(context, use.parent)) return false;
    const call = use.parent?.type === "arguments" ? use.parent.parent : null;
    if (call) {
      const path = context.resolveCallPath(context.getCallPath(call) ?? "");
      if (path.startsWith("React.use") || DEFERRING_CALLS.test(path)) return false;
    }
    return runsWithEachRender(use, context, seen);
  };

  const uses = [...context.walk()].filter((use) =>
    use.type === "identifier" && use.text === fn.name && isValueRead(use) && resolveLocalFunction(context, use) === fn);

  return uses.length > 0 ? uses.some(usedByRender) : usedByRender(fn.node);
}

// Declaring a function also writes its name, which does not use it
function isValueRead(node: SyntaxNode): boolean {
  const parent = node.parent;
  return parent?.type !== "function_declaration" && parent?.type !== "variable_list";
}

function freshDescription(node: SyntaxNode, context: RuleContext): string | null {
  for (const child of context.walk(node)) {
    let fresh: SyntaxNode | null = null;
    if (child.type === "function_call" && isFreshCall(child, context)) fresh = child;
    else if (child.type === "identifier" && isValueIdentifier(child)) fresh = freshLocalValue(child, context);
    if (fresh && runsWithEachRender(fresh, context)) return `${context.getCallPath(fresh) || "fresh-value call"}()`;
  }
  return null;
}

// An identifier read as a value, not a field name, method name or the callee of a call
function isValueIdentifier(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if ((parent.type === "dot_index_expression" || parent.type === "method_index_expression") && parent.namedChildren[0]?.id !== node.id) return false;
  if (parent.type === "function_call" && parent.childForFieldName("name")?.id === node.id) return false;
  return true;
}

function isCreateElementCall(node: SyntaxNode | null | undefined, context: RuleContext): boolean {
  if (!node || node.type !== "function_call") return false;
  return context.resolveCallPath(context.getCallPath(node) ?? "") === "React.createElement";
}

// The table is the props argument of a createElement call, so its key field is the element key
function isElementProps(table: SyntaxNode | null, context: RuleContext): boolean {
  const call = table?.parent?.type === "arguments" ? table.parent.parent : null;
  return Boolean(table && call && isCreateElementCall(call, context) && context.callArguments(call)[1]?.id === table.id);
}

export const noRandomKey: RuleDefinition = {
  id: "react-luau/no-random-key",
  category: "Components",
  severity: "error",
  description: "React child keys must not be regenerated on each render",

  guidance: {
    explanation: "React uses the key to recognize the same child between renders. If the key changes every time, React destroys the child and builds a new one on every render, which loses its state and animations",
    help: "Use an id that belongs to the item and stays the same, such as a UserId",
  },

  run(context) {
    const diagnostics = [];

    const keyExpressions = (node: SyntaxNode): SyntaxNode[] => {
      if (node.type === "assignment_statement" && node.parent?.type !== "variable_declaration") {
        // children[key] = React.createElement(...) uses the table key as the element key
        const values = node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];
        return variableListTargets(node.namedChildren.find((child) => child.type === "variable_list")).flatMap((target, index) =>
          target.type === "bracket_index_expression" && target.namedChildren[1] && isCreateElementCall(values[index], context)
            ? [target.namedChildren[1]]
            : []
        );
      }
      if (node.type !== "field") return [];
      if (fieldName(node) === "key") {
        const value = fieldValue(node);
        return value && isElementProps(node.parent, context) ? [value] : [];
      }
      const name = node.childForFieldName("name");
      return node.text.trim().startsWith("[") && name && isCreateElementCall(node.childForFieldName("value"), context) ? [name] : [];
    };

    for (const node of context.walk()) {
      for (const keyExpression of keyExpressions(node)) {
        const description = freshDescription(keyExpression, context);
        if (!description) continue;

        diagnostics.push({
          node: keyExpression,
          message: `This key comes from ${description}, which changes on every render`,
        });
      }
    }

    return diagnostics;
  },
};
