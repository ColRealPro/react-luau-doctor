import { reactApiPath, resolveLocalFunction } from "../ast/local-values";
import { variableListTargets } from "../ast/walk";
import type { SyntaxNode } from "../syntax";
import type { DiagnosticInput, FunctionInfo, RuleContext, RuleDefinition } from "../types";
import { isNameShadowedBetween } from "./helpers";

interface PropRead {
  /** The prop is called, and only inside nested functions such as event handlers */
  handlerCall: boolean;
  /** The prop is called while rendering, like a render callback */
  renderCall: boolean;
  node: SyntaxNode;
}

type PropReads = Map<string, PropRead>;

function climbWrappers(node: SyntaxNode): SyntaxNode {
  let current = node;

  while (current.parent && ["parenthesized_expression", "cast_expression"].includes(current.parent.type))
    current = current.parent;

  return current;
}

function occurrences(context: RuleContext, fn: FunctionInfo, name: string): SyntaxNode[] {
  if (!fn.body) return [];

  return [...context.walk(fn.body)].filter(
    (node) =>
      node.type === "identifier" &&
      node.text === name &&
      !(node.parent?.type === "dot_index_expression" && node.parent.childForFieldName("field")?.id === node.id) &&
      !(node.parent?.type === "method_index_expression" && node.parent.namedChildren.at(-1)?.id === node.id) &&
      !(node.parent?.type === "field" && node.parent.childForFieldName("name")?.id === node.id) &&
      !isNameShadowedBetween(node, fn, name),
  );
}

// The name `value` is assigned to by `local alias = value`
function aliasTarget(value: SyntaxNode): string | null {
  const list = value.parent;
  const assignment = list?.type === "expression_list" ? list.parent : null;

  if (assignment?.type !== "assignment_statement" || assignment.parent?.type !== "variable_declaration") return null;
  if (list!.namedChildren.length !== 1) return null;

  const targets = variableListTargets(assignment.namedChildren.find((child) => child.type === "variable_list"));
  return targets.length === 1 && targets[0].type === "identifier" ? targets[0].text : null;
}

function isCalled(read: SyntaxNode): boolean {
  const use = climbWrappers(read);
  const parent = use.parent;

  return parent?.type === "function_call" && parent.childForFieldName("name")?.id === use.id;
}

/** Adds the props `fn` reads from `parameter`, and returns false when it uses them in a way Doctor cannot follow */
function propReads(
  context: RuleContext,
  fn: FunctionInfo,
  parameter: string,
  reads: PropReads,
  following: Set<number>,
): boolean {
  if (following.has(fn.node.id)) return true;
  following.add(fn.node.id);

  const names = [parameter];

  for (let index = 0; index < names.length; index += 1) {
    for (const node of occurrences(context, fn, names[index])) {
      const use = climbWrappers(node);
      const parent = use.parent;

      if (parent?.type === "variable_list" && parent.parent?.parent?.type === "variable_declaration") continue;

      if (parent?.type === "dot_index_expression" && parent.namedChildren[0]?.id === use.id) {
        if (parent.parent?.type === "variable_list") continue;

        const key = parent.childForFieldName("field")?.text;
        if (!key) return false;

        const called = isCalled(parent);
        const inRender = context.nearestFunction(parent) === fn;
        const read = reads.get(key) ?? { handlerCall: false, renderCall: false, node: parent };

        if (called && inRender) read.renderCall = true;
        else if (called) read.handlerCall = true;

        reads.set(key, read);
        continue;
      }

      const alias = aliasTarget(use);
      if (alias) {
        if (!names.includes(alias)) names.push(alias);
        continue;
      }

      // Props handed whole to another function in this file are read through its parameter
      if (parent?.type === "arguments") {
        const call = parent.parent!;
        const args = context.callArguments(call);
        const position = args.findIndex((arg) => arg.id === use.id);
        const isElement = reactApiPath(context, call) === "React.createElement";
        const callee = isElement ? args[0] : call.childForFieldName("name");
        const target = callee && resolveLocalFunction(context, callee);
        const targetParameter = target?.parameters[isElement ? 0 : position];

        if (!target || !targetParameter || (isElement && position !== 1)) return false;
        if (!propReads(context, target, targetParameter, reads, following)) return false;
        continue;
      }

      return false;
    }
  }

  return true;
}

/** Keys the comparator reads from either props table, or null when it reads them dynamically */
function comparedKeys(context: RuleContext, comparator: FunctionInfo): Set<string> | null {
  const keys = new Set<string>();

  for (const parameter of comparator.parameters.slice(0, 2)) {
    for (const node of occurrences(context, comparator, parameter)) {
      const use = climbWrappers(node);
      const parent = use.parent;
      const key = parent?.type === "dot_index_expression" && parent.namedChildren[0]?.id === use.id
        ? parent.childForFieldName("field")?.text
        : null;

      if (!key) return null;
      keys.add(key);
    }
  }

  return keys;
}

function isCallbackProp(name: string, read: PropRead): boolean {
  return !read.renderCall && (/^on[A-Z_]/.test(name) || read.handlerCall);
}

function componentLabel(call: SyntaxNode, component: FunctionInfo): string {
  if (component.name) return component.name;

  const list = call.parent?.type === "expression_list" ? call.parent : null;
  const assignment = list?.parent;
  const target = assignment?.type === "assignment_statement"
    ? variableListTargets(assignment.namedChildren.find((child) => child.type === "variable_list"))[0]
    : null;

  return target?.text ?? "the component";
}

export const memoComparatorMissingProp: RuleDefinition = {
  id: "react-luau/memo-comparator-missing-prop",
  category: "Correctness",
  severity: "warning",
  description: "A React.memo comparator should compare every prop the component renders from",

  guidance: {
    explanation:
      "When the comparator returns true, React keeps the old render — a prop the component reads but the comparator never checks can change without the component updating",

    help: "Compare the missing props in the comparator, or remove the comparator to use React.memo's shallow comparison",
    caveat:
      "Callback props, named like onClick or called only from handlers and effects, are skipped since comparators often leave them out on purpose",
  },

  run(context) {
    const diagnostics: DiagnosticInput[] = [];

    for (const call of context.findCalls()) {
      if (reactApiPath(context, call) !== "React.memo") continue;

      const [componentArgument, comparatorArgument] = context.callArguments(call);
      const component = componentArgument && resolveLocalFunction(context, componentArgument);
      const comparator = comparatorArgument && resolveLocalFunction(context, comparatorArgument);
      const props = component?.parameters[0];

      if (!component || !comparator || !props || comparator.parameters.length < 2) continue;

      const keys = comparedKeys(context, comparator);
      if (!keys || keys.size === 0) continue;

      const reads: PropReads = new Map();
      if (!propReads(context, component, props, reads, new Set())) continue;

      const missing = [...reads].filter(([name, read]) => !keys.has(name) && !isCallbackProp(name, read));
      if (missing.length === 0) continue;

      const names = missing.map(([name]) => name);
      const [previous, next] = comparator.parameters;
      const label = componentLabel(call, component);

      diagnostics.push({
        node: comparatorArgument.type === "function_definition" ? (comparatorArgument.children[0] ?? comparatorArgument) : comparatorArgument,
        highlights: missing.map(([, read]) => read.node),
        message: `This React.memo comparator never compares ${names.join(", ")}, so ${label} does not update when ${names.length === 1 ? "it changes" : "they change"}`,
        help: `Add ${names.map((name) => `${previous}.${name} == ${next}.${name}`).join(" and ")} to the comparator, or remove the comparator to compare every prop`,
      });
    }

    return diagnostics;
  },
};
