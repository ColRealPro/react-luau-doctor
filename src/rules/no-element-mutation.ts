import { reactApiPath, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { normalizeExpressionText, variableListTargets } from "../ast/walk";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, RuleContext, RuleDefinition } from "../types";
import { loopValueOf } from "./loop-values";
import { mutationOriginForExpression } from "./parameter-mutations";

const ELEMENT_FACTORIES = new Set(["React.createElement", "React.cloneElement"]);

function isIndexExpression(node: SyntaxNode): boolean {
  return node.type === "dot_index_expression" || node.type === "bracket_index_expression";
}

function propsBase(target: SyntaxNode): SyntaxNode | null {
  if (!isIndexExpression(target)) return null;

  const object = target.namedChildren[0];

  if (object?.type !== "dot_index_expression" || object.childForFieldName("field")?.text !== "props") return null;

  return object.namedChildren[0] ?? null;
}

// `props.children` of the component the code runs in, also through a local alias
function isChildrenOfProps(context: RuleContext, expression: SyntaxNode, at: SyntaxNode, seen: Set<number>): boolean {
  const node = unwrapExpression(expression);

  if (seen.has(node.id)) return false;
  seen.add(node.id);

  if (node.type === "identifier") {
    const resolved = resolveLocalValue(context, node);
    return Boolean(resolved && resolved.returnIndex === 0 && resolved.value.id !== node.id && isChildrenOfProps(context, resolved.value, at, seen));
  }

  if (node.type !== "dot_index_expression" || node.childForFieldName("field")?.text !== "children") return false;

  const component = context.containingComponent(at);
  const owner = node.namedChildren[0];

  return Boolean(component && owner && mutationOriginForExpression(context, owner, component).kind === "props");
}

function isStateValue(context: RuleContext, expression: SyntaxNode): boolean {
  const component = context.containingComponent(expression);
  return Boolean(component && mutationOriginForExpression(context, expression, component).kind === "state");
}

function propsReassignedBefore(context: RuleContext, name: string, before: SyntaxNode, from: SyntaxNode): boolean {
  const scope = context.nearestFunction(before)?.body;

  if (!scope) return false;

  for (const node of context.walk(scope)) {
    if (node.startIndex < from.endIndex || node.startIndex >= before.startIndex) continue;
    if (node.type !== "assignment_statement") continue;

    const targets = variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"));
    if (targets.some((target) => normalizeExpressionText(target.text) === `${name}.props`)) return true;
  }

  return false;
}

/** Whether `expression` is a React element whose props table this code does not own */
function isElement(context: RuleContext, expression: SyntaxNode, at: SyntaxNode, seen = new Set<number>()): boolean {
  const node = unwrapExpression(expression);

  if (seen.has(node.id)) return false;
  seen.add(node.id);

  if (node.type === "function_call") {
    if (ELEMENT_FACTORIES.has(reactApiPath(context, node) ?? "")) return true;

    const argument = context.callArguments(node)[0];

    return context.getCallPath(node) === "table.clone" && Boolean(argument && isElement(context, argument, at, seen));
  }

  if (isIndexExpression(node)) {
    const base = node.namedChildren[0];
    return Boolean(base && (isChildrenOfProps(context, base, at, new Set()) || isStateValue(context, base)));
  }

  if (node.type !== "identifier") return false;

  const loop = loopValueOf(context, node);

  if (loop)
    return isChildrenOfProps(context, loop.iterated, at, new Set()) || isStateValue(context, loop.iterated);

  const resolved = resolveLocalValue(context, node);

  if (!resolved || resolved.returnIndex !== 0 || resolved.value.id === node.id) return false;

  const value = unwrapExpression(resolved.value);

  // A shallow copy shares the element's props until the copy gets its own
  if (
    value.type === "function_call" &&
    context.getCallPath(value) === "table.clone" &&
    propsReassignedBefore(context, node.text, at, value)
  )
    return false;

  return isElement(context, value, at, seen);
}

export const noElementMutation: RuleDefinition = {
  id: "react-luau/no-element-mutation",
  category: "Correctness",
  severity: "error",
  description: "Do not change the props of an existing React element",

  guidance: {
    explanation:
      "An element's props belong to the element, which React and every place holding it share — changing them in place skips the update React would make for new props, and React's dev mode freezes them",

    help: "Use React.cloneElement(element, { key = value }) to make a copy with the changed props",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const node of context.walk()) {
      if (node.type !== "assignment_statement" && node.type !== "update_statement") continue;
      if (node.parent?.type === "variable_declaration") continue;

      const targets = variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"));
      const list = node.namedChildren.find((child) => child.type === "variable_list");
      const candidates = targets.length > 0 ? targets : (list?.namedChildren ?? []);

      for (const target of candidates) {
        const base = propsBase(target);

        if (!base || !isElement(context, base, node)) continue;

        diagnostics.push({
          node: target,
          message: `This changes ${normalizeExpressionText(base.sourceText)}.props, the props of an existing React element`,
          help: "Use React.cloneElement to make a copy with the new props, or clone the element and its props table before changing them",
        });
      }
    }

    return diagnostics;
  },
};
