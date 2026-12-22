import { isUnboundIdentifier, localValueBinding, reactApiPath, resolveLocalValue, unwrapExpression } from "../ast/local-values";
import { normalizeExpressionText, sameNode, variableListTargets } from "../ast/walk";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { isBinding } from "./binding-rules";
import { containsIdentifier, directFunctionCalls, fieldName, fieldNameNode, fieldValue, isHookPath } from "./helpers";

interface ManagedElement {
  className: string;
  props: Map<string, SyntaxNode>;
}

// The player changes these too, so the prop cannot tell what they hold, and only a write can set them back
const PLAYER_EDITED = new Set(["TextBox.Text", "ScrollingFrame.CanvasPosition"]);

const STABLE_HOOKS = new Set(["React.useRef", "React.useBinding"]);

function contains(outer: SyntaxNode, inner: SyntaxNode): boolean {
  return inner.startIndex >= outer.startIndex && inner.endIndex <= outer.endIndex;
}

function useRefCall(context: RuleContext, expression: SyntaxNode): SyntaxNode | null {
  const resolved = resolveLocalValue(context, expression);
  if (!resolved || resolved.returnIndex !== 0 || resolved.value.type !== "function_call") return null;

  return reactApiPath(context, resolved.value) === "React.useRef" ? resolved.value : null;
}

// React-Luau reapplies a host prop only when its value differs from the last render,
// so only values that come from props, state or other render values can overwrite a write
function changesBetweenRenders(context: RuleContext, expression: SyntaxNode, component: FunctionInfo, seen = new Set<number>()): boolean {
  const node = unwrapExpression(expression);
  if (seen.has(node.id)) return false;
  seen.add(node.id);

  if (node.type === "function_definition") return false;

  if (node.type === "identifier") {
    if (isUnboundIdentifier(context, node)) return false;

    const binding = localValueBinding(context, node);
    // Parameters, loop variables and reassigned locals can hold a new value on each render
    if (binding === null) return true;
    if (!binding || !contains(component.node, binding.value)) return false;

    const value = unwrapExpression(binding.value);
    if (value.type === "function_call") {
      const path = reactApiPath(context, value) ?? context.resolveCallPath(context.getCallPath(value) ?? "");
      if (STABLE_HOOKS.has(path) || isBinding(context, node)) return false;
      if (isHookPath(path) || binding.returnIndex > 0) return true;
    }

    return changesBetweenRenders(context, value, component, seen);
  }

  if (node.type === "function_call" && isBinding(context, node)) return false;

  return node.namedChildren.some((child) => {
    // Field names after a dot are not values
    if (node.type === "dot_index_expression" && sameNode(child, node.namedChildren[1])) return false;
    if (node.type === "method_index_expression" && sameNode(child, node.namedChildren.at(-1))) return false;

    return changesBetweenRenders(context, child, component, seen);
  });
}

function hostClassName(element: SyntaxNode | undefined): string | null {
  if (element?.type !== "string" || element.namedChildren.some((child) => child.type === "interpolation")) return null;

  return element.text.slice(1, -1);
}

function managedElements(context: RuleContext): Map<number, ManagedElement[]> {
  const result = new Map<number, ManagedElement[]>();

  for (const call of context.findCalls()) {
    if (context.resolveCallPath(context.getCallPath(call) ?? "") !== "React.createElement") continue;

    const [element, propsTable] = context.callArguments(call);
    const className = hostClassName(element);
    if (!className || propsTable?.type !== "table_constructor") continue;

    const refValue = propsTable.namedChildren.map((field) => (fieldName(field) === "ref" ? fieldValue(field) : null)).find(Boolean);
    const ref = refValue && useRefCall(context, refValue);
    if (!ref) continue;

    const props = new Map<string, SyntaxNode>();
    for (const field of propsTable.namedChildren) {
      const name = fieldName(field);
      if (name && name !== "ref" && fieldValue(field)) props.set(name, field);
    }

    const elements = result.get(ref.id) ?? [];
    elements.push({ className, props });
    result.set(ref.id, elements);
  }

  return result;
}

// The ref behind `ref.current`, directly or through a local holding `ref.current`
function refOfInstance(context: RuleContext, instance: SyntaxNode): { ref: SyntaxNode; name: string } | null {
  let current = unwrapExpression(instance);

  if (current.type === "identifier") {
    const binding = localValueBinding(context, current);
    if (!binding || binding.returnIndex !== 0) return null;
    current = unwrapExpression(binding.value);
  }

  if (current.type !== "dot_index_expression" || current.namedChildren[1]?.text !== "current") return null;

  const base = current.namedChildren[0];
  const ref = base && useRefCall(context, base);
  return ref && base ? { ref, name: base.text } : null;
}

// A write that also goes into the state the prop reads stays in step with the next render
function mirrorsIntoState(context: RuleContext, writer: FunctionInfo, propValue: SyntaxNode): boolean {
  return directFunctionCalls(context, writer).some((call) => {
    const state = context.model.stateSetters.get(context.getCallPath(call) ?? "");
    return Boolean(state && containsIdentifier(propValue, state, context));
  });
}

export const noImperativeWriteToManagedProp: RuleDefinition = {
  id: "react-luau/no-imperative-write-to-managed-prop",
  category: "Roblox",
  severity: "warning",
  description: "Code writes a property through a ref that the element also sets as a changing prop",

  guidance: {
    explanation:
      "React and this code both set the same property. React does not know about this write, so the value set here is lost the next time the prop changes",
    help: "Let only one of them control the property. Either calculate the value in the prop, or remove the prop and set it through the ref",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];
    const managed = managedElements(context);
    if (managed.size === 0) return diagnostics;

    for (const statement of context.walk()) {
      if (statement.type !== "assignment_statement" || statement.parent?.type === "variable_declaration") continue;

      const writer = context.nearestFunction(statement);
      const component = context.containingComponent(statement);
      if (!writer || !component || writer === component) continue;

      const targets = variableListTargets(statement.namedChildren.find((child) => child.type === "variable_list"));
      const values = statement.namedChildren.find((child) => child.type === "expression_list")?.namedChildren ?? [];

      for (const [index, target] of targets.entries()) {
        if (target.type !== "dot_index_expression") continue;

        const [instance, property] = target.namedChildren;
        const owner = instance && refOfInstance(context, instance);
        if (!owner || !property) continue;

        for (const element of managed.get(owner.ref.id) ?? []) {
          const field = element.props.get(property.text);
          const value = field && fieldValue(field);
          if (PLAYER_EDITED.has(`${element.className}.${property.text}`)) continue;
          if (!field || !value || isBinding(context, value) || !changesBetweenRenders(context, value, component)) continue;

          const written = values[index];
          if (written && normalizeExpressionText(written.text) === normalizeExpressionText(value.text)) continue;
          if (mirrorsIntoState(context, writer, value)) continue;

          diagnostics.push({
            node: target,
            highlights: [fieldNameNode(field)],
            message: `${property.text} is set here and as a prop on the ${element.className}`,
          });
        }
      }
    }

    return diagnostics;
  },
};
