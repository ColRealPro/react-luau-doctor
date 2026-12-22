import { requiredModuleContext } from "../dependency-modules";
import type { SyntaxNode } from "../syntax";
import type { FunctionInfo, RuleContext } from "../types";
import { localValueBinding, unwrapExpression } from "./local-values";
import { nodeKey, normalizeExpressionText, variableListTargets } from "./walk";

const MAX_STEPS = 24;

/** A call whose arguments are known while the code of the function it runs is read */
export interface Activation {
  fn: FunctionInfo;
  call: SyntaxNode;
  arguments: SyntaxNode[];
  caller: CodeScope;
}

export interface CodeScope {
  context: RuleContext;
  activations: Activation[];
}

/** An expression and the module and calls it has to be read in */
export interface CodeValue {
  node: SyntaxNode;
  scope: CodeScope;
}

export function moduleScope(context: RuleContext): CodeScope {
  return { context, activations: [] };
}

function isFunction(node: SyntaxNode): boolean {
  return node.type === "function_definition" || node.type === "function_declaration";
}

function memberName(node: SyntaxNode): string | null {
  const key = node.namedChildren[1];
  if (!key) return null;
  if (node.type === "dot_index_expression") return key.text;
  return node.type === "bracket_index_expression" ? stringText(key) : null;
}

/** The text between the quotes of a string without escapes or interpolation */
export function stringText(node: SyntaxNode): string | null {
  return unwrapExpression(node).text.match(/^(["'])([^\\]*)\1$/s)?.[2] ?? null;
}

/** The argument a parameter holds in the call being read, or undefined when the call leaves it out */
export function parameterArgument(name: SyntaxNode, scope: CodeScope): { value: CodeValue | undefined } | null {
  const { context } = scope;
  if (name.type !== "identifier" || localValueBinding(context, name) !== null) return null;

  let owner = context.nearestFunction(name);
  while (owner && !owner.parameters.includes(name.text)) owner = context.nearestFunction(owner.node);

  const activation = scope.activations.find((candidate) => candidate.fn === owner);
  if (!owner || !activation) return null;

  const reassigned = [...context.walk(owner.node)].some((node) =>
    node.type === "assignment_statement" &&
    variableListTargets(node.namedChildren.find((child) => child.type === "variable_list")).some((target) => target.text === name.text));
  if (reassigned) return null;

  const index = owner.parameters.indexOf(name.text);
  const argument = activation.arguments[index];
  if (argument) return { value: { node: argument, scope: activation.caller } };

  const last = activation.arguments.at(-1);
  return last && ["function_call", "vararg_expression"].includes(last.type) ? null : { value: undefined };
}

// `local root = script.Parent` then `require(root.Flags)` only names a file once root is written out
function requireText(target: SyntaxNode, context: RuleContext): string {
  let root = target;
  while (root.type === "dot_index_expression" && root.namedChildren[0]) root = root.namedChildren[0];

  const value = root.type === "identifier" ? localValueBinding(context, root)?.value : null;
  const written = value ? requireText(unwrapExpression(value), context) : "";

  return /^(?:script|game)\b[\w\s.:"'()]*$/.test(written) ? `${written}${target.text.slice(root.text.length)}` : target.text;
}

function moduleExport(call: SyntaxNode, scope: CodeScope, steps: number): CodeValue | null {
  const target = scope.context.callArguments(call)[0];
  const context = target && requiredModuleContext(target.text, requireText(target, scope.context), scope.context);
  const returned = context?.root.namedChildren.findLast((node) => node.type === "return_statement");
  const value = returned?.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0];

  return context && value ? resolveValue(value, moduleScope(context), steps) : null;
}

function declaredName(value: SyntaxNode): string | null {
  let current = value;
  while (current.parent && unwrapExpression(current.parent) === value) current = current.parent;

  const list = current.parent;
  const assignment = list?.type === "expression_list" ? list.parent : null;
  if (assignment?.parent?.type !== "variable_declaration") return null;

  const targets = variableListTargets(assignment.namedChildren.find((child) => child.type === "variable_list"));
  return targets[list!.namedChildren.findIndex((child) => child.startIndex === current.startIndex)]?.text ?? null;
}

// A member set once, in the table itself or by a top-level statement after it, always holds that value
function tableMember(table: CodeValue, name: string, steps: number): CodeValue | null {
  const { context } = table.scope;
  const values: SyntaxNode[] = [];

  for (const field of table.node.namedChildren) {
    const key = field.childForFieldName("name");
    const value = field.childForFieldName("value");
    if (!key || !value) continue;

    const computed = field.text.startsWith("[");
    const text = computed ? stringText(key) : key.text;
    if (text === null) return null;
    if (text === name) values.push(value);
  }

  const local = declaredName(table.node);

  for (const node of local ? context.walk(context.root) : []) {
    const declared = node.type === "function_declaration" ? node.childForFieldName("name") : null;
    const targets = declared
      ? [declared]
      : node.type === "assignment_statement"
        ? variableListTargets(node.namedChildren.find((child) => child.type === "variable_list"))
        : [];

    for (const [index, target] of targets.entries()) {
      if (target.namedChildren[0]?.text !== local) continue;
      if (target.type === "bracket_index_expression" && memberName(target) === null) return null;
      if (memberName(target) !== name) continue;

      const value = declared ? node : node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[index];
      if (!value || context.nearestFunction(node) || node.parent?.id !== context.root.id) return null;
      values.push(value);
    }
  }

  return values.length === 1 ? resolveValue(values[0], table.scope, steps) : null;
}

/** Follows names, table members, requires and known arguments to the expression that made a value */
export function resolveValue(expression: SyntaxNode, scope: CodeScope, steps = 0): CodeValue | null {
  if (steps > MAX_STEPS) return null;

  const { context } = scope;
  const node = unwrapExpression(expression);

  if (node.type === "identifier") {
    const binding = localValueBinding(context, node);
    if (binding === undefined) return { node, scope };
    if (binding) return binding.returnIndex === 0 ? resolveValue(binding.value, scope, steps + 1) : null;

    const argument = parameterArgument(node, scope)?.value;
    return argument ? resolveValue(argument.node, argument.scope, steps + 1) : null;
  }

  if (node.type === "dot_index_expression" || node.type === "bracket_index_expression") {
    const name = memberName(node);
    const table = node.namedChildren[0] && resolveValue(node.namedChildren[0], scope, steps + 1);
    if (!name || !table) return null;
    if (table.node.type === "identifier") return { node, scope };
    return table.node.type === "table_constructor" ? tableMember(table, name, steps + 1) : null;
  }

  if (node.type === "function_call") {
    const path = globalPath(node.childForFieldName("name"), scope, steps + 1);
    if (path === "require") return moduleExport(node, scope, steps + 1);

    const frozen = path === "table.freeze" ? context.callArguments(node)[0] : null;
    if (frozen) return resolveValue(frozen, scope, steps + 1);
  }

  return { node, scope };
}

/** The global a value is, such as `table.clone`, through any names it was given */
export function globalPath(expression: SyntaxNode | null | undefined, scope: CodeScope, steps = 0): string | null {
  if (!expression || expression.type === "method_index_expression") return null;

  const value = resolveValue(expression, scope, steps);
  return value && ["identifier", "dot_index_expression"].includes(value.node.type) ? normalizeExpressionText(value.node.text) : null;
}

/** Whether an expression is a Roblox service, through any names or tables that hold it */
export function isService(expression: SyntaxNode, service: string, context: RuleContext): boolean {
  const value = resolveValue(expression, moduleScope(context));
  return value?.node.text.replace(/\s+/g, "").replace(/'/g, '"') === `game:GetService("${service}")`;
}

/** The first value of each return a function can reach, with null for a return that gives nothing */
export function returnedValues(fn: SyntaxNode, context: RuleContext): Array<SyntaxNode | null> {
  return [...context.walk(fn)]
    .filter((node) => node.type === "return_statement" && context.nearestFunction(node)?.node.id === fn.id)
    .map((node) => node.namedChildren.find((child) => child.type === "expression_list")?.namedChildren[0] ?? null);
}

/** The scope a called function's body is read in, where its parameters hold the call's arguments */
export function activate(fn: CodeValue, call: SyntaxNode, caller: CodeScope): CodeScope | null {
  const info = fn.scope.context.model.functionByNode.get(nodeKey(fn.node));
  const isMethod = fn.node.childForFieldName("name")?.type === "method_index_expression";
  if (!info || isMethod) return null;

  const activation = { fn: info, call, arguments: caller.context.callArguments(call), caller };
  return { context: fn.scope.context, activations: [activation, ...fn.scope.activations] };
}

/** Every function an expression can be, reading the ones that build it, or none when any is unknown */
export function possibleFunctions(expression: SyntaxNode, scope: CodeScope, steps = 0): CodeValue[] {
  const value = resolveValue(expression, scope, steps);
  if (!value) return [];
  if (isFunction(value.node)) return [value];
  if (value.node.type !== "function_call") return [];

  const results = calledFunctions(value.node, value.scope, steps + 1).map((fn) => {
    const inner = activate(fn, value.node, value.scope);
    const returned = inner ? returnedValues(fn.node, inner.context) : [];
    const functions = returned.map((node) => (node ? possibleFunctions(node, inner!, steps + 1) : []));
    return functions.some((candidates) => candidates.length === 0) ? [] : functions.flat();
  });

  return results.some((candidates) => candidates.length === 0) ? [] : results.flat();
}

/** Every function a call can run, or none when its code can't be read */
export function calledFunctions(call: SyntaxNode, scope: CodeScope, steps = 0): CodeValue[] {
  const callee = call.childForFieldName("name");
  return callee && callee.type !== "method_index_expression" ? possibleFunctions(callee, scope, steps + 1) : [];
}
